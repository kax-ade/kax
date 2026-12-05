//! Reparse-point-safe Windows filesystem primitives and physical file identity.
//!
//! `cadred` forbids unsafe code crate-wide, so Win32 handle inspection (`GetFileInformationByHandle`,
//! `GetFinalPathNameByHandleW`, `GetFileType`, `CreateFileW` with `FILE_FLAG_OPEN_REPARSE_POINT`,
//! handle-bound `SetFileInformationByHandle` rename/disposition, and `MoveFileExW`) lives here
//! behind a small audited safe API.
#![cfg(windows)]

use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf};

use windows_sys::Win32::Foundation::{
    LocalFree, ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS, ERROR_HANDLE_EOF, ERROR_MORE_DATA,
    ERROR_SUCCESS, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    AclSizeInformation, GetAce, GetAclInformation, GetSecurityDescriptorControl, ACE_HEADER, ACL,
    ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, INHERITED_ACE, PSECURITY_DESCRIPTOR,
    SE_DACL_PROTECTED,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileBasicInfo, FileDispositionInfo, FileIdType, FileRenameInfo, FileStreamInfo,
    GetFileInformationByHandle, GetFileInformationByHandleEx, GetFileType,
    GetFinalPathNameByHandleW, MoveFileExW, OpenFileById, ReplaceFileW, SetFileInformationByHandle,
    BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_BASIC_INFO, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_DESCRIPTOR, FILE_ID_DESCRIPTOR_0, FILE_NAME_NORMALIZED,
    FILE_READ_ATTRIBUTES, FILE_RENAME_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_STREAM_INFO, FILE_TYPE_DISK, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    OPEN_ALWAYS, OPEN_EXISTING, REPLACEFILE_IGNORE_MERGE_ERRORS,
};

const RESERVED_DOS_NAMES: &[&str] = &[
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM0",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "COM\u{00b9}",
    "COM\u{00b2}",
    "COM\u{00b3}",
    "LPT0",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "LPT\u{00b9}",
    "LPT\u{00b2}",
    "LPT\u{00b3}",
];

/// Physical volume + file index identity matching Node/libuv `lstatSync({ bigint: true })`
/// (`dev == dwVolumeSerialNumber`, `ino == (nFileIndexHigh << 32) | nFileIndexLow`).
///
/// Note: 64-bit `nFileIndex` matches libuv's `uv__fs_stat` wire representation on NTFS so
/// daemon custody checks agree with Node plugin frames.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhysicalIdentity {
    pub volume: u64,
    pub file_id: u64,
    pub links: u64,
    pub is_dir: bool,
    pub is_reparse_point: bool,
    pub size: u64,
}

fn wide_null(path: &Path) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path contains NUL",
        ));
    }
    wide.push(0);
    Ok(wide)
}

fn is_reserved_dos_name(component: &str) -> bool {
    let stem = component.split('.').next().unwrap_or(component);
    RESERVED_DOS_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

fn validate_component(name: &OsStr) -> io::Result<&str> {
    let text = name.to_str().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows path component must be valid UTF-8",
        )
    })?;
    if text.is_empty()
        || text.contains(':')
        || text.contains('\0')
        || text.contains('/')
        || text.contains('\\')
        || text.ends_with('.')
        || text.ends_with(' ')
        || is_reserved_dos_name(text)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid Windows path component",
        ));
    }
    Ok(text)
}

fn file_info_from_handle(handle: std::os::windows::io::RawHandle) -> io::Result<PhysicalIdentity> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(handle as _, &mut info) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(PhysicalIdentity {
        volume: u64::from(info.dwVolumeSerialNumber),
        file_id: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        links: u64::from(info.nNumberOfLinks),
        is_dir: (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0,
        is_reparse_point: (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0,
        size: (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow),
    })
}

fn ensure_disk_file_handle(handle: std::os::windows::io::RawHandle) -> io::Result<()> {
    let kind = unsafe { GetFileType(handle as _) };
    if kind != FILE_TYPE_DISK {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "handle is not a regular disk file",
        ));
    }
    Ok(())
}

fn final_path_from_raw(handle: std::os::windows::io::RawHandle) -> io::Result<PathBuf> {
    let needed = unsafe {
        GetFinalPathNameByHandleW(handle as _, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED)
    };
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            handle as _,
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || (written as usize) >= buf.len() {
        return Err(io::Error::last_os_error());
    }
    buf.truncate(written as usize);
    Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf)))
}

