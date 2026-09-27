//! An owner-only access-control list for a directory on Windows (#755).
//!
//! `cadred`'s state directory is `0o700` on Unix, and until this existed it had no stated ACL on
//! Windows at all: it inherited `%USERPROFILE%`'s. [`apply_owner_only_acl`] gives it a *protected*
//! DACL — inheritance from the parent off — granting full control to the current user and to
//! `SYSTEM` only, inherited by everything below.
//!
//! **Here rather than in `cadred`**, because `cadred` is `#![forbid(unsafe_code)]` and this crate
//! already holds the workspace's Win32 calls (`liveness::process`). What `cadred` sees is a safe
//! function that answers "did it have to change anything".
//!
//! The SDDL helpers ([`is_protected`], [`aces`], [`trustees`]) are plain string functions and
//! compile everywhere, so their parsing is tested on every platform even though only Windows ever
//! feeds them a real descriptor.

/// Whether a DACL SDDL string (`D:PAI(...)`) is protected: the flag run between `D:` and the first
/// ACE carries `P`.
#[must_use]
pub fn is_protected(sddl: &str) -> bool {
    sddl.strip_prefix("D:")
        .map(|rest| rest.split('(').next().unwrap_or_default())
        .is_some_and(|flags| flags.contains('P'))
}

/// The ACEs of a DACL SDDL string, parentheses stripped, sorted — so two orderings of one set
/// compare equal.
#[must_use]
pub fn aces(sddl: &str) -> Vec<String> {
    let mut aces: Vec<String> = sddl
        .split('(')
        .skip(1)
        .map(|ace| ace.trim_end_matches(')').to_string())
        .collect();
    aces.sort();
    aces
}

/// The trustee (last field) of each ACE, sorted and de-duplicated.
#[must_use]
pub fn trustees(sddl: &str) -> Vec<String> {
    let mut who: Vec<String> = aces(sddl)
        .iter()
        .map(|ace| ace.rsplit(';').next().unwrap_or_default().to_string())
        .collect();
    who.sort();
    who.dedup();
    who
}

#[cfg(windows)]
pub use windows::{current_user_sid, dacl_sddl, desired_dacl_sddl};

/// Give `dir` a protected DACL granting only the current user and `SYSTEM` full control,
/// inherited by files and folders below. Returns whether it had to change anything.
///
/// # Errors
///
/// A sentence naming the Win32 call that failed.
#[cfg(windows)]
pub fn apply_owner_only_acl(dir: &std::path::Path) -> Result<bool, String> {
    windows::apply_owner_only_acl(dir)
}

#[cfg(windows)]
mod windows {
    //! The Win32 half.
    //!
    //! Built from SDDL rather than ACE by ACE: `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;<user sid>)` is
    //! "protected (inheritance from the parent off), full control for SYSTEM and for this user,
    //! inherited by files and folders below". `SetNamedSecurityInfoW` propagates the inheritable
    //! ACEs to every existing child whose own ACEs are inherited, which is every file this daemon
    //! created.
    //!
    //! **Applied only when it differs.** Propagation walks the whole tree, `worktrees/` included,
    //! and doing that on every start would put a checkout-sized cost on each boot. The comparison is
    //! between two strings the *same* API rendered — the current DACL, and the desired one after a
    //! round trip — so the abbreviations Windows chooses for well-known SIDs cannot make them
    //! disagree.

    use std::path::Path;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
        ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
        SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    use super::{aces, is_protected};

    fn desired() -> Result<SecurityDescriptor, String> {
        let sid = current_user_sid()?;
        SecurityDescriptor::from_sddl(&format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{sid})"))
    }

    /// The DACL [`apply_owner_only_acl`] puts on a directory, rendered back through the same API
    /// that renders a real one -- so a test can compare the two exactly, alias for alias, rather
    /// than guessing which two-letter abbreviation Windows chose for the current user.
    pub fn desired_dacl_sddl() -> Result<String, String> {
        desired()?.to_sddl()
    }

    /// See [`super::apply_owner_only_acl`].
    pub fn apply_owner_only_acl(dir: &Path) -> Result<bool, String> {
        let desired = desired()?;
        let current = dacl_sddl(dir)?;
        if is_protected(&current) && aces(&current) == aces(&desired.to_sddl()?) {
            return Ok(false);
        }
        let dacl = desired.dacl()?;
        let wide = wide_path(dir);
        // SAFETY: `wide` is NUL-terminated and outlives the call; `dacl` points into `desired`,
        // which is alive until the end of this function; null owner/group/SACL are "unchanged".
        let status = unsafe {
            SetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                dacl,
                std::ptr::null(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!("SetNamedSecurityInfoW failed with {status}"));
        }
        Ok(true)
    }

