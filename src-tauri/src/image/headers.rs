//! Sizes (and the colour of HEIF files) from the first bytes, for the formats whose decoder can
//! only tell them after decoding. Every read is checked: these are foreign bytes.

/// Width and height as displayed, from the header of a JPEG XL codestream or container.
pub fn jxl_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let stream = jxl_codestream(bytes)?.strip_prefix(&[0xFF, 0x0A])?;
    let mut b = Bits {
        bytes: stream,
        at: 0,
    };
    let small = b.take(1)? == 1;
    let height = b.jxl_side(small)?;
    let width = match b.take(3)? {
        0 => b.jxl_side(small)?,
        ratio => {
            let (n, d) =
                [(1, 1), (12, 10), (4, 3), (3, 2), (16, 9), (5, 4), (2, 1)][ratio as usize - 1];
            u32::try_from(u64::from(height) * n / d).ok()?
        }
    };
    // ImageMetadata: not all default, extra fields present → orientation − 1
    let turned = b.take(1)? == 0 && b.take(1)? == 1 && b.take(3)? >= 4;
    Some(if turned {
        (height, width)
    } else {
        (width, height)
    })
}

/// The start of the codestream: the file itself, or its first `jxlc`/`jxlp` box.
fn jxl_codestream(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.starts_with(&[0xFF, 0x0A]) {
        return Some(bytes);
    }
    for (kind, body) in Boxes(bytes) {
        match &kind {
            b"jxlc" => return Some(body),
            // a counter in front
            b"jxlp" => return body.get(4..),
            _ => {}
        }
    }
    None
}

/// Bits from the lowest one up, as JPEG XL packs them.
struct Bits<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    fn take(&mut self, n: usize) -> Option<u32> {
        let mut v = 0;
        for i in 0..n {
            let byte = *self.bytes.get(self.at / 8)?;
            v |= u32::from(byte >> (self.at % 8) & 1) << i;
            self.at += 1;
        }
        Some(v)
    }

    fn jxl_side(&mut self, small: bool) -> Option<u32> {
        if small {
            return Some((self.take(5)? + 1) * 8);
        }
        let bits = [9, 13, 18, 30][self.take(2)? as usize];
        Some(self.take(bits)? + 1)
    }
}

/// Width, height and whether a sample needs more than 8 bits, of PBM to PAM and PFM.
pub fn pnm_size(bytes: &[u8]) -> Option<(u32, u32, bool)> {
    // comments may be long, but not endless
    let head = &bytes[..bytes.len().min(64 << 10)];
    let kind = *head.get(1)?;
    if kind == b'7' {
        let (mut w, mut h, mut max) = (None, None, 255);
        for line in head.split(|&b| b == b'\n').skip(1) {
            let mut words = line
                .split(u8::is_ascii_whitespace)
                .filter(|w| !w.is_empty());
            match words.next() {
                Some(b"WIDTH") => w = number(words.next()?),
                Some(b"HEIGHT") => h = number(words.next()?),
                Some(b"MAXVAL") => max = number(words.next()?)?,
                Some(b"ENDHDR") => break,
                _ => {}
            }
        }
        return Some((w?, h?, max > 255));
    }
    let mut numbers = head
        .get(2..)?
        .split(|&b| b == b'\n' || b == b'\r')
        .flat_map(|line| {
            let line = line.split(|&b| b == b'#').next().unwrap_or_default();
            line.split(u8::is_ascii_whitespace)
        })
        .filter(|w| !w.is_empty());
    let (w, h) = (number(numbers.next()?)?, number(numbers.next()?)?);
    let deep = match kind {
        b'F' | b'f' => true,
        b'1' | b'4' => false,
        _ => number(numbers.next()?)? > 255,
    };
    Some((w, h, deep))
}

fn number(word: &[u8]) -> Option<u32> {
    std::str::from_utf8(word).ok()?.parse().ok()
}