fn open_dir_nofollow(path: &Path) -> io::Result<(OwnedHandle, PhysicalIdentity, PathBuf)> {
    let wide = wide_null(path)?;
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let owned = unsafe { OwnedHandle::from_raw_handle(handle as _) };
    let id = file_info_from_handle(owned.as_raw_handle())?;
    if id.is_reparse_point {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "reparse points and symbolic links are not allowed",
        ));
    }
    if !id.is_dir {
        return Err(io::Error::new(
            io::ErrorKind::NotADirectory,
            "path is not a directory",
        ));
    }
    let final_p = final_path_from_raw(owned.as_raw_handle())?;
    Ok((owned, id, final_p))
}

fn ensure_contained(child: &Path, ancestor: &Path) -> io::Result<()> {
    if !child.starts_with(ancestor) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "resolved handle path escaped its verified root",
        ));
    }
    Ok(())
}

/// Inspect physical identity without following a symlink or junction at `path`.
///
/// # Errors
/// Returns an I/O error if `path` cannot be opened or queried.
pub fn physical_identity_raw(path: &Path) -> io::Result<PhysicalIdentity> {
    let wide = wide_null(path)?;
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let owned = unsafe { OwnedHandle::from_raw_handle(handle as _) };
    file_info_from_handle(owned.as_raw_handle())
}

/// Inspect physical identity and reject symlinks/junctions (`FILE_ATTRIBUTE_REPARSE_POINT`).
///
/// # Errors
/// Returns an error if `path` does not exist, cannot be queried, or is a reparse point.
pub fn physical_identity(path: &Path) -> io::Result<PhysicalIdentity> {
    let id = physical_identity_raw(path)?;
    if id.is_reparse_point {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "reparse points and symbolic links are not allowed",
        ));
    }
    Ok(id)
}

/// Verify that an already-opened [`File`] refers to a regular disk file (`FILE_TYPE_DISK`).
///
/// Rejects pipes, devices, and console handles without performing blocking I/O.
///
/// # Errors
/// Returns an `InvalidInput` I/O error if `GetFileType` does not report `FILE_TYPE_DISK`.
pub fn ensure_disk_file(file: &File) -> io::Result<()> {
    ensure_disk_file_handle(file.as_raw_handle())
}

/// Inspect whether an already-opened [`File`] carries any named NTFS alternate data streams
/// besides the unnamed default `::$DATA` stream (`GetFileInformationByHandleEx(FileStreamInfo)`).
///
/// # Errors
/// Returns an OS error if stream enumeration fails unexpectedly.
pub fn has_named_streams(file: &File) -> io::Result<bool> {
    let default_data: Vec<u16> = "::$DATA".encode_utf16().collect();
    let mut capacity = 1024usize;
    loop {
        let words = capacity.div_ceil(std::mem::size_of::<usize>());
        let mut storage = vec![0usize; words];
        let byte_len = u32::try_from(storage.len() * std::mem::size_of::<usize>())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "stream buffer overflow"))?;
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle() as _,
                FileStreamInfo,
                storage.as_mut_ptr().cast(),
                byte_len,
            )
        };
        if ok == 0 {
            let err = io::Error::last_os_error();
            match err.raw_os_error() {
                Some(code) if code == ERROR_HANDLE_EOF as i32 => return Ok(false),
                Some(code) if code == ERROR_MORE_DATA as i32 => {
                    capacity = capacity
                        .checked_mul(2)
                        .filter(|&n| n <= 16 * 1024 * 1024)
                        .ok_or_else(|| {
                            io::Error::new(io::ErrorKind::InvalidData, "stream list too large")
                        })?;
                    continue;
                }
                _ => return Err(err),
            }
        }
        let base = storage.as_ptr().cast::<u8>();
        let total_bytes = storage.len() * std::mem::size_of::<usize>();
        let mut offset = 0usize;
        let name_offset = std::mem::offset_of!(FILE_STREAM_INFO, StreamName);
        loop {
            if offset + name_offset > total_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated FILE_STREAM_INFO entry",
                ));
            }
            let entry = unsafe { &*base.add(offset).cast::<FILE_STREAM_INFO>() };
            let name_bytes = entry.StreamNameLength as usize;
            if !name_bytes.is_multiple_of(2) || offset + name_offset + name_bytes > total_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid FILE_STREAM_INFO name length",
                ));
            }
            let units = name_bytes / 2;
            let name_ptr = unsafe { base.add(offset + name_offset).cast::<u16>() };
            let name = unsafe { std::slice::from_raw_parts(name_ptr, units) };
            let is_default = name.len() == default_data.len()
                && name.iter().zip(default_data.iter()).all(|(&a, &b)| {
                    u8::try_from(a).is_ok_and(|c| u16::from(c.to_ascii_uppercase()) == b)
                });
            if !is_default {
                return Ok(true);
            }
            if entry.NextEntryOffset == 0 {
                return Ok(false);
            }
            let next = offset
                .checked_add(entry.NextEntryOffset as usize)
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidData, "stream offset overflow")
                })?;
            if next <= offset || next >= total_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid FILE_STREAM_INFO chain",
                ));
            }
            offset = next;
        }
    }
}

