//! Bounded no-follow relative file reads used by `toolbox_custody` and `gear_zero_operations`.

use super::{StudioError, StudioResult};
#[cfg(unix)]
use std::io::Read;
#[cfg(unix)]
use std::path::Component;
use std::path::Path;

fn io(error: impl std::fmt::Display) -> StudioError {
    StudioError::recoverable(
        "NATIVE_IMAGE_IO",
        format!("Image files could not be accessed safely: {error}"),
    )
}

#[cfg(unix)]
fn parts(path: &Path) -> StudioResult<Vec<&std::ffi::OsStr>> {
    let mut out = Vec::new();
    for component in path.components() {
        if let Component::Normal(name) = component {
            out.push(name);
        } else {
            return Err(io("Use a relative path without traversal."));
        }
    }
    if out.is_empty() {
        return Err(io("An image file is required."));
    }
    Ok(out)
}

#[cfg(unix)]
fn parent(
    root: &Path,
    relative: &Path,
) -> StudioResult<(std::os::fd::OwnedFd, std::ffi::OsString)> {
    use rustix::fs::{open, openat, Mode, OFlags};
    let names = parts(relative)?;
    let mut fd = open(
        root,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io)?;
    for name in &names[..names.len() - 1] {
        fd = openat(
            &fd,
            *name,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(io)?;
    }
    Ok((fd, names.last().unwrap().to_os_string()))
}

#[cfg(unix)]
pub(crate) fn read(root: &Path, relative: &Path, max: u64) -> StudioResult<Vec<u8>> {
    use rustix::fs::{openat, Mode, OFlags};
    let (fd, name) = parent(root, relative)?;
    let fd = openat(
        fd,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(io)?;
    let file = std::fs::File::from(fd);
    let meta = file.metadata().map_err(io)?;
    if !meta.is_file() || meta.len() > max {
        return Err(io("Not a bounded regular file."));
    }
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes).map_err(io)?;
    if bytes.len() as u64 > max {
        return Err(io("The image grew beyond its byte limit."));
    }
    Ok(bytes)
}

#[cfg(windows)]
pub(crate) fn read(root: &Path, relative: &Path, max: u64) -> StudioResult<Vec<u8>> {
    cadre_daemon_support::win_fs::read_bounded(root, relative, max).map_err(io)
}

#[cfg(not(any(unix, windows)))]
pub(crate) fn read(_: &Path, _: &Path, _: u64) -> StudioResult<Vec<u8>> {
    Err(StudioError::recoverable(
        "PLATFORM_UNSUPPORTED",
        "Native subscription images currently require macOS, Linux, or Windows.",
    ))
}