    /// The DACL of `path`, rendered as SDDL.
    pub fn dacl_sddl(path: &Path) -> Result<String, String> {
        let wide = wide_path(path);
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: `wide` is NUL-terminated; every out-pointer we do not want is null, which the
        // API accepts; `descriptor` is freed by the guard below.
        let status = unsafe {
            GetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!("GetNamedSecurityInfoW failed with {status}"));
        }
        SecurityDescriptor(descriptor).to_sddl()
    }

    /// The current process user's SID, as `S-1-5-21-...`.
    pub fn current_user_sid() -> Result<String, String> {
        let mut token: HANDLE = std::ptr::null_mut();
        // SAFETY: the pseudo-handle from `GetCurrentProcess` needs no closing; `token` is closed
        // below on every path.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(format!(
                "OpenProcessToken failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let result = (|| {
            let mut needed = 0u32;
            // SAFETY: a size query — null buffer, zero length — which fails and reports `needed`.
            unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed) };
            // `u64` backing so the buffer is aligned for `TOKEN_USER`, which holds a pointer.
            let mut buffer = vec![0u64; (needed as usize).div_ceil(8).max(1)];
            // SAFETY: `buffer` is at least `needed` bytes and aligned for `TOKEN_USER`.
            if unsafe {
                GetTokenInformation(
                    token,
                    TokenUser,
                    buffer.as_mut_ptr().cast(),
                    needed,
                    &mut needed,
                )
            } == 0
            {
                return Err(format!(
                    "GetTokenInformation failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            // SAFETY: the call succeeded, so the buffer begins with a `TOKEN_USER`.
            let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
            let mut text: windows_sys::core::PWSTR = std::ptr::null_mut();
            // SAFETY: `user.User.Sid` points into `buffer`, alive for this call; `text` is freed.
            if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
                return Err(format!(
                    "ConvertSidToStringSidW failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            // SAFETY: `text` is a NUL-terminated wide string allocated by the call above.
            let sid = unsafe { from_wide(text) };
            // SAFETY: allocated with `LocalAlloc` by `ConvertSidToStringSidW`.
            unsafe { LocalFree(text.cast()) };
            Ok(sid)
        })();
        // SAFETY: `token` was opened above.
        unsafe { CloseHandle(token) };
        result
    }

    /// A `LocalAlloc`ed security descriptor, freed on drop.
    struct SecurityDescriptor(PSECURITY_DESCRIPTOR);

    impl SecurityDescriptor {
        fn from_sddl(sddl: &str) -> Result<Self, String> {
            let wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
            let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            // SAFETY: `wide` is NUL-terminated; the size out-pointer is optional.
            if unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    wide.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(format!(
                    "the descriptor {sddl} could not be built: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(Self(descriptor))
        }

        fn to_sddl(&self) -> Result<String, String> {
            let mut text: windows_sys::core::PWSTR = std::ptr::null_mut();
            // SAFETY: `self.0` is a valid descriptor; the length out-pointer is optional.
            if unsafe {
                ConvertSecurityDescriptorToStringSecurityDescriptorW(
                    self.0,
                    SDDL_REVISION_1,
                    DACL_SECURITY_INFORMATION,
                    &mut text,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(format!(
                    "the descriptor could not be rendered: {}",
                    std::io::Error::last_os_error()
                ));
            }
            // SAFETY: a NUL-terminated wide string allocated by the call above, freed right after.
            let sddl = unsafe { from_wide(text) };
            unsafe { LocalFree(text.cast()) };
            Ok(sddl)
        }

        fn dacl(&self) -> Result<*const ACL, String> {
            let mut present = 0;
            let mut defaulted = 0;
            let mut dacl: *mut ACL = std::ptr::null_mut();
            // SAFETY: `self.0` is a valid descriptor and every out-pointer is to a local.
            if unsafe { GetSecurityDescriptorDacl(self.0, &mut present, &mut dacl, &mut defaulted) }
                == 0
                || present == 0
            {
                return Err("the built descriptor carries no DACL".to_string());
            }
            Ok(dacl)
        }
    }

    impl Drop for SecurityDescriptor {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: allocated by `LocalAlloc` in one of the conversion calls.
                unsafe { LocalFree(self.0) };
            }
        }
    }

    fn wide_path(path: &Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt as _;
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// # Safety
    ///
    /// `text` must be a valid NUL-terminated wide string.
    unsafe fn from_wide(text: *const u16) -> String {
        let mut len = 0;
        // SAFETY: the caller guarantees a terminator.
        while unsafe { *text.add(len) } != 0 {
            len += 1;
        }
        // SAFETY: `len` elements were just read.
        String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_protected_owner_only_dacl_parses() {
        let sddl = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)";
        assert!(is_protected(sddl));
        assert_eq!(trustees(sddl), vec!["S-1-5-21-1-2-3-1001", "SY"]);
    }

    #[test]
    fn an_inheriting_dacl_is_not_protected() {
        let sddl = "D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-1-2-3-1001)";
        assert!(!is_protected(sddl));
        assert_eq!(trustees(sddl).len(), 3);
        assert!(!is_protected("D:(A;;FA;;;SY)"));
        assert!(!is_protected(""));
    }

    #[test]
    fn ace_order_does_not_matter() {
        assert_eq!(
            aces("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;LA)"),
            aces("D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)")
        );
    }
}
