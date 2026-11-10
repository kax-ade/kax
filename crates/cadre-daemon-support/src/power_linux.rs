//! logind's Inhibit RPC returns a Unix FD: the kernel closes our copy on process death, even
//! SIGKILL. No helper needs to wake up to notice EOF. libsystemd is loaded only when requested,
//! so a machine without logind reports an unavailable request rather than failing to start.

use std::ffi::{c_char, c_int, c_void, OsStr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

use libloading::Library;

type Bus = *mut c_void;
type Message = *mut c_void;
type Open = unsafe extern "C" fn(*mut Bus) -> c_int;
type Timeout = unsafe extern "C" fn(Bus, u64) -> c_int;
type Ready = unsafe extern "C" fn(Bus) -> c_int;
type Process = unsafe extern "C" fn(Bus, *mut Message) -> c_int;
type UnrefBus = unsafe extern "C" fn(Bus) -> Bus;
type UnrefMessage = unsafe extern "C" fn(Message) -> Message;
type Call = unsafe extern "C" fn(
    Bus,
    *const c_char,
    *const c_char,
    *const c_char,
    *const c_char,
    *mut c_void,
    *mut Message,
    *const c_char,
    ...
) -> c_int;
type Read = unsafe extern "C" fn(Message, *const c_char, ...) -> c_int;

struct Api {
    open: Open,
    timeout: Timeout,
    ready: Ready,
    process: Process,
    wait: Timeout,
    unref_bus: UnrefBus,
    unref_message: UnrefMessage,
    call: Call,
    read: Read,
    // Retained until every function pointer and Bus/Message reference has gone away.
    _library: Library,
}

impl Api {
    fn load(path: &OsStr) -> Result<Self, String> {
        // SAFETY: libsystemd is a native OS library with the sd-bus ABI declared above. Resolve
        // only the named stable entry points; no pointer survives the Library that supplies it.
        unsafe {
            let library =
                Library::new(path).map_err(|_| "libsystemd.so.0 is unavailable".to_string())?;
            macro_rules! symbol {
                ($name:literal, $ty:ty) => {
                    *library
                        .get::<$ty>(concat!($name, "\0").as_bytes())
                        .map_err(|_| concat!("libsystemd is missing ", $name).to_string())?
                };
            }
            Ok(Self {
                open: symbol!("sd_bus_open_system", Open),
                timeout: symbol!("sd_bus_set_method_call_timeout", Timeout),
                ready: symbol!("sd_bus_is_ready", Ready),
                process: symbol!("sd_bus_process", Process),
                wait: symbol!("sd_bus_wait", Timeout),
                unref_bus: symbol!("sd_bus_unref", UnrefBus),
                unref_message: symbol!("sd_bus_message_unref", UnrefMessage),
                call: symbol!("sd_bus_call_method", Call),
                read: symbol!("sd_bus_message_read", Read),
                _library: library,
            })
        }
    }
}

struct Connection<'a> {
    bus: Bus,
    api: &'a Api,
}
impl Drop for Connection<'_> {
    fn drop(&mut self) {
        // SAFETY: successful sd_bus_open_system transferred exactly one reference to this guard.
        unsafe {
            (self.api.unref_bus)(self.bus);
        }
    }
}
struct Reply<'a> {
    message: Message,
    api: &'a Api,
}
impl Drop for Reply<'_> {
    fn drop(&mut self) {
        // SAFETY: call_method returned this reference. Unref also closes the message's original
        // inhibitor descriptor, leaving only the explicit CLOEXEC duplicate in SleepInhibitor.
        unsafe {
            (self.api.unref_message)(self.message);
        }
    }
}

/// A logind idle/system-sleep inhibition FD, released by closing it.
pub struct SleepInhibitor {
    _fd: OwnedFd,
}

