//! Public libproc physical-footprint measurement for this desktop host only.
#[repr(C)]
#[derive(Default)]
struct Usage {
    uuid: [u8; 16],
    user_time: u64,
    system_time: u64,
    package_idle_wakeups: u64,
    interrupt_wakeups: u64,
    pageins: u64,
    wired_size: u64,
    resident_size: u64,
    physical_footprint: u64,
    start_time: u64,
    exit_time: u64,
}
extern "C" {
    fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut std::ffi::c_void) -> i32;
}
pub fn host_bytes() -> Result<u64, &'static str> {
    let mut usage = Usage::default();
    // SAFETY: rusage_info_v0's public SDK layout, flavor RUSAGE_INFO_V0, and a live writable
    // buffer of that exact size. The only target is our own process, never a guessed renderer PID.
    let result = unsafe {
        proc_pid_rusage(
            std::process::id() as i32,
            0,
            (&mut usage as *mut Usage).cast(),
        )
    };
    if result != 0 || usage.physical_footprint == 0 {
        return Err("Desktop memory pressure could not be measured");
    }
    Ok(usage.physical_footprint)
}
#[cfg(test)]
mod tests {
    #[test]
    fn reports_actual_native_footprint_growth() {
        let before = super::host_bytes().unwrap();
        let bytes = vec![0xa5u8; 32 * 1024 * 1024];
        std::hint::black_box(&bytes);
        let after = super::host_bytes().unwrap();
        assert!(
            after >= before + 16 * 1024 * 1024,
            "must measure committed physical memory, not a fake page counter: {before} -> {after}"
        );
    }
}