/// Inspect whether an already-opened [`File`] (opened with `READ_CONTROL`, included in
/// `GENERIC_READ`) has an inherited-only DACL: not `SE_DACL_PROTECTED`, non-null DACL, and every
/// ACE carries `INHERITED_ACE`.
///
/// Files with explicit or protected DACLs return `Ok(false)` so callers do not silently widen
/// permissions by publishing a freshly created staging file with inherited directory permissions.
///
/// # Errors
/// Returns an OS error if the handle's security descriptor cannot be queried.
pub fn has_inherited_only_dacl(file: &File) -> io::Result<bool> {
    struct LocalSd(PSECURITY_DESCRIPTOR);
    impl Drop for LocalSd {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle() as _,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut sd,
        )
    };
    let _guard = LocalSd(sd);
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    if sd.is_null() || dacl.is_null() {
        return Ok(false);
    }
    let mut control: u16 = 0;
    let mut revision: u32 = 0;
    let ok = unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    if (control & SE_DACL_PROTECTED) != 0 {
        return Ok(false);
    }
    let mut size_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetAclInformation(
            dacl,
            std::ptr::addr_of_mut!(size_info).cast(),
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    for index in 0..size_info.AceCount {
        let mut ace_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
        let ok = unsafe { GetAce(dacl, index, &mut ace_ptr) };
        if ok == 0 || ace_ptr.is_null() {
            return Err(io::Error::last_os_error());
        }
        let header = unsafe { &*ace_ptr.cast::<ACE_HEADER>() };
        if (u32::from(header.AceFlags) & INHERITED_ACE) == 0 {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Inspect physical identity of an already-opened [`File`].
///
/// # Errors
/// Returns an OS error if `GetFileInformationByHandle` fails.
pub fn handle_identity(file: &File) -> io::Result<PhysicalIdentity> {
    file_info_from_handle(file.as_raw_handle())
}

/// Read the kernel-normalized path of an open handle (`GetFinalPathNameByHandleW`).
///
/// # Errors
/// Returns an OS error if the handle path cannot be resolved.
pub fn final_path(file: &File) -> io::Result<PathBuf> {
    final_path_from_raw(file.as_raw_handle())
}

/// Open a non-reparse directory as a [`File`] handle (suitable for pinning with `final_path`
/// and `handle_identity`).
///
/// # Errors
/// Returns an I/O error if `path` is missing, a reparse point, or not a directory.
pub fn open_dir_handle(path: &Path) -> io::Result<File> {
    let (owned, _, _) = open_dir_nofollow(path)?;
    Ok(File::from(owned))
}

/// Open a regular disk file or directory without following a symlink or junction.
///
/// # Errors
/// Returns an I/O error if `path` cannot be opened, is a reparse point, or is not a disk file/directory.
pub fn open_entry_nofollow(path: &Path) -> io::Result<(File, PhysicalIdentity)> {
    let wide = wide_null(path)?;
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(handle as _) };
    let id = handle_identity(&file)?;
    if id.is_reparse_point {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "reparse points and symbolic links are not allowed",
        ));
    }
    if !id.is_dir {
        ensure_disk_file_handle(file.as_raw_handle())?;
    }
    Ok((file, id))
}

/// Create a brand-new regular file directly inside a verified directory handle without following
/// reparse points.
///
/// # Errors
/// Returns an I/O error if `name` is invalid, already exists, or escapes `parent`.
pub fn create_file_excl(parent: &File, name: &str) -> io::Result<File> {
    validate_component(OsStr::new(name))?;
    let parent_final = final_path(parent)?;
    let target = parent_final.join(name);
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&target)?;
    let child_final = final_path(&file)?;
    ensure_contained(&child_final, &parent_final)?;
    Ok(file)
}

fn relative_parts(relative: &Path) -> io::Result<Vec<&str>> {
    let mut out = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(name) => out.push(validate_component(name)?),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "use a relative path without traversal",
                ));
            }
        }
    }
    if out.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "relative file path is required",
        ));
    }
    Ok(out)
}

