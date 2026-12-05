//! Windows Credential Manager generic-credential storage (no plaintext fallback).
#![cfg(windows)]

use std::ffi::OsStr;
use std::io;
use std::os::windows::ffi::OsStrExt;

use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
use windows_sys::Win32::Security::Credentials::{
    CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_MAX_CREDENTIAL_BLOB_SIZE,
    CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
};

/// Maximum binary payload accepted by Windows Credential Manager (`5 * 512 = 2560` bytes).
pub const MAX_SECRET_BYTES: usize = CRED_MAX_CREDENTIAL_BLOB_SIZE as usize;

struct CredGuard(*mut CREDENTIALW);

impl Drop for CredGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CredFree(self.0.cast()) };
        }
    }
}

fn wide_null(value: &str) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = OsStr::new(value).encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "credential field contains NUL",
        ));
    }
    wide.push(0);
    Ok(wide)
}

/// Read a generic Windows Credential Manager secret. Returns `Ok(None)` if not stored.
///
/// # Errors
/// Returns an OS error if `CredReadW` fails for any reason other than `ERROR_NOT_FOUND`.
pub fn read_generic(target: &str) -> io::Result<Option<Vec<u8>>> {
    let wide = wide_null(target)?;
    let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
    let ok = unsafe { CredReadW(wide.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
    if ok == 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
            return Ok(None);
        }
        return Err(err);
    }
    if cred_ptr.is_null() {
        return Ok(None);
    }
    let guard = CredGuard(cred_ptr);
    let bytes = unsafe {
        let cred = &*guard.0;
        if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
                .to_vec()
        }
    };
    Ok(Some(bytes))
}

/// Store a generic Windows Credential Manager secret scoped to the local machine user profile.
///
/// # Errors
/// Returns [`io::ErrorKind::InvalidInput`] if `secret` exceeds [`MAX_SECRET_BYTES`] (2,560 bytes)
/// or contains invalid fields, or an OS error if `CredWriteW` fails.
pub fn write_generic(target: &str, user: &str, secret: &[u8]) -> io::Result<()> {
    if secret.len() > MAX_SECRET_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("secret exceeds Windows Credential Manager {MAX_SECRET_BYTES}-byte limit"),
        ));
    }
    let blob_size = u32::try_from(secret.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "secret too large"))?;
    let mut wide_target = wide_null(target)?;
    let mut wide_user = wide_null(user)?;
    let mut blob = secret.to_vec();
    let cred = CREDENTIALW {
        Flags: 0,
        Type: CRED_TYPE_GENERIC,
        TargetName: wide_target.as_mut_ptr(),
        Comment: std::ptr::null_mut(),
        LastWritten: windows_sys::Win32::Foundation::FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        },
        CredentialBlobSize: blob_size,
        CredentialBlob: if blob.is_empty() {
            std::ptr::null_mut()
        } else {
            blob.as_mut_ptr()
        },
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        AttributeCount: 0,
        Attributes: std::ptr::null_mut(),
        TargetAlias: std::ptr::null_mut(),
        UserName: wide_user.as_mut_ptr(),
    };
    let ok = unsafe { CredWriteW(&cred, 0) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Delete a generic Windows Credential Manager secret. Missing entries return `Ok(())`.
///
/// # Errors
/// Returns an OS error if `CredDeleteW` fails with anything other than `ERROR_NOT_FOUND`.
pub fn delete_generic(target: &str) -> io::Result<()> {
    let wide = wide_null(target)?;
    let ok = unsafe { CredDeleteW(wide.as_ptr(), CRED_TYPE_GENERIC, 0) };
    if ok == 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
            return Ok(());
        }
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_credential_manager_round_trip_and_cleanup() {
        let target = format!("ai.cadre.test.{}", uuid::Uuid::new_v4().simple());
        struct Cleanup(String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = delete_generic(&self.0);
            }
        }
        let _cleanup = Cleanup(target.clone());
        assert_eq!(read_generic(&target).unwrap(), None);
        write_generic(&target, "cadre-test", b"top-secret-token").unwrap();
        assert_eq!(
            read_generic(&target).unwrap().as_deref(),
            Some(b"top-secret-token".as_slice())
        );
        let oversize = vec![b'x'; MAX_SECRET_BYTES + 1];
        assert_eq!(
            write_generic(&target, "cadre-test", &oversize)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        delete_generic(&target).unwrap();
        assert_eq!(read_generic(&target).unwrap(), None);
        // Deleting an absent credential is idempotent.
        delete_generic(&target).unwrap();
    }
}