/// What the container of a HEIF or AVIF file says about its main picture.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct HeifInfo<'a> {
    /// As displayed, before a crop (`clap`).
    pub size: Option<(u32, u32)>,
    pub icc: Option<&'a [u8]>,
    /// The colour primaries of an `nclx` box (ITU-T H.273).
    pub primaries: Option<u16>,
}

pub fn heif_info(bytes: &[u8]) -> Option<HeifInfo<'_>> {
    // a full box: version and flags in front
    let meta = find(bytes, b"meta")?.get(4..)?;
    let pitm = find(meta, b"pitm")?;
    let primary = if *pitm.first()? == 0 {
        u32::from(be16(pitm, 4)?)
    } else {
        be32(pitm, 4)?
    };
    let iprp = find(meta, b"iprp")?;
    let properties: Vec<_> = Boxes(find(iprp, b"ipco")?).collect();
    let mut info = HeifInfo::default();
    let mut turned = false;
    for index in Boxes(iprp)
        .filter(|(kind, _)| kind == b"ipma")
        .find_map(|(_, ipma)| associations(ipma, primary))?
    {
        // counted from 1
        let Some((kind, body)) = index.checked_sub(1).and_then(|i| properties.get(i)) else {
            continue;
        };
        match kind {
            b"ispe" => info.size = Some((be32(body, 4)?, be32(body, 8)?)),
            b"irot" => turned ^= body.first()? & 1 == 1,
            b"colr" => match body.get(..4) {
                Some(b"prof" | b"rICC") => info.icc = body.get(4..),
                Some(b"nclx") => info.primaries = be16(body, 4),
                _ => {}
            },
            _ => {}
        }
    }
    if turned {
        info.size = info.size.map(|(w, h)| (h, w));
    }
    Some(info)
}

/// The property numbers an `ipma` box gives `item`.
fn associations(ipma: &[u8], item: u32) -> Option<Vec<usize>> {
    let version = *ipma.first()?;
    let wide = ipma.get(3)? & 1 == 1;
    let count = be32(ipma, 4)?;
    let mut at = 8;
    for _ in 0..count {
        let id = if version == 0 {
            at += 2;
            u32::from(be16(ipma, at - 2)?)
        } else {
            at += 4;
            be32(ipma, at - 4)?
        };
        let n = usize::from(*ipma.get(at)?);
        at += 1;
        let len = n * if wide { 2 } else { 1 };
        let list = ipma.get(at..at + len)?;
        at += len;
        if id == item {
            // the top bit says "essential"
            return Some(if wide {
                list.as_chunks::<2>()
                    .0
                    .iter()
                    .map(|p| usize::from(u16::from_be_bytes(*p) & 0x7FFF))
                    .collect()
            } else {
                list.iter().map(|p| usize::from(p & 0x7F)).collect()
            });
        }
    }
    None
}

fn be16(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?))
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn find<'a>(bytes: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    Boxes(bytes).find(|(k, _)| k == kind).map(|(_, body)| body)
}

/// The boxes of an ISO base media file: type and contents. A box that runs past the end is cut.
struct Boxes<'a>(&'a [u8]);

