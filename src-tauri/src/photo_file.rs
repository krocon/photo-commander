//! A photo that is open, and only then checked (A8). Between looking at a path and opening it the
//! file can be swapped for a link that leads out of the library – and an image may wait in the
//! queue for a while. So the question is not where a path leads but where the open file lies, and
//! everything is read from this one handle.

use crate::error::{FsError, FsErrorCode};
use crate::folders::LinkGuard;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Clones share the handle.
#[derive(Debug, Clone)]
pub struct PhotoFile(Arc<Open>);

#[derive(Debug)]
struct Open {
    path: PathBuf,
    file: File,
    meta: Metadata,
}

impl PhotoFile {
    /// Opens a file (and nothing else) that lies inside the roots of `guard`.
    pub fn open(path: &Path, guard: &LinkGuard) -> Result<Self, FsError> {
        let failed = |e: io::Error| FsError::from_io(&e, path);
        let none = |why: &str| FsError::new(FsErrorCode::NotFound, why, Some(path));
        // asked before opening too: some devices do something when they are opened
        if !fs::metadata(path).map_err(failed)?.is_file() {
            return Err(none("not a file"));
        }
        let file = options().open(path).map_err(failed)?;
        let meta = file.metadata().map_err(failed)?;
        if !meta.is_file() {
            return Err(none("not a file"));
        }
        if !guard.contains(&real_path(&file).map_err(failed)?) {
            return Err(none("not in the library"));
        }
        let path = path.to_path_buf();
        Ok(Self(Arc::new(Open { path, file, meta })))
    }

    /// The path it was opened with.
    pub fn path(&self) -> &Path {
        &self.0.path
    }

    pub fn metadata(&self) -> &Metadata {
        &self.0.meta
    }

    /// Bytes when it was opened.
    pub fn size(&self) -> u64 {
        self.0.meta.len()
    }

    /// For one reader at a time: the position belongs to the handle.
    pub fn file(&self) -> &File {
        &self.0.file
    }

    /// Reads at `offset`, for any number of readers at once; 0 at the end.
    pub fn read_at(&self, buf: &mut [u8], offset: u64) -> io::Result<usize> {
        #[cfg(unix)]
        return std::os::unix::fs::FileExt::read_at(self.file(), buf, offset);
        #[cfg(windows)]
        return std::os::windows::fs::FileExt::seek_read(self.file(), buf, offset);
    }

    /// Everything, as long as it was when it was opened.
    pub fn read_all(&self) -> io::Result<Vec<u8>> {
        let mut bytes = vec![0; self.size() as usize];
        let mut at = 0;
        while at < bytes.len() {
            match self.read_at(&mut bytes[at..], at as u64) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => at += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(bytes)
    }
}

fn options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // a pipe put in place of the photo must not make us wait for a writer
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    options
}

/// Where an open file lies, without any link; asked of the system by the handle.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn real_path(file: &File) -> io::Result<PathBuf> {
    use std::os::fd::AsRawFd;
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

#[cfg(target_vendor = "apple")]
fn real_path(file: &File) -> io::Result<PathBuf> {
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStringExt;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: the descriptor is open, and F_GETPATH writes at most PATH_MAX bytes with the zero
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } == -1 {
        return Err(io::Error::last_os_error());
    }
    buf.truncate(buf.iter().position(|&b| b == 0).unwrap_or(0));
    Ok(std::ffi::OsString::from_vec(buf).into())
}