struct CreatedDirs(Vec<PathBuf>);
impl CreatedDirs {
    fn disarm(&mut self) {
        self.0.clear();
    }
}
impl Drop for CreatedDirs {
    fn drop(&mut self) {
        for dir in self.0.iter().rev() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

struct VerifiedParent {
    _root_handle: OwnedHandle,
    _parent_handle: OwnedHandle,
    root_final: PathBuf,
    parent_final: PathBuf,
    name: String,
    created: CreatedDirs,
}

impl VerifiedParent {
    fn target_path(&self) -> PathBuf {
        self.parent_final.join(&self.name)
    }

    fn verify_child(&self, handle: std::os::windows::io::RawHandle) -> io::Result<PathBuf> {
        let child_final = final_path_from_raw(handle)?;
        ensure_contained(&child_final, &self.parent_final)?;
        ensure_contained(&child_final, &self.root_final)?;
        Ok(child_final)
    }
}

fn ensure_safe_parent(
    root: &Path,
    relative: &Path,
    create_parents: bool,
) -> io::Result<VerifiedParent> {
    let names = relative_parts(relative)?;
    let (root_handle, _root_id, root_final) = open_dir_nofollow(root)?;
    let mut current_path = root_final.clone();
    let mut current_handle: Option<OwnedHandle> = None;
    let mut created = CreatedDirs(Vec::new());
    for name in &names[..names.len() - 1] {
        let next_path = current_path.join(name);
        if create_parents {
            match std::fs::create_dir(&next_path) {
                Ok(()) => created.0.push(next_path.clone()),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        let (dir_handle, _dir_id, dir_final) = open_dir_nofollow(&next_path)?;
        ensure_contained(&dir_final, &current_path)?;
        ensure_contained(&dir_final, &root_final)?;
        current_path = dir_final;
        current_handle = Some(dir_handle);
    }
    let parent_handle = match current_handle {
        Some(h) => h,
        None => {
            let (h, _, p) = open_dir_nofollow(&root_final)?;
            ensure_contained(&p, &root_final)?;
            h
        }
    };
    Ok(VerifiedParent {
        _root_handle: root_handle,
        _parent_handle: parent_handle,
        root_final,
        parent_final: current_path,
        name: (*names.last().unwrap()).to_owned(),
        created,
    })
}

fn open_regular_nofollow(path: &Path) -> io::Result<(File, PhysicalIdentity)> {
    let wide = wide_null(path)?;
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(handle as _) };
    ensure_disk_file_handle(file.as_raw_handle())?;
    let id = handle_identity(&file)?;
    if id.is_reparse_point || id.is_dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    Ok((file, id))
}

/// Open a regular private file directly inside `root` without following reparse points and verify
/// the opened handle's kernel path remains inside `root`.
///
/// # Errors
/// Returns an I/O error if `root` or `name` is invalid, a reparse point, not a disk file, or escapes `root`.
pub fn open_private_file(root: &Path, name: &str, create: bool) -> io::Result<File> {
    let verified = ensure_safe_parent(root, Path::new(name), false)?;
    let target = verified.target_path();
    let wide = wide_null(&target)?;
    let access = if create {
        GENERIC_READ | GENERIC_WRITE
    } else {
        GENERIC_READ
    };
    let disposition = if create { OPEN_ALWAYS } else { OPEN_EXISTING };
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            disposition,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(handle as _) };
    ensure_disk_file_handle(file.as_raw_handle())?;
    let id = handle_identity(&file)?;
    if id.is_reparse_point || id.is_dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    verified.verify_child(file.as_raw_handle())?;
    Ok(file)
}

/// Rename an already-open file handle atomically via `SetFileInformationByHandle(FileRenameInfo)`.
///
/// The handle must have been opened with `DELETE` access right. Because the operation acts directly
/// on the open handle, no other process can swap the source file before publication.
///
/// # Errors
/// Returns an I/O error (`AlreadyExists` when `replace == false` and `target` exists) if the
/// target path is invalid or `SetFileInformationByHandle` fails.
pub fn rename_open_handle(file: &File, target: &Path, replace: bool) -> io::Result<()> {
    let target_wide: Vec<u16> = target.as_os_str().encode_wide().collect();
    if target_wide.is_empty() || target_wide.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid rename target",
        ));
    }
    let name_bytes = target_wide
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "rename target too long"))?;
    let header_len = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let total_len = header_len + (target_wide.len() + 1) * std::mem::size_of::<u16>();
    let struct_size = std::mem::size_of::<FILE_RENAME_INFO>().max(total_len);
    let words = struct_size.div_ceil(std::mem::size_of::<usize>());
    let mut storage = vec![0usize; words];
    let info_ptr = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    unsafe {
        (*info_ptr).Anonymous.ReplaceIfExists = replace;
        (*info_ptr).RootDirectory = std::ptr::null_mut();
        (*info_ptr).FileNameLength = name_bytes;
        let dst = std::ptr::addr_of_mut!((*info_ptr).FileName).cast::<u16>();
        std::ptr::copy_nonoverlapping(target_wide.as_ptr(), dst, target_wide.len());
        *dst.add(target_wide.len()) = 0;
    }
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as _,
            FileRenameInfo,
            info_ptr.cast(),
            struct_size as u32,
        )
    };
    if ok == 0 {
        let err = io::Error::last_os_error();
        if !replace
            && matches!(
                err.raw_os_error(),
                Some(code) if code == ERROR_ALREADY_EXISTS as i32 || code == ERROR_FILE_EXISTS as i32
            )
        {
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, err));
        }
        return Err(err);
    }
    Ok(())
}

