//! Camera raws: shown through the JPEG the camera put into the file (A19). The sensor data is
//! never developed, and where the layout is known it is not even read.

use craft_raw::sparse::{HeaderPlan, Ranges, preview_plan};
use craft_raw::{PreviewColorSpace, RawFormat};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};

/// Rounds of "load this, ask again" before the file is read whole.
const MAX_ROUNDS: usize = 32;

/// What stands in for the raw.
pub struct Preview {
    /// A JPEG; rarely a JPEG XL file (DNG 1.7) or a small TIFF (Hasselblad).
    pub bytes: Vec<u8>,
    /// The EXIF orientation still to be applied to its pixels as stored.
    pub turn: u16,
    /// Said by the raw because the JPEG does not say it.
    pub adobe_rgb: bool,
}

/// `head`, the first bytes of a file, may belong to a raw that is worth reading in parts.
pub fn may_be_sparse(head: &[u8]) -> bool {
    [
        &b"II*\0"[..],
        b"MM\0*",
        b"II+\0",
        b"MM\0+",
        b"IIU\0",
        b"FUJIFILMCCD-RAW",
    ]
    .iter()
    .any(|magic| head.starts_with(magic))
        || head.get(4..12) == Some(b"ftypcrx ")
}

/// Reads the parts of `file` that hold metadata and previews, and everything when the layout is
/// not one of the known ones. The buffer has the length of the file, zeros where nothing was
/// read. Returns it with the number of bytes read.
pub fn read_sparse(file: &mut File, len: usize, head: &[u8]) -> io::Result<(Vec<u8>, u64)> {
    let mut bytes = vec![0u8; len];
    bytes[..head.len()].copy_from_slice(head);
    let mut loaded = Ranges::new();
    loaded.insert(0, head.len() as u64);
    for _ in 0..MAX_ROUNDS {
        match preview_plan(&bytes, &loaded) {
            HeaderPlan::Need(ranges) => load(file, &mut bytes, &mut loaded, &ranges)?,
            HeaderPlan::Ready => return Ok((bytes, loaded.total())),
            HeaderPlan::Whole(_) => break,
        }
    }
    let rest = loaded.gaps(0, len as u64);
    load(file, &mut bytes, &mut loaded, &rest)?;
    Ok((bytes, len as u64))
}

fn load(file: &mut File, bytes: &mut [u8], loaded: &mut Ranges, wanted: &Ranges) -> io::Result<()> {
    for &(start, end) in wanted.spans() {
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut bytes[start as usize..end as usize])?;
        loaded.insert(start, end);
    }
    Ok(())
}

/// The smallest embedded preview with a long side of at least `min_side`, else (and for `None`)
/// the largest one.
pub fn preview(bytes: &[u8], min_side: Option<u32>) -> Option<Preview> {
    let found = match min_side {
        Some(side) => craft_raw::embedded_preview_covering(bytes, side),
        None => craft_raw::embedded_preview(bytes),
    }?;
    let own = craft_metadata::embedded_ref(&found);
    let own_exif = own.exif();
    // the raw knows best; its previews are stored the way the sensor lies in the camera
    let turn = orientation(bytes)
        .or_else(|| own_exif.map(craft_metadata::edit::exif_orientation))
        .unwrap_or(1);
    let says_srgb = own_exif.and_then(craft_metadata::edit::exif_color_space) == Some(1);
    let adobe_rgb = own.icc().is_none()
        && !says_srgb
        && craft_raw::embedded_preview_color_space(bytes) == Some(PreviewColorSpace::AdobeRgb);
    drop(own);
    Some(Preview {
        bytes: found,
        turn,
        adobe_rgb,
    })
}

fn orientation(bytes: &[u8]) -> Option<u16> {
    match craft_raw::probe(bytes)? {
        // no TIFF at the start of the file
        RawFormat::Crw | RawFormat::Mrw => craft_raw::orientation(bytes),
        _ => craft_metadata::extract(bytes)
            .orientation
            .map(|o| o.to_exif()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::testimg;
    use std::fs;

    #[test]
    fn a_dng_is_read_without_its_sensor_data() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.dng");
        let whole = testimg::dng(6, 2 << 20);
        fs::write(&p, &whole).unwrap();
        let mut f = File::open(&p).unwrap();
        let (bytes, read) = read_sparse(&mut f, whole.len(), &whole[..4096]).unwrap();
        assert_eq!(bytes.len(), whole.len());
        assert!(read < 1 << 20, "{read} of {}", whole.len());
        for side in [None, Some(100), Some(500)] {
            let (a, b) = (
                preview(&bytes, side).unwrap(),
                preview(&whole, side).unwrap(),
            );
            assert_eq!(a.bytes, b.bytes);
            assert_eq!((a.turn, b.turn), (6, 6));
        }
        assert_ne!(
            preview(&bytes, None).unwrap().bytes,
            preview(&bytes, Some(100)).unwrap().bytes,
            "the small one is enough for a thumbnail"
        );
    }

    #[test]
    fn a_tiff_that_is_no_raw_is_read_whole() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.tif");
        let whole = testimg::tiff16(900, 700);
        fs::write(&p, &whole).unwrap();
        let mut f = File::open(&p).unwrap();
        let (bytes, read) = read_sparse(&mut f, whole.len(), &whole[..4096]).unwrap();
        assert_eq!(read, whole.len() as u64);
        assert!(bytes == whole);
    }

    #[test]
    fn a_file_that_shrinks_meanwhile_is_an_error() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.dng");
        let whole = testimg::dng(1, 2 << 20);
        fs::write(&p, &whole[..5000]).unwrap();
        let mut f = File::open(&p).unwrap();
        assert!(read_sparse(&mut f, whole.len(), &whole[..4096]).is_err());
    }
}