#[cfg(windows)]
fn real_path(file: &File) -> io::Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buf = vec![0u16; 512];
    loop {
        // SAFETY: the handle is open, and at most `buf.len()` units are written
        let n = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle().cast(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                // the form `fs::canonicalize` returns
                0,
            )
        } as usize;
        match n {
            0 => return Err(io::Error::last_os_error()),
            n if n < buf.len() => return Ok(std::ffi::OsString::from_wide(&buf[..n]).into()),
            // too short: `n` is what it takes
            n => buf.resize(n + 1, 0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library() -> (tempfile::TempDir, PathBuf, LinkGuard) {
        let d = tempfile::tempdir().unwrap();
        let lib = d.path().join("lib");
        fs::create_dir(&lib).unwrap();
        // as the user wrote it, on macOS through a link
        let guard = LinkGuard::new(vec![lib.clone()]);
        (d, lib, guard)
    }

    fn code(path: &Path, guard: &LinkGuard) -> FsErrorCode {
        PhotoFile::open(path, guard).unwrap_err().code
    }

    #[test]
    fn a_file_is_read_from_its_handle() {
        let (_d, lib, guard) = library();
        let p = lib.join("Hütte 🦸 100% #1.jpg");
        fs::write(&p, b"0123456789").unwrap();
        let photo = PhotoFile::open(&p, &guard).unwrap();
        assert_eq!((photo.size(), photo.path()), (10, p.as_path()));
        assert_eq!(photo.read_all().unwrap(), b"0123456789");
        let mut buf = [0; 4];
        assert_eq!(photo.read_at(&mut buf, 8).unwrap(), 2);
        assert_eq!(&buf[..2], b"89");
        assert_eq!(photo.read_at(&mut buf, 10).unwrap(), 0);
    }

    #[test]
    fn what_is_none_or_lies_elsewhere_is_not_found() {
        let (d, lib, guard) = library();
        let out = d.path().join("out.jpg");
        fs::write(&out, b"out").unwrap();
        for bad in [&lib, &lib.join("gone.jpg"), &out, &lib.join("../out.jpg")] {
            assert_eq!(code(bad, &guard), FsErrorCode::NotFound, "{bad:?}");
        }
        assert_eq!(code(&out, &LinkGuard::default()), FsErrorCode::NotFound);
    }

    #[cfg(unix)]
    #[test]
    fn links_count_by_where_they_lead() {
        use std::os::unix::fs::symlink;
        let (d, lib, guard) = library();
        fs::create_dir(d.path().join("out")).unwrap();
        fs::write(d.path().join("out/secret"), b"secret").unwrap();
        fs::write(lib.join("a.jpg"), b"a").unwrap();
        symlink(lib.join("a.jpg"), lib.join("in.jpg")).unwrap();
        symlink(d.path().join("out/secret"), lib.join("leak.jpg")).unwrap();
        symlink(d.path().join("out"), lib.join("dir")).unwrap();
        assert!(PhotoFile::open(&lib.join("in.jpg"), &guard).is_ok());
        assert_eq!(code(&lib.join("leak.jpg"), &guard), FsErrorCode::NotFound);
        assert_eq!(code(&lib.join("dir/secret"), &guard), FsErrorCode::NotFound);
    }

    /// Someone swaps the photo for a link and back as fast as they can.
    #[cfg(unix)]
    #[test]
    fn a_swap_while_opening_leaks_nothing() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicBool, Ordering};
        let (d, lib, guard) = library();
        let secret = d.path().join("secret");
        fs::write(&secret, b"secret").unwrap();
        fs::write(lib.join("photo"), b"photo!").unwrap();
        let p = lib.join("x.jpg");
        symlink(&secret, &p).unwrap();
        let stop = AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                let next = lib.join("next");
                while !stop.load(Ordering::Relaxed) {
                    fs::hard_link(lib.join("photo"), &next).unwrap();
                    fs::rename(&next, &p).unwrap();
                    symlink(&secret, &next).unwrap();
                    fs::rename(&next, &p).unwrap();
                }
            });
            let mut opened = 0;
            for _ in 0..20_000 {
                if let Ok(photo) = PhotoFile::open(&p, &guard) {
                    opened += 1;
                    let bytes = photo.read_all().unwrap();
                    if bytes != b"photo!" {
                        stop.store(true, Ordering::Relaxed);
                        panic!("read a file from outside the library");
                    }
                }
            }
            stop.store(true, Ordering::Relaxed);
            assert!(opened > 0);
        });
    }
}