/// Mark an already-open temporary file handle for deletion on close via `FileDispositionInfo`.
pub fn mark_delete_on_close(file: &File) {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    let _ = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as _,
            FileDispositionInfo,
            std::ptr::addr_of!(info).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
}

/// Delete a regular non-reparse file by its NTFS `(volume, file_id)` identity using
/// `OpenFileById` + `SetFileInformationByHandle(FileDispositionInfo)`.
///
/// Follows the physical file even if its parent directory was renamed on the same volume, and
/// refuses to touch a recreated file at the old path (which has a different `file_id`).
///
/// # Errors
/// Returns an I/O error if the volume anchor cannot be opened.
pub fn delete_file_by_id(volume_anchor: &Path, volume: u64, file_id: u64) -> io::Result<bool> {
    let mut anchor_root = PathBuf::new();
    for component in volume_anchor.components() {
        match component {
            Component::Prefix(p) => anchor_root.push(p.as_os_str()),
            Component::RootDir => {
                anchor_root.push(component.as_os_str());
                break;
            }
            _ => break,
        }
    }
    let anchor_path = if anchor_root.as_os_str().is_empty() {
        volume_anchor
    } else {
        anchor_root.as_path()
    };
    let wide = wide_null(anchor_path)?;
    let vol_handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if vol_handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let vol_owned = unsafe { OwnedHandle::from_raw_handle(vol_handle as _) };
    let desc = FILE_ID_DESCRIPTOR {
        dwSize: std::mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
        Type: FileIdType,
        Anonymous: FILE_ID_DESCRIPTOR_0 {
            FileId: file_id as i64,
        },
    };
    let raw = unsafe {
        OpenFileById(
            vol_owned.as_raw_handle() as _,
            &desc,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Ok(false);
    }
    let by_id = unsafe { File::from_raw_handle(raw as _) };
    let Ok(id) = handle_identity(&by_id) else {
        return Ok(false);
    };
    if id.is_dir || id.is_reparse_point || id.volume != volume || id.file_id != file_id {
        return Ok(false);
    }
    // NTFS does not support FileDispositionInfo on an OpenFileById handle directly (it is not
    // bound to a directory entry). Resolve its current normalized path via the kernel handle,
    // reopen that path without following reparse points, re-verify the exact physical identity,
    // and mark that path-bound handle delete-on-close.
    let current_path = final_path(&by_id)?;
    drop(by_id);
    let current_wide = wide_null(&current_path)?;
    let del_raw = unsafe {
        CreateFileW(
            current_wide.as_ptr(),
            DELETE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if del_raw == INVALID_HANDLE_VALUE {
        return Ok(false);
    }
    let named = unsafe { File::from_raw_handle(del_raw as _) };
    let Ok(named_id) = handle_identity(&named) else {
        return Ok(false);
    };
    if named_id.is_dir
        || named_id.is_reparse_point
        || named_id.volume != volume
        || named_id.file_id != file_id
    {
        return Ok(false);
    }
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    let ok = unsafe {
        SetFileInformationByHandle(
            named.as_raw_handle() as _,
            FileDispositionInfo,
            std::ptr::addr_of!(info).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(true)
}

/// Move `from` to `to` via Win32 `MoveFileExW` (`MOVEFILE_WRITE_THROUGH`, optional replace).
///
/// # Errors
/// Returns an I/O error (`AlreadyExists` when `replace == false` and `to` exists).
pub fn move_file(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    let src = wide_null(from)?;
    let dst = wide_null(to)?;
    let flags = MOVEFILE_WRITE_THROUGH
        | if replace {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
    let ok = unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), flags) };
    if ok == 0 {
        let err = io::Error::last_os_error();
        if !replace
            && matches!(
                err.raw_os_error(),
                Some(code) if code == ERROR_ALREADY_EXISTS as i32 || code == ERROR_FILE_EXISTS as i32
            )
        {
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, err));
        }
        return Err(err);
    }
    Ok(())
}

/// Return `(last_write_time, change_time)` in 100ns NTFS ticks via
/// `GetFileInformationByHandleEx(FileBasicInfo)`, providing true metadata/content change time
/// (`ChangeTime`, equivalent to POSIX `st_ctime`).
///
/// # Errors
/// Returns an I/O error if `GetFileInformationByHandleEx` fails.
pub fn file_basic_timestamps(file: &File) -> io::Result<(i64, i64)> {
    let mut info: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as _,
            FileBasicInfo,
            std::ptr::addr_of_mut!(info).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.LastWriteTime, info.ChangeTime))
}