impl SleepInhibitor {
    /// Check the inhibitor pipe without reading or writing it. When logind goes away its end
    /// closes, so the monitor can release this stale descriptor and retry the request.
    ///
    /// # Errors
    /// The server end closed, the descriptor is invalid, or polling failed.
    pub fn check(&self) -> Result<(), String> {
        let mut descriptor = libc::pollfd {
            fd: self._fd.as_raw_fd(),
            // POLLOUT also exposes a closed reader on BSD/macOS, where the ABI fixture runs.
            // Readiness itself is ignored; no byte is ever written to the inhibitor.
            events: libc::POLLOUT,
            revents: 0,
        };
        // SAFETY: one live initialized pollfd, count one, zero timeout. No data is consumed and
        // the descriptor stays owned by self for the entire synchronous call.
        let result = unsafe { libc::poll(&mut descriptor, 1, 0) };
        if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(format!("poll logind inhibition: {error}"));
            }
        }
        if descriptor.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
            return Err("logind's inhibition pipe closed".into());
        }
        Ok(())
    }

    /// Request automatic idle/system-sleep prevention without waking the screen.
    ///
    /// # Errors
    /// libsystemd, the system bus, logind or noninteractive inhibition permission is unavailable.
    #[cfg(target_os = "linux")]
    pub fn acquire() -> Result<Self, String> {
        Self::acquire_from(OsStr::new("libsystemd.so.0"))
    }

    fn acquire_from(path: &OsStr) -> Result<Self, String> {
        let api = Api::load(path)?;
        let mut bus = std::ptr::null_mut();
        // SAFETY: out parameter is valid and initialized. A successful call returns one owned
        // connection reference; all later returns run Connection's destructor before api unloads.
        check(unsafe { (api.open)(&mut bus) }, "open system bus")?;
        if bus.is_null() {
            return Err("system bus returned no connection".into());
        }
        let connection = Connection { bus, api: &api };
        // SAFETY: owned live connection. Bound the synchronous method call to one second; this
        // runs on the daemon's dedicated monitor thread, never an adapter or Tokio worker.
        check(
            unsafe { (api.timeout)(connection.bus, 1_000_000) },
            "set logind timeout",
        )?;
        // sd_bus_call_method first ensures authentication/Hello completed, before starting its
        // method timeout. Drive that nonblocking state machine under our own deadline so an
        // unresponsive bus cannot hold up monitor shutdown for the default authentication timeout.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        loop {
            // SAFETY: all three calls use the live owned bus. process is nonblocking; wait is
            // explicitly bounded by the remaining deadline and has no borrowed message output.
            let ready = unsafe { (api.ready)(connection.bus) };
            check(ready, "check system bus readiness")?;
            if ready > 0 {
                break;
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return Err("system bus connection timed out".into());
            }
            let processed = unsafe { (api.process)(connection.bus, std::ptr::null_mut()) };
            check(processed, "authenticate system bus")?;
            if processed == 0 {
                check(
                    unsafe { (api.wait)(connection.bus, remaining.as_micros() as u64) },
                    "wait for system bus",
                )?;
            }
        }
        let mut message = std::ptr::null_mut();
        // SAFETY: live bus and out parameter, static C strings, and precisely four string
        // arguments for sd-bus's "ssss" varargs signature. No interactive authorization flag is set.
        check(
            unsafe {
                (api.call)(
                    connection.bus,
                    c"org.freedesktop.login1".as_ptr(),
                    c"/org/freedesktop/login1".as_ptr(),
                    c"org.freedesktop.login1.Manager".as_ptr(),
                    c"Inhibit".as_ptr(),
                    std::ptr::null_mut(),
                    &mut message,
                    c"ssss".as_ptr(),
                    c"idle:sleep".as_ptr(),
                    c"Cadre".as_ptr(),
                    c"Cadre is executing an agent turn".as_ptr(),
                    c"block".as_ptr(),
                )
            },
            "logind Inhibit",
        )?;
        if message.is_null() {
            return Err("logind returned no inhibition reply".into());
        }
        let reply = Reply { message, api: &api };
        let mut descriptor: c_int = -1;
        // SAFETY: "h" writes one int to the supplied live out pointer. The borrowed FD belongs
        // to this message until explicitly duplicated; it must never be closed by us directly.
        let read = unsafe { (api.read)(reply.message, c"h".as_ptr(), &mut descriptor) };
        check(read, "read logind inhibition descriptor")?;
        if read == 0 || descriptor < 0 {
            return Err("logind returned no inhibition descriptor".into());
        }
        // SAFETY: fcntl validates the borrowed FD. Duplication transfers a new owned FD; CLOEXEC
        // prevents a future agent/plugin spawn from inheriting a hold it cannot release.
        let owned = unsafe { libc::fcntl(descriptor, libc::F_DUPFD_CLOEXEC, 0) };
        if owned < 0 {
            return Err(format!(
                "duplicate logind descriptor: {}",
                std::io::Error::last_os_error()
            ));
        }
        // SAFETY: successful F_DUPFD_CLOEXEC produced a fresh descriptor owned by this guard.
        Ok(Self {
            _fd: unsafe { OwnedFd::from_raw_fd(owned) },
        })
    }
}

fn check(result: c_int, operation: &str) -> Result<(), String> {
    if result < 0 {
        Err(format!(
            "{operation}: {}",
            std::io::Error::from_raw_os_error(-result)
        ))
    } else {
        Ok(())
    }
}

#[cfg(test)]
#[path = "power_linux_tests.rs"]
mod tests;
