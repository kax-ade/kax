//! Process-owned idle-sleep inhibition. The assertion/handle disappears on process death; no
//! display-wake request, privileged setting change or persistent OS configuration is made.
//!
//! Native FFI stays here so the daemon composition crate can keep forbidding unsafe code.

#[cfg(target_os = "linux")]
pub use linux::SleepInhibitor;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[cfg(not(target_os = "linux"))]
pub use platform::SleepInhibitor;

#[cfg(any(target_os = "linux", all(test, unix)))]
#[path = "power_linux.rs"]
mod linux;

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{c_char, c_void};

    type CfString = *const c_void;
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            allocator: *const c_void,
            text: *const c_char,
            encoding: u32,
        ) -> CfString;
        fn CFRelease(value: *const c_void);
    }
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(
            kind: CfString,
            level: u32,
            name: CfString,
            assertion: *mut u32,
        ) -> i32;
        fn IOPMAssertionRelease(assertion: u32) -> i32;
    }

    /// A single macOS PreventUserIdleSystemSleep assertion, released on drop.
    pub struct SleepInhibitor(u32);

    impl SleepInhibitor {
        /// Request idle-system-sleep prevention without keeping the screen on.
        ///
        /// # Errors
        /// Returns the IOKit failure code, or an allocation failure.
        pub fn acquire() -> Result<Self, String> {
            // SAFETY: both inputs are static NUL-terminated UTF-8. The default allocator and
            // kCFStringEncodingUTF8 are documented CoreFoundation inputs; created strings are
            // released below, after the synchronous IOKit call has copied its properties.
            unsafe {
                let kind = CFStringCreateWithCString(
                    std::ptr::null(),
                    c"PreventUserIdleSystemSleep".as_ptr(),
                    0x0800_0100,
                );
                let reason = CFStringCreateWithCString(
                    std::ptr::null(),
                    c"Cadre is executing an agent turn".as_ptr(),
                    0x0800_0100,
                );
                if kind.is_null() || reason.is_null() {
                    if !kind.is_null() {
                        CFRelease(kind);
                    }
                    if !reason.is_null() {
                        CFRelease(reason);
                    }
                    return Err("could not allocate the sleep assertion description".into());
                }
                let mut assertion = 0;
                let result = IOPMAssertionCreateWithName(kind, 255, reason, &mut assertion);
                CFRelease(kind);
                CFRelease(reason);
                if result != 0 {
                    return Err(format!("IOPMAssertionCreateWithName failed: {result}"));
                }
                Ok(Self(assertion))
            }
        }
    }

    impl Drop for SleepInhibitor {
        fn drop(&mut self) {
            // SAFETY: this id was returned by a successful create and this unique guard releases
            // it exactly once. The OS also discards process assertions when their owner exits.
            unsafe {
                IOPMAssertionRelease(self.0);
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Power::{
        PowerClearRequest, PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest,
    };
    use windows_sys::Win32::System::Threading::{
        POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
    };

    /// A process power request, independent of the thread on which its owner runs.
    pub struct SleepInhibitor(HANDLE);

    impl SleepInhibitor {
        /// Request idle-system-sleep prevention without keeping the screen on.
        ///
        /// # Errors
        /// Returns the failed Windows power API and the OS error.
        pub fn acquire() -> Result<Self, String> {
            let mut reason: Vec<u16> = "Cadre is executing an agent turn\0"
                .encode_utf16()
                .collect();
            let context = REASON_CONTEXT {
                Version: 0,
                Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
                Reason: REASON_CONTEXT_0 {
                    SimpleReasonString: reason.as_mut_ptr(),
                },
            };
            // SAFETY: context references a live NUL-terminated UTF-16 buffer for the duration of
            // the synchronous call. The API copies the reason into its own request object.
            let handle = unsafe { PowerCreateRequest(&context) };
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                return Err(format!(
                    "PowerCreateRequest: {}",
                    std::io::Error::last_os_error()
                ));
            }
            // SAFETY: handle is owned and valid; no other request is made on it.
            if unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) } == 0 {
                let error = std::io::Error::last_os_error();
                // SAFETY: release the handle even when activating the request failed.
                unsafe {
                    CloseHandle(handle);
                }
                return Err(format!("PowerSetRequest: {error}"));
            }
            Ok(Self(handle))
        }
    }

    impl Drop for SleepInhibitor {
        fn drop(&mut self) {
            // SAFETY: exclusively owned request, set once, released once. Closing the last
            // handle also removes the request after an ungraceful process exit.
            unsafe {
                PowerClearRequest(self.0, PowerRequestSystemRequired);
                CloseHandle(self.0);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn windows_sets_a_real_system_power_request() {
            const PROBE: &str = "CADRE_TEST_WINDOWS_POWER_PROBE";
            if std::env::var_os(PROBE).is_none() {
                use std::os::windows::process::CommandExt as _;
                let mut command = cadre_process::command(std::env::current_exe().unwrap());
                command.creation_flags(0x0800_0000);
                let result = command
                    .args([
                        "--exact",
                        "power::platform::tests::windows_sets_a_real_system_power_request",
                        "--nocapture",
                    ])
                    .env(PROBE, "1")
                    .output()
                    .unwrap();
                assert!(
                    result.status.success(),
                    "{}{}",
                    String::from_utf8_lossy(&result.stdout),
                    String::from_utf8_lossy(&result.stderr)
                );
                return;
            }
            fn handles() -> u32 {
                use windows_sys::Win32::System::Threading::{
                    GetCurrentProcess, GetProcessHandleCount,
                };
                let mut count = 0;
                // SAFETY: the pseudo-handle denotes this process, and count is a valid output.
                assert_ne!(
                    unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut count) },
                    0
                );
                count
            }
            // No other tests run in the probe process, so their handles cannot affect the count.
            let baseline = handles();
            for _ in 0..3 {
                let guard = SleepInhibitor::acquire().expect("Windows system power request");
                assert_eq!(handles(), baseline + 1);
                // SAFETY: this test owns the live request. Clearing must succeed only after
                // acquire activated it; restore it before the guard's normal release path.
                unsafe {
                    assert_ne!(
                        PowerClearRequest(guard.0, PowerRequestSystemRequired),
                        0,
                        "{}",
                        std::io::Error::last_os_error()
                    );
                    assert_ne!(
                        PowerSetRequest(guard.0, PowerRequestSystemRequired),
                        0,
                        "{}",
                        std::io::Error::last_os_error()
                    );
                }
                drop(guard);
                assert_eq!(handles(), baseline, "the native request handle leaked");
            }
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
#[path = "power_tests.rs"]
mod tests;