impl<'a> Iterator for Boxes<'a> {
    type Item = ([u8; 4], &'a [u8]);

    fn next(&mut self) -> Option<Self::Item> {
        let b = self.0;
        let kind: [u8; 4] = b.get(4..8)?.try_into().ok()?;
        let (head, len) = match be32(b, 0)? {
            // up to the end of the file
            0 => (8, b.len()),
            1 => {
                let long = u64::from(be32(b, 8)?) << 32 | u64::from(be32(b, 12)?);
                (16, usize::try_from(long).unwrap_or(usize::MAX))
            }
            n => (8, n as usize),
        };
        if len < head {
            return None;
        }
        let end = len.min(b.len());
        self.0 = &b[end..];
        Some((kind, b.get(head..end)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::testimg;

    #[test]
    fn jxl_sizes() {
        for (w, h) in [(64, 48), (300, 200), (200, 300), (513, 512), (1920, 1080)] {
            let file = testimg::jxl(w, h, None);
            assert_eq!(jxl_size(&file), Some((w, h)));
            for cut in 0..file.len().min(12) {
                let _ = jxl_size(&file[..cut]);
            }
        }
        // in a container, with an EXIF block in front
        let file = testimg::jxl(300, 200, Some(6));
        assert!(!file.starts_with(&[0xFF, 0x0A]));
        assert_eq!(jxl_size(&file), Some((300, 200)));
        assert_eq!(jxl_size(b"\0\0\0\x0cJXL \r\n\x87\n"), None);
    }

    #[test]
    fn a_turned_jxl() {
        // 8 × 16, small, ratio 0, not default, extra fields, orientation 6
        let mut bits = Vec::new();
        for (v, n) in [(1, 1), (1, 5), (0, 3), (0, 5), (0, 1), (1, 1), (5, 3)] {
            bits.extend((0..n).map(|i| v >> i & 1));
        }
        let mut file = vec![0xFF, 0x0A];
        file.extend(bits.chunks(8).map(|c| {
            c.iter()
                .enumerate()
                .fold(0u8, |b, (i, v)| b | (*v as u8) << i)
        }));
        assert_eq!(jxl_size(&file), Some((16, 8)));
    }

    #[test]
    fn pnm_sizes() {
        for (head, size) in [
            (&b"P6 30 20 255\n"[..], Some((30, 20, false))),
            (
                b"P6\n# made by # me\n30 # wide\n20\n65535\n",
                Some((30, 20, true)),
            ),
            (b"P4\n30 20\n", Some((30, 20, false))),
            (b"PF\r\n30 20\r\n-1.0\r\n", Some((30, 20, true))),
            (
                b"P7\nWIDTH 30\nHEIGHT 20\nDEPTH 3\nMAXVAL 255\nTUPLTYPE RGB\nENDHDR\n",
                Some((30, 20, false)),
            ),
            (b"P7\nWIDTH 30\nENDHDR\nHEIGHT 20\n", None),
            (b"P6 30", None),
            (b"P6 -30 20 255", None),
            (b"P", None),
        ] {
            assert_eq!(pnm_size(head), size, "{:?}", head.escape_ascii());
        }
    }

    #[test]
    fn heif_containers() {
        let icc = craft_cms::builtin::Builtin::DisplayP3.profile().to_bytes();
        let file = testimg::heic(
            96,
            64,
            vec![
                craft_heif::testdata::Prop::Icc(icc.to_vec()),
                craft_heif::testdata::Prop::Irot(1),
            ],
            None,
        );
        let info = heif_info(&file).unwrap();
        assert_eq!(info.size, Some((64, 96)));
        assert_eq!(info.icc, Some(&icc[..]));
        let file = testimg::heic(
            96,
            64,
            vec![craft_heif::testdata::Prop::Nclx(12, 13, 6, true)],
            None,
        );
        let info = heif_info(&file).unwrap();
        assert_eq!((info.size, info.primaries), (Some((96, 64)), Some(12)));
        for cut in 0..file.len().min(2000) {
            let _ = heif_info(&file[..cut]);
        }

        let avif = testimg::avif(1200, 900, false);
        assert_eq!(heif_info(&avif).unwrap().size, Some((1200, 900)));
        let avif = testimg::avif(1200, 900, true);
        assert_eq!(heif_info(&avif).unwrap().size, Some((900, 1200)));
    }

    #[test]
    fn boxes_never_loop_or_overrun() {
        let endless = [0, 0, 0, 4, b'm', b'e', b't', b'a'];
        assert_eq!(Boxes(&endless).count(), 0);
        let long = [
            0, 0, 0, 1, b'm', b'e', b't', b'a', 0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0, 7,
        ];
        let all: Vec<_> = Boxes(&long).collect();
        assert_eq!(all, [(*b"meta", &[7u8][..])]);
        assert_eq!(heif_info(&long), None);
    }
}
