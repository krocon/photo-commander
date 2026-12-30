//! The last part of an image address: `<scan>.<photo>.<size>` (A15), `<size>s` for the sharp version
//! of a raw (A42).

/// Both ids are the first 16 hex digits of a SHA-256 (A13).
const ID_LEN: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageUrl {
    pub scan: String,
    pub photo: String,
    pub size: u32,
    /// From the sensor data, if the picture inside the raw is smaller than `size`.
    pub sharp: bool,
}

/// Strict on purpose: ids in lower case hex, the size as plain digits without leading zeros.
/// The caller has cut off the leading slash and the query.
pub fn parse(path: &str) -> Option<ImageUrl> {
    let mut parts = path.split('.');
    let (scan, photo, size) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !is_id(scan) || !is_id(photo) {
        return None;
    }
    let (size, sharp) = match size.strip_suffix('s') {
        Some(size) => (size, true),
        None => (size, false),
    };
    let digits = !size.is_empty() && size.len() <= 5 && size.bytes().all(|b| b.is_ascii_digit());
    if !digits || (size.len() > 1 && size.starts_with('0')) {
        return None;
    }
    Some(ImageUrl {
        scan: scan.to_owned(),
        photo: photo.to_owned(),
        size: size.parse().ok()?,
        sharp,
    })
}

fn is_id(s: &str) -> bool {
    s.len() == ID_LEN && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_form_is_read() {
        let ok = parse("0123456789abcdef.fedcba9876543210.512").unwrap();
        assert_eq!(ok.scan, "0123456789abcdef");
        assert_eq!(ok.photo, "fedcba9876543210");
        assert_eq!((ok.size, ok.sharp), (512, false));
        let sharp = parse("0123456789abcdef.fedcba9876543210.2560s").unwrap();
        assert_eq!((sharp.size, sharp.sharp), (2560, true));
        assert_eq!(
            parse("0123456789abcdef.fedcba9876543210.0").unwrap().size,
            0
        );
        for bad in [
            "",
            "0123456789abcdef.fedcba9876543210",
            "0123456789abcdef.fedcba9876543210.",
            "0123456789abcdef.fedcba9876543210.512.1",
            "0123456789abcdef.fedcba9876543210.s",
            "0123456789abcdef.fedcba9876543210.512ss",
            "0123456789abcdef.fedcba9876543210.512S",
            "/0123456789abcdef.fedcba9876543210.512",
            "0123456789abcdef.fedcba9876543210.512?v=1",
            "0123456789ABCDEF.fedcba9876543210.512",
            "0123456789abcde.fedcba9876543210.512",
            "0123456789abcdef0.fedcba9876543210.512",
            "0123456789abcdeg.fedcba9876543210.512",
            "0123456789abcdef.fedcba9876543210.+12",
            "0123456789abcdef.fedcba9876543210.-1",
            "0123456789abcdef.fedcba9876543210.0512",
            "0123456789abcdef.fedcba9876543210.00",
            "0123456789abcdef.fedcba9876543210.99999999999",
            "0123456789abcdef.fedcba987654321\u{e9}.512",
            "../../etc/passwd",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }
}