/// Atomically replace an existing file `target` with `replacement` via `ReplaceFileW`,
/// preserving the destination's DACL, attributes, creation time, and object ID.
///
/// # Errors
/// Returns an I/O error if either path is invalid or `ReplaceFileW` fails.
pub fn replace_file_preserving_metadata(target: &Path, replacement: &Path) -> io::Result<()> {
    let dst = wide_null(target)?;
    let src = wide_null(replacement)?;
    let ok = unsafe {
        ReplaceFileW(
            dst.as_ptr(),
            src.as_ptr(),
            std::ptr::null(),
            REPLACEFILE_IGNORE_MERGE_ERRORS,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Open a regular file at `relative` under `root` without following reparse points and verify
/// the opened handle's kernel path remains inside `root`.
///
/// # Errors
/// Returns an I/O error if any component is invalid, a reparse point, not a regular disk file,
/// or escapes `root`.
pub fn open_regular_read(root: &Path, relative: &Path) -> io::Result<File> {
    let verified = ensure_safe_parent(root, relative, false)?;
    let (file, _) = open_regular_nofollow(&verified.target_path())?;
    verified.verify_child(file.as_raw_handle())?;
    Ok(file)
}

/// Read a bounded regular file under `root` without traversing reparse points.
///
/// # Errors
/// Returns an I/O error if any component is a reparse point, not a regular file, or exceeds `max`.
pub fn read_bounded(root: &Path, relative: &Path, max: u64) -> io::Result<Vec<u8>> {
    let verified = ensure_safe_parent(root, relative, false)?;
    let (file, id) = open_regular_nofollow(&verified.target_path())?;
    verified.verify_child(file.as_raw_handle())?;
    if id.size > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file exceeds byte limit",
        ));
    }
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file grew beyond byte limit",
        ));
    }
    Ok(bytes)
}

/// Read a verified byte range from a regular file under `root` without following reparse points.
///
/// # Errors
/// Returns an error if the file changed size, returned fewer bytes than verified, is not regular,
/// or cannot be read.
pub fn read_range(
    root: &Path,
    relative: &Path,
    offset: u64,
    expected: u64,
    max: u64,
    length: usize,
) -> io::Result<Vec<u8>> {
    let verified = ensure_safe_parent(root, relative, false)?;
    let (mut file, id) = open_regular_nofollow(&verified.target_path())?;
    verified.verify_child(file.as_raw_handle())?;
    if id.size != expected || expected > max || offset > expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file size changed or range is invalid",
        ));
    }
    let remaining = expected - offset;
    let want = usize::try_from(remaining.min(length as u64)).unwrap_or(length);
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![0u8; want];
    file.read_exact(&mut bytes)?;
    if handle_identity(&file)?.size != expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file size changed during range read",
        ));
    }
    Ok(bytes)
}

/// Atomically write `bytes` under `root`/`relative` without following reparse points.
///
/// Uses an exclusively-opened temporary handle (`share_mode(0)`) renamed directly on the open
/// handle via `SetFileInformationByHandle(FileRenameInfo)`. When `replace == false`, fails with
/// [`io::ErrorKind::AlreadyExists`] if the target already exists.
///
/// # Errors
/// Returns an I/O error if validation, creation, flushing, or atomic rename fails.
pub fn write_atomic(root: &Path, relative: &Path, bytes: &[u8], replace: bool) -> io::Result<()> {
    let mut verified = ensure_safe_parent(root, relative, true)?;
    let target = verified.target_path();
    if !replace {
        if physical_identity_raw(&target).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "destination already exists",
            ));
        }
    } else if let Ok(existing) = physical_identity_raw(&target) {
        if existing.is_reparse_point || existing.is_dir {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cannot replace a reparse point or directory",
            ));
        }
    }
    let temp = verified
        .parent_final
        .join(format!(".cadre-{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut file = OpenOptions::new()
        .write(true)
        .access_mode(GENERIC_WRITE | DELETE)
        .share_mode(0)
        .create_new(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&temp)?;
    let publish = (|| -> io::Result<()> {
        verified.verify_child(file.as_raw_handle())?;
        file.write_all(bytes)?;
        file.sync_all()?;
        rename_open_handle(&file, &target, replace)
    })();
    if publish.is_ok() {
        verified.created.disarm();
    } else {
        mark_delete_on_close(&file);
    }
    drop(file);
    publish
}

/// Remove a file or empty directory under `root` without traversing reparse points.
///
/// Missing entries return `Ok(())`.
///
/// # Errors
/// Returns an I/O error if parent traversal fails or removal fails with a non-NotFound error.
pub fn remove_checked(root: &Path, relative: &Path, directory: bool) -> io::Result<()> {
    let verified = match ensure_safe_parent(root, relative, false) {
        Ok(value) => value,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    let target = verified.target_path();
    match physical_identity_raw(&target) {
        Ok(id) if id.is_reparse_point => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cannot remove a reparse point",
            ));
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
        Ok(_) => {}
    }
    let res = if directory {
        std::fs::remove_dir(&target)
    } else {
        std::fs::remove_file(&target)
    };
    match res {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Checked create-only asset import matching `gear_zero_assets::write_asset_checked` semantics.
///
/// Returns `Ok(true)` if newly written, `Ok(false)` if identical bytes were already present.
/// Keeps the temporary file exclusively open (`share_mode(0)`) across `before_commit` and
/// renames directly on the open handle.
///
/// # Errors
/// Maps I/O, existing-different-content, non-regular-file, and race errors through the caller's
/// error constructors.
#[allow(clippy::too_many_arguments)]
pub fn write_checked_no_replace<E, G>(
    root: &Path,
    relative: &Path,
    bytes: &[u8],
    max_existing: u64,
    before_commit: impl FnOnce() -> Result<G, E>,
    map_io: impl Fn(io::Error) -> E,
    on_not_file: impl Fn() -> E,
    on_diff: impl Fn() -> E,
    on_race: impl Fn() -> E,
) -> Result<bool, E> {
    let mut verified = ensure_safe_parent(root, relative, true).map_err(&map_io)?;
    let target = verified.target_path();
    match open_regular_nofollow(&target) {
        Ok((file, _id)) => {
            verified
                .verify_child(file.as_raw_handle())
                .map_err(&map_io)?;
            let mut existing = Vec::new();
            file.take(max_existing + 1)
                .read_to_end(&mut existing)
                .map_err(&map_io)?;
            if existing == bytes {
                verified.created.disarm();
                return Ok(false);
            }
            return Err(on_diff());
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) if err.kind() == io::ErrorKind::InvalidInput => return Err(on_not_file()),
        Err(err) => return Err(map_io(err)),
    }
    let temp = verified
        .parent_final
        .join(format!(".asset-{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut file = OpenOptions::new()
        .write(true)
        .access_mode(GENERIC_WRITE | DELETE)
        .share_mode(0)
        .create_new(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&temp)
        .map_err(&map_io)?;
    let result = (|| -> Result<bool, E> {
        verified
            .verify_child(file.as_raw_handle())
            .map_err(&map_io)?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(&map_io)?;
        let _guard = before_commit()?;
        match rename_open_handle(&file, &target, false) {
            Ok(()) => {
                verified.created.disarm();
                Ok(true)
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Err(on_race()),
            Err(err) => Err(map_io(err)),
        }
    })();
    if result.is_err() {
        mark_delete_on_close(&file);
    }
    drop(file);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_identity_distinguishes_replaced_directory_at_same_path() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project");
        std::fs::create_dir(&dir).unwrap();
        let before = physical_identity(&dir).unwrap();
        assert!(before.is_dir);
        assert!(!before.is_reparse_point);
        std::fs::rename(&dir, temp.path().join("old")).unwrap();
        std::fs::create_dir(&dir).unwrap();
        let after = physical_identity(&dir).unwrap();
        assert_ne!(
            (before.volume, before.file_id),
            (after.volume, after.file_id)
        );
    }

    #[test]
    fn write_atomic_and_read_bounded_reject_reparse_junction_and_invalid_names() {
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write_atomic(temp.path(), Path::new("sub/data.bin"), b"hello", false).unwrap();
        assert_eq!(
            read_bounded(temp.path(), Path::new("sub/data.bin"), 1024).unwrap(),
            b"hello"
        );
        assert_eq!(
            read_range(temp.path(), Path::new("sub/data.bin"), 1, 5, 1024, 10).unwrap(),
            b"ello"
        );
        assert_eq!(
            write_atomic(temp.path(), Path::new("sub/data.bin"), b"other", false)
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        write_atomic(temp.path(), Path::new("sub/data.bin"), b"updated", true).unwrap();
        assert_eq!(
            read_bounded(temp.path(), Path::new("sub/data.bin"), 1024).unwrap(),
            b"updated"
        );
        // Reject DOS device names, trailing dot/space, and ADS colons.
        for bad in ["CON", "nul.txt", "sub/foo.", "sub/bar ", "sub/a:ads"] {
            assert_eq!(
                write_atomic(temp.path(), Path::new(bad), b"x", true)
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::InvalidInput,
                "expected invalid input for {bad}"
            );
        }
        // Create an NTFS directory junction (requires no Developer Mode elevation).
        use std::os::windows::process::CommandExt as _;
        let junction = temp.path().join("linked");
        let status = cadre_process::command("cmd")
            .creation_flags(0x0800_0000)
            .args([
                "/C",
                "mklink",
                "/J",
                junction.to_str().unwrap(),
                outside.path().to_str().unwrap(),
            ])
            .status()
            .unwrap();
        assert!(status.success());
        assert!(physical_identity(&junction).is_err());
        assert!(write_atomic(temp.path(), Path::new("linked/escape.txt"), b"x", true).is_err());
        assert!(open_private_file(temp.path(), "linked", false).is_err());
        assert!(!outside.path().join("escape.txt").exists());
    }

    #[test]
    fn named_streams_inherited_dacl_and_pinned_dir_namespace_lock_work() {
        let temp = tempfile::tempdir().unwrap();
        let sub = temp.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let plain = sub.join("plain.txt");
        std::fs::write(&plain, b"data").unwrap();
        let f = File::open(&plain).unwrap();
        assert!(!has_named_streams(&f).unwrap());
        assert!(has_inherited_only_dacl(&f).unwrap());
        drop(f);

        // Attach a named NTFS alternate data stream and verify detection.
        let ads_path = format!("{}:secret", plain.to_str().unwrap());
        std::fs::write(&ads_path, b"hidden stream").unwrap();
        let f = File::open(&plain).unwrap();
        assert!(has_named_streams(&f).unwrap());
        drop(f);

        // Pinning a directory with FILE_LIST_DIRECTORY (0x1) and without FILE_SHARE_DELETE
        // prevents renaming or deleting it while allowing child file operations inside it.
        let dir = OpenOptions::new()
            .access_mode(1) // FILE_LIST_DIRECTORY
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&sub)
            .unwrap();
        let moved = temp.path().join("moved");
        assert!(
            std::fs::rename(&sub, &moved).is_err(),
            "pinned directory without FILE_SHARE_DELETE must resist rename"
        );
        let target = final_path(&dir).unwrap().join("renamed.txt");
        let src = OpenOptions::new()
            .access_mode(GENERIC_READ | DELETE)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&plain)
            .unwrap();
        rename_open_handle(&src, &target, false).unwrap();
        drop(src);
        drop(dir);
        assert!(!plain.exists());
        assert_eq!(std::fs::read(sub.join("renamed.txt")).unwrap(), b"data");
    }

    #[test]
    fn delete_file_by_id_follows_renamed_parent_without_touching_recreated_path() {
        let temp = tempfile::tempdir().unwrap();
        let original_dir = temp.path().join("meta");
        let moved_dir = temp.path().join("meta-backup");
        std::fs::create_dir(&original_dir).unwrap();
        let lock = original_dir.join("index.lock");
        std::fs::write(&lock, b"ours").unwrap();
        let id = physical_identity(&lock).unwrap();
        std::fs::rename(&original_dir, &moved_dir).unwrap();
        std::fs::create_dir(&original_dir).unwrap();
        std::fs::write(&lock, b"other").unwrap();
        assert!(delete_file_by_id(&lock, id.volume, id.file_id).unwrap());
        assert!(!moved_dir.join("index.lock").exists());
        assert_eq!(std::fs::read(&lock).unwrap(), b"other");
    }
}
