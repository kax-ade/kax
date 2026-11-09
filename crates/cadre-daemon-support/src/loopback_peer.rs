//! Which process holds the client end of a loopback connection to the Godot Play listener (#995).
//!
//! `cadred`'s Godot Play run (`godot_play::runtime`) opens a `127.0.0.1:0` listener and hands it
//! to Godot as `--remote-debug`. Godot's debugger protocol has no field that could carry a token,
//! so without this check the first loopback client to connect during the start-up window *is* the
//! game as far as the daemon is concerned: it would receive the user's forwarded input and could
//! feed the desktop a forged native surface. Any local account can reach `127.0.0.1`, so
//! "loopback" is not "this user".
//!
//! The check asks the operating system's own socket tables one question: is the client socket of
//! this connection (local = the accepted peer address, remote = the listener) held open by the
//! Godot child **or one of its descendants**?
//!
//! - **Why descendants.** `godot_play::projects::engine` resolves a canonical Godot *editor*
//!   binary and the run starts it with `--path <project>` and no `--editor`, so Godot runs the game
//!   in that very process: in the ordinary case the child's own pid is the one that connects. But
//!   the configured path may legitimately be a launcher that forks rather than execs — Flathub's
//!   exported `org.godotengine.Godot` is a script running `flatpak run`, which forks `bwrap`, which
//!   forks Godot. Each of those is a process this run started, inside the process group the run
//!   already kills as its own, so accepting the subtree grants nothing spawning it did not, and
//!   refusing it would break Play for that install.
//! - **Fail closed.** A connection the lookup cannot attribute — a foreign owner, a socket that is
//!   already gone, or an operating-system call that failed — is dropped and the listener keeps
//!   waiting. On the three platforms implemented here the lookup reads tables an unprivileged
//!   process can always read about its own children, so a failure means a broken host, not a
//!   normal one; accepting on error would make the error path the bypass. A false refusal is
//!   bounded and visible: the run log names the refused peer and the reason, and the run ends in
//!   its usual start-up timeout rather than driving a stranger's socket.
//! - **Other targets fail open.** Where no lookup is implemented the check accepts, as the
//!   listener did before it existed. CADRE ships for macOS, Linux and Windows; refusing every
//!   connection elsewhere would make Godot Play unusable without making it safer.
//!
//! Each platform answers with the API it offers:
//!
//! - **macOS** — `proc_listpids(PROC_PPID_ONLY)` for the subtree, then `PROC_PIDLISTFDS` and
//!   `PROC_PIDFDSOCKETINFO` per pid to read each socket's endpoints (`libproc`).
//! - **Linux** — `/proc/net/tcp{,6}` maps the endpoint pair to a socket inode, `/proc/*/stat`
//!   gives the subtree, and `/proc/<pid>/fd/*` → `socket:[inode]` says who holds it.
//! - **Windows** — `GetExtendedTcpTable(TCP_TABLE_OWNER_PID_CONNECTIONS)` names the owning pid
//!   directly; a Toolhelp process snapshot plus creation times (a stale parent pid can be reused
//!   there) say whether it descends from Godot.
//!
//! Godot Play itself runs on macOS only today (`cadred`'s `godot_play` router refuses other
//! hosts), so the Linux and Windows lookups are not reached in production yet; they are here so
//! that enabling those hosts does not reopen the hole. The Linux one is tested on every host
//! against fixture `/proc` data and live on Linux CI; the Windows one is compile-checked only.
//!
//! No crate in the lockfile answers this, so it is written against `libc` and `windows-sys`,
//! which are. **Here rather than in `cadred`** because `cadred` is `#![forbid(unsafe_code)]` and
//! this crate already holds the workspace's process FFI (`liveness::process`, `owner_only`).

use std::collections::{HashMap, HashSet};
use std::io;
use std::net::SocketAddr;

/// Whether the client end of the loopback connection `peer` → `listener` is held by `root` or a
/// descendant of `root`. `Err` means the operating system could not be asked; callers refuse the
/// connection in that case too (see the module documentation).
pub fn held_by_tree(root: u32, peer: SocketAddr, listener: SocketAddr) -> io::Result<bool> {
    #[cfg(target_os = "linux")]
    return procfs::held_by_tree(std::path::Path::new("/proc"), root, peer, listener);
    #[cfg(target_os = "macos")]
    return darwin::held_by_tree(root, peer, listener);
    #[cfg(windows)]
    return windows::held_by_tree(root, peer, listener);
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (root, peer, listener);
        Ok(true)
    }
}

/// Two socket addresses name the same endpoint, treating `::ffff:a.b.c.d` as `a.b.c.d` — a
/// dual-stack client socket reports an IPv4 connection in its mapped IPv6 form.
fn same_endpoint(a: SocketAddr, b: SocketAddr) -> bool {
    a.port() == b.port() && a.ip().to_canonical() == b.ip().to_canonical()
}

/// `root` and every process descended from it, given `(pid, parent)` pairs. Linux only: there an
/// orphan is re-parented, so every recorded parent is the live process that holds that pid.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn subtree(root: u32, pairs: impl IntoIterator<Item = (u32, u32)>) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, parent) in pairs {
        if pid != parent {
            children.entry(parent).or_default().push(pid);
        }
    }
    let mut seen = HashSet::from([root]);
    let mut order = vec![root];
    let mut next = 0;
    while let Some(&pid) = order.get(next) {
        next += 1;
        for &child in children.get(&pid).into_iter().flatten() {
            if seen.insert(child) {
                order.push(child);
            }
        }
    }
    order
}

/// The Linux lookup, rooted at a `/proc` path so the tests can drive it with fixture data on any
/// host. Compiled everywhere for that reason; only Linux calls it in anger.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) mod procfs {
    use std::fs;
    use std::io;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    use std::path::Path;

    use super::{same_endpoint, subtree};

    pub(crate) fn held_by_tree(
        proc: &Path,
        root: u32,
        peer: SocketAddr,
        listener: SocketAddr,
    ) -> io::Result<bool> {
        let mut inodes = Vec::new();
        for table in ["net/tcp", "net/tcp6"] {
            match fs::read_to_string(proc.join(table)) {
                Ok(text) => inodes.extend(socket_inodes(&text, peer, listener)),
                // A kernel built or booted without IPv6 has no `tcp6`; `tcp` is never optional.
                Err(error) if table == "net/tcp6" && error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if inodes.is_empty() {
            return Ok(false);
        }
        let mut pairs = Vec::new();
        for entry in fs::read_dir(proc)? {
            let entry = entry?;
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            // A process can exit between `read_dir` and here; it is simply not in the tree.
            if let Some(parent) = fs::read_to_string(entry.path().join("stat"))
                .ok()
                .and_then(|stat| parent_of(&stat))
            {
                pairs.push((pid, parent));
            }
        }
        for pid in subtree(root, pairs) {
            // Unreadable (exited, or another user's setuid descendant): nothing visible.
            let Ok(fds) = fs::read_dir(proc.join(pid.to_string()).join("fd")) else {
                continue;
            };
            for fd in fds.flatten() {
                if let Some(inode) = fs::read_link(fd.path())
                    .ok()
                    .and_then(|link| socket_inode(link.to_str()?))
                {
                    if inodes.contains(&inode) {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }

    /// Inodes of the sockets in one `/proc/net/tcp{,6}` table whose local end is `local` and whose
    /// remote end is `remote`. Inode 0 (a socket no process holds any more) never matches.
    pub(crate) fn socket_inodes(table: &str, local: SocketAddr, remote: SocketAddr) -> Vec<u64> {
        table
            .lines()
            .skip(1)
            .filter_map(|line| {
                let fields: Vec<&str> = line.split_whitespace().collect();
                let (l, r, inode) = (fields.get(1)?, fields.get(2)?, fields.get(9)?);
                let inode = inode.parse::<u64>().ok().filter(|i| *i != 0)?;
                (same_endpoint(endpoint(l)?, local) && same_endpoint(endpoint(r)?, remote))
                    .then_some(inode)
            })
            .collect()
    }

    /// `0100007F:1F90` (IPv4) or 32 hex digits + port (IPv6). The kernel prints each 32-bit word of
    /// the address as a host-order integer, so the bytes come back with `to_ne_bytes`.
    fn endpoint(text: &str) -> Option<SocketAddr> {
        let (address, port) = text.split_once(':')?;
        let port = u16::from_str_radix(port, 16).ok()?;
        let word = |i: usize| -> Option<[u8; 4]> {
            Some(
                u32::from_str_radix(address.get(i * 8..i * 8 + 8)?, 16)
                    .ok()?
                    .to_ne_bytes(),
            )
        };
        let ip = match address.len() {
            8 => IpAddr::V4(Ipv4Addr::from(word(0)?)),
            32 => {
                let mut bytes = [0u8; 16];
                for i in 0..4 {
                    bytes[i * 4..i * 4 + 4].copy_from_slice(&word(i)?);
                }
                IpAddr::V6(Ipv6Addr::from(bytes))
            }
            _ => return None,
        };
        Some(SocketAddr::new(ip, port))
    }

    /// The parent pid from `/proc/<pid>/stat`. The command name is parenthesised and may itself
    /// contain spaces and `)`, so the fields are counted from the *last* `)`.
    pub(crate) fn parent_of(stat: &str) -> Option<u32> {
        let rest = &stat[stat.rfind(')')? + 1..];
        rest.split_whitespace().nth(1)?.parse().ok()
    }

    /// `socket:[12345]` → `12345`.
    pub(crate) fn socket_inode(link: &str) -> Option<u64> {
        link.strip_prefix("socket:[")?
            .strip_suffix(']')?
            .parse()
            .ok()
    }
}

#[cfg(target_os = "macos")]
mod darwin {
    use std::io;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

    use super::same_endpoint;

    // `<sys/proc_info.h>` constants the `libc` crate does not export.
    const PROC_PPID_ONLY: u32 = 6;
    const PROC_PIDFDSOCKETINFO: libc::c_int = 3;
    const SOCKINFO_TCP: i32 = 2;
    const INI_IPV4: u8 = 0x1;
    const INI_IPV6: u8 = 0x2;
    // `struct socket_fdinfo` is ~800 bytes of nested unions the `libc` crate does not define; only
    // five fields are read, at these offsets. They were printed with `offsetof` against the macOS
    // SDK headers, are the same on x86_64 and arm64 (LP64, natural alignment), and the test
    // `reads_its_own_socket` fails if any of them is wrong.
    const SOCKET_FDINFO_SIZE: usize = 792;
    const SOI_FAMILY: usize = 184;
    const SOI_KIND: usize = 256;
    // `soi_proto.pri_in` — and `pri_tcp.tcpsi_ini`, which is its first member, at the same offset.
    const INSI_FPORT: usize = 264;
    const INSI_LPORT: usize = 268;
    const INSI_VFLAG: usize = 288;
    const INSI_FADDR: usize = 296;
    const INSI_LADDR: usize = 312;

    pub(super) fn held_by_tree(
        root: u32,
        peer: SocketAddr,
        listener: SocketAddr,
    ) -> io::Result<bool> {
        let mut pending = vec![root];
        let mut seen = std::collections::HashSet::from([root]);
        while let Some(pid) = pending.pop() {
            if holds(pid, peer, listener) {
                return Ok(true);
            }
            pending.extend(
                children(pid)?
                    .into_iter()
                    .filter(|child| seen.insert(*child)),
            );
        }
        Ok(false)
    }

    fn children(pid: u32) -> io::Result<Vec<u32>> {
        let mut pids = vec![0 as libc::pid_t; 256];
        loop {
            let bytes = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
            // SAFETY: the buffer is `bytes` long and the call writes at most that many.
            let filled = unsafe {
                libc::proc_listpids(PROC_PPID_ONLY, pid, pids.as_mut_ptr().cast(), bytes)
            };
            if filled < 0 {
                return Err(io::Error::last_os_error());
            }
            // A full buffer may have been truncated: ask again with room to spare.
            if filled == bytes && pids.len() < 1 << 16 {
                pids.resize(pids.len() * 4, 0);
                continue;
            }
            pids.truncate(filled as usize / std::mem::size_of::<libc::pid_t>());
            break;
        }
        Ok(pids
            .into_iter()
            .filter_map(|p| u32::try_from(p).ok().filter(|p| *p > 0))
            .collect())
    }

    /// Whether `pid` has a TCP socket open with these endpoints. A pid this process may not inspect
    /// (exited, or another user's) holds nothing as far as the check is concerned.
    fn holds(pid: u32, peer: SocketAddr, listener: SocketAddr) -> bool {
        let Ok(pid) = libc::c_int::try_from(pid) else {
            return false;
        };
        // SAFETY: a null buffer asks for the size the descriptor list currently needs.
        let needed =
            unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
        if needed <= 0 {
            return false;
        }
        // Headroom for descriptors opened between the two calls.
        let mut fds = vec![
            libc::proc_fdinfo {
                proc_fd: 0,
                proc_fdtype: 0
            };
            needed as usize / std::mem::size_of::<libc::proc_fdinfo>() + 32
        ];
        let bytes = std::mem::size_of_val(fds.as_slice()) as libc::c_int;
        // SAFETY: the buffer is `bytes` long and the call writes at most that many.
        let filled = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDLISTFDS,
                0,
                fds.as_mut_ptr().cast(),
                bytes,
            )
        };
        if filled <= 0 {
            return false;
        }
        fds.truncate(filled as usize / std::mem::size_of::<libc::proc_fdinfo>());
        fds.iter()
            .filter(|fd| fd.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32)
            .filter_map(|fd| endpoints(pid, fd.proc_fd))
            .any(|(local, remote)| same_endpoint(local, peer) && same_endpoint(remote, listener))
    }

    /// The `(local, foreign)` endpoints of an inet socket descriptor, or `None` for anything else.
    pub(super) fn endpoints(pid: libc::c_int, fd: libc::c_int) -> Option<(SocketAddr, SocketAddr)> {
        // `u64` storage keeps the buffer aligned for the struct the kernel copies into it.
        let mut buffer = [0u64; SOCKET_FDINFO_SIZE / 8];
        // SAFETY: the buffer is exactly `sizeof(struct socket_fdinfo)` bytes.
        let filled = unsafe {
            libc::proc_pidfdinfo(
                pid,
                fd,
                PROC_PIDFDSOCKETINFO,
                buffer.as_mut_ptr().cast(),
                SOCKET_FDINFO_SIZE as libc::c_int,
            )
        };
        if filled as usize != SOCKET_FDINFO_SIZE {
            return None;
        }
        // SAFETY: plain bytes of a fully initialised array of the same size.
        let bytes: &[u8; SOCKET_FDINFO_SIZE] = unsafe { &*buffer.as_ptr().cast() };
        let int = |at: usize| i32::from_ne_bytes(bytes[at..at + 4].try_into().unwrap());
        let family = int(SOI_FAMILY);
        let kind = int(SOI_KIND);
        // TCP only: a UDP socket (`SOCKINFO_IN`) with the same address/port pair lives in a
        // separate port space and says nothing about who holds a TCP connection.
        if !(family == libc::AF_INET || family == libc::AF_INET6) || kind != SOCKINFO_TCP {
            return None;
        }
        let flags = bytes[INSI_VFLAG];
        let address = |at: usize| -> Option<IpAddr> {
            if flags & INI_IPV4 != 0 {
                // `struct in4in6_addr`: three words of padding, then the IPv4 address.
                let v4: [u8; 4] = bytes[at + 12..at + 16].try_into().unwrap();
                Some(IpAddr::V4(Ipv4Addr::from(v4)))
            } else if flags & INI_IPV6 != 0 {
                let v6: [u8; 16] = bytes[at..at + 16].try_into().unwrap();
                Some(IpAddr::V6(Ipv6Addr::from(v6)))
            } else {
                None
            }
        };
        // The ports are stored as network-order `u_short`s widened into an `int`.
        let port = |at: usize| u16::from_be(int(at) as u16);
        Some((
            SocketAddr::new(address(INSI_LADDR)?, port(INSI_LPORT)),
            SocketAddr::new(address(INSI_FADDR)?, port(INSI_FPORT)),
        ))
    }
}

/// Not compiled or run in CI or by the author: no Windows runner exercises `cadred`'s Godot Play
/// path. It is kept to the two documented, unprivileged calls and parses only what they return.
#[cfg(windows)]
mod windows {
    use std::io;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

    use std::collections::HashMap;

    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, FILETIME, INVALID_HANDLE_VALUE, NO_ERROR,
    };
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_CONNECTIONS,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use super::same_endpoint;

    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;

    pub(super) fn held_by_tree(
        root: u32,
        peer: SocketAddr,
        listener: SocketAddr,
    ) -> io::Result<bool> {
        let mut owners = Vec::new();
        for row in rows::<MIB_TCPROW_OWNER_PID>(
            AF_INET,
            std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table),
        )? {
            let local = v4(row.dwLocalAddr, row.dwLocalPort);
            let remote = v4(row.dwRemoteAddr, row.dwRemotePort);
            if same_endpoint(local, peer) && same_endpoint(remote, listener) {
                owners.push(row.dwOwningPid);
            }
        }
        for row in rows::<MIB_TCP6ROW_OWNER_PID>(
            AF_INET6,
            std::mem::offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
        )? {
            let local = v6(row.ucLocalAddr, row.dwLocalPort);
            let remote = v6(row.ucRemoteAddr, row.dwRemotePort);
            if same_endpoint(local, peer) && same_endpoint(remote, listener) {
                owners.push(row.dwOwningPid);
            }
        }
        if owners.is_empty() {
            return Ok(false);
        }
        let parents: HashMap<u32, u32> = processes()?.into_iter().collect();
        Ok(owners
            .into_iter()
            .any(|owner| descends_from(owner, root, &parents)))
    }

    /// Whether `pid` is `root` or descends from it, walking *up* the recorded parent pids.
    ///
    /// Windows does not re-parent orphans, so a recorded parent pid can outlive its process and be
    /// reused by an unrelated one — a stranger whose original parent died could otherwise appear
    /// to descend from Godot. Each step therefore requires the parent to have been created no
    /// later than the child; a process that cannot be queried ends the walk with "no". The
    /// creation time validated for a parent is carried up as that process's own for the next
    /// step, rather than queried again, so a parent that exits and has its pid reused mid-walk
    /// cannot swap in a different identity. `root` itself cannot be reused while the run holds its
    /// handle.
    fn descends_from(mut pid: u32, root: u32, parents: &HashMap<u32, u32>) -> bool {
        let Some(mut born) = created(pid) else {
            return pid == root;
        };
        for _ in 0..=parents.len() {
            if pid == root {
                return true;
            }
            let Some(&parent) = parents.get(&pid) else {
                return false;
            };
            match created(parent) {
                Some(parent_born) if parent != pid && parent_born <= born => {
                    pid = parent;
                    born = parent_born;
                }
                _ => return false,
            }
        }
        false
    }

    /// A process's creation time as a `FILETIME` count, or `None` if it cannot be queried.
    fn created(pid: u32) -> Option<u64> {
        // SAFETY: plain handle acquisition; closed below.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let mut times = [FILETIME::default(); 4];
        let [creation, exit, kernel, user] = &mut times;
        // SAFETY: `handle` is live and each out-pointer is a distinct, writable `FILETIME`.
        let ok = unsafe { GetProcessTimes(handle, creation, exit, kernel, user) } != 0;
        // SAFETY: closing the handle this function opened.
        unsafe { CloseHandle(handle) };
        ok.then(|| (u64::from(times[0].dwHighDateTime) << 32) | u64::from(times[0].dwLowDateTime))
    }

    /// The port is the low 16 bits of the `DWORD`, in network byte order.
    fn port(value: u32) -> u16 {
        u16::from_be(value as u16)
    }
    fn v4(address: u32, value: u32) -> SocketAddr {
        SocketAddr::new(
            IpAddr::V4(Ipv4Addr::from(address.to_ne_bytes())),
            port(value),
        )
    }
    fn v6(address: [u8; 16], value: u32) -> SocketAddr {
        SocketAddr::new(IpAddr::V6(Ipv6Addr::from(address)), port(value))
    }

    /// Every row of one `GetExtendedTcpTable` connection table. `first` is the offset of the row
    /// array inside the table struct; the row count is the leading `DWORD`.
    fn rows<Row: Copy>(family: u32, first: usize) -> io::Result<Vec<Row>> {
        let mut size = 0u32;
        // The table can grow between the sizing call and the real one; a few retries are plenty.
        for _ in 0..8 {
            // `u64` storage keeps the buffer aligned for the rows.
            let mut buffer = vec![0u64; (size as usize).div_ceil(8).max(1)];
            size = (buffer.len() * 8) as u32;
            // SAFETY: `size` is the buffer's length in bytes; the call writes at most that many.
            let status = unsafe {
                GetExtendedTcpTable(
                    buffer.as_mut_ptr().cast(),
                    &mut size,
                    0,
                    family,
                    TCP_TABLE_OWNER_PID_CONNECTIONS,
                    0,
                )
            };
            if status == ERROR_INSUFFICIENT_BUFFER {
                continue;
            }
            if status != NO_ERROR {
                return Err(io::Error::from_raw_os_error(status as i32));
            }
            let bytes = buffer.len() * 8;
            let base = buffer.as_ptr().cast::<u8>();
            // SAFETY: the table starts with its `DWORD` row count.
            let count = unsafe { base.cast::<u32>().read_unaligned() } as usize;
            let stride = std::mem::size_of::<Row>();
            if first + count.saturating_mul(stride) > bytes {
                return Err(io::Error::other("TCP table is shorter than its row count"));
            }
            return Ok((0..count)
                // SAFETY: bounds checked above; `Row` is a plain `repr(C)` struct of integers.
                .map(|i| unsafe { base.add(first + i * stride).cast::<Row>().read_unaligned() })
                .collect());
        }
        Err(io::Error::other("TCP table kept growing"))
    }

    /// `(pid, parent)` for every process. A recorded parent may be stale; see `descends_from`.
    fn processes() -> io::Result<Vec<(u32, u32)>> {
        // SAFETY: plain snapshot creation; the handle is closed below.
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut pairs = Vec::new();
        // SAFETY: `entry.dwSize` is set as the API requires; `snapshot` is a live handle.
        let mut more = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
        while more {
            pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
            // SAFETY: as above.
            more = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
        }
        // SAFETY: closing the handle this function opened.
        unsafe { CloseHandle(snapshot) };
        Ok(pairs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn addr(text: &str) -> SocketAddr {
        text.parse().unwrap()
    }

    #[test]
    fn mapped_ipv6_is_the_same_endpoint_as_ipv4() {
        let mapped = SocketAddr::new(Ipv4Addr::LOCALHOST.to_ipv6_mapped().into(), 7000);
        assert!(same_endpoint(mapped, addr("127.0.0.1:7000")));
        assert!(!same_endpoint(mapped, addr("127.0.0.1:7001")));
        assert!(!same_endpoint(
            SocketAddr::new(Ipv6Addr::LOCALHOST.into(), 7000),
            addr("127.0.0.1:7000")
        ));
    }

    #[test]
    fn subtree_follows_children_and_stops_at_the_root() {
        // 1 → 10 → 11 → 12; 10 → 13; 20 is unrelated; a self-parented entry cannot loop.
        let pairs = [(10, 1), (11, 10), (12, 11), (13, 10), (20, 1), (10, 10)];
        let mut tree = subtree(10, pairs);
        tree.sort();
        assert_eq!(tree, [10, 11, 12, 13]);
        assert_eq!(subtree(99, pairs), [99]);
    }

    // Byte order of the address words in `/proc/net/tcp` is the host's; these fixtures were
    // written from a little-endian (x86_64/aarch64) kernel.
    #[cfg(all(unix, target_endian = "little"))]
    mod procfs_fixtures {
        use super::super::procfs::{held_by_tree, parent_of, socket_inode, socket_inodes};
        use super::addr;
        use std::path::Path;

        // A listener on 127.0.0.1:40000 (0x9C40) with two clients: 127.0.0.1:50001 (0xC351,
        // inode 111) and 127.0.0.1:50002 (0xC352, inode 222), plus the accepted server ends.
        const TCP: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:9C40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 100 1 0000000000000000 100 0 0 10 0
   1: 0100007F:C351 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 111 1 0000000000000000 20 4 30 10 -1
   2: 0100007F:9C40 0100007F:C351 01 00000000:00000000 00:00000000 00000000  1000        0 112 1 0000000000000000 20 4 30 10 -1
   3: 0100007F:C352 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1001        0 222 1 0000000000000000 20 4 30 10 -1
   4: 0100007F:C353 0100007F:9C40 06 00000000:00000000 03:00000F9A 00000000     0        0 0 3 0000000000000000
";
        // A dual-stack client: ::ffff:127.0.0.1:50004 (0xC354) → ::ffff:127.0.0.1:40000, inode 444.
        const TCP6: &str = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0000000000000000FFFF00000100007F:C354 0000000000000000FFFF00000100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 444 1 0000000000000000 20 4 30 10 -1
";

        fn write(root: &Path, path: &str, text: &str) {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        /// pid 500 is Godot; 501 is its child (a launcher's real game); 600 is a foreign process.
        /// 501 holds inode 111 and 444; 600 holds inode 222.
        fn fixture() -> tempfile::TempDir {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            write(root, "net/tcp", TCP);
            write(root, "net/tcp6", TCP6);
            write(
                root,
                "500/stat",
                "500 (godot) S 400 500 500 0 -1 4194560 0 0",
            );
            write(
                root,
                "501/stat",
                "501 (godot (x) y) S 500 500 500 0 -1 4194560 0 0",
            );
            write(root, "600/stat", "600 (nc) S 1 600 600 0 -1 4194560 0 0");
            write(root, "self/stat", "garbage");
            std::fs::create_dir_all(root.join("500/fd")).unwrap();
            for (pid, fd, target) in [
                (501, 3, "socket:[111]"),
                (501, 4, "socket:[444]"),
                (501, 5, "/dev/null"),
                (600, 3, "socket:[222]"),
            ] {
                let dir = root.join(format!("{pid}/fd"));
                std::fs::create_dir_all(&dir).unwrap();
                std::os::unix::fs::symlink(target, dir.join(fd.to_string())).unwrap();
            }
            dir
        }

        #[test]
        fn the_table_maps_an_endpoint_pair_to_its_client_socket() {
            let listener = addr("127.0.0.1:40000");
            assert_eq!(socket_inodes(TCP, addr("127.0.0.1:50001"), listener), [111]);
            assert_eq!(socket_inodes(TCP, addr("127.0.0.1:50002"), listener), [222]);
            // A TIME_WAIT row has inode 0, which no process holds.
            assert!(socket_inodes(TCP, addr("127.0.0.1:50003"), listener).is_empty());
            assert_eq!(
                socket_inodes(TCP6, addr("127.0.0.1:50004"), listener),
                [444]
            );
        }

        #[test]
        fn a_descendant_of_godot_is_accepted_and_a_foreign_process_is_not() {
            let dir = fixture();
            let proc = dir.path();
            let listener = addr("127.0.0.1:40000");
            assert!(held_by_tree(proc, 500, addr("127.0.0.1:50001"), listener).unwrap());
            assert!(held_by_tree(proc, 500, addr("127.0.0.1:50004"), listener).unwrap());
            assert!(!held_by_tree(proc, 500, addr("127.0.0.1:50002"), listener).unwrap());
            // Rooted at the child alone, its parent's other sockets are not in scope either way.
            assert!(held_by_tree(proc, 501, addr("127.0.0.1:50001"), listener).unwrap());
            assert!(!held_by_tree(proc, 600, addr("127.0.0.1:50001"), listener).unwrap());
            // A connection the table does not know at all is refused.
            assert!(!held_by_tree(proc, 500, addr("127.0.0.1:50009"), listener).unwrap());
        }

        #[test]
        fn a_missing_tcp_table_is_an_error_but_a_missing_tcp6_is_not() {
            let dir = fixture();
            std::fs::remove_file(dir.path().join("net/tcp6")).unwrap();
            let listener = addr("127.0.0.1:40000");
            assert!(held_by_tree(dir.path(), 500, addr("127.0.0.1:50001"), listener).unwrap());
            std::fs::remove_file(dir.path().join("net/tcp")).unwrap();
            assert!(held_by_tree(dir.path(), 500, addr("127.0.0.1:50001"), listener).is_err());
        }

        #[test]
        fn stat_and_link_parsing() {
            assert_eq!(parent_of("12 (a) b) c) S 34 12 12"), Some(34));
            assert_eq!(parent_of("no parens"), None);
            assert_eq!(socket_inode("socket:[42]"), Some(42));
            assert_eq!(socket_inode("pipe:[42]"), None);
        }
    }

    /// The live lookup against this host's own tables. A child shell connects to a listener the
    /// test owns: the child (and a grandchild) are accepted when the root is the child; a
    /// connection made by the test process itself — a stranger to that child — is not.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    mod live {
        use super::super::held_by_tree;
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::process::{Child, Stdio};

        fn shell(script: &str) -> Child {
            cadre_process::command("bash")
                .args(["-c", script])
                .stdin(Stdio::piped())
                .spawn()
                .unwrap()
        }

        /// The connection the shell made, identified by the byte it sends.
        /// The accepted end is returned so it stays open while the tables are read.
        /// Bounded, so a shell that cannot connect (no `/dev/tcp`) fails the test instead of
        /// hanging it.
        fn accept_marked(listener: &TcpListener) -> (TcpStream, std::net::SocketAddr) {
            listener.set_nonblocking(true).unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            let (mut stream, peer) = loop {
                match listener.accept() {
                    Ok(pair) => break pair,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            std::time::Instant::now() < deadline,
                            "no connection arrived"
                        );
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(e) => panic!("{e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(10)))
                .unwrap();
            let mut byte = [0u8];
            stream.read_exact(&mut byte).unwrap();
            assert_eq!(&byte, b"x");
            (stream, peer)
        }

        #[test]
        fn the_owning_process_tree_is_recognised() {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let port = address.port();
            // The child connects itself, then a grandchild (a subshell) connects too.
            let mut child = shell(&format!(
                "exec 3<>/dev/tcp/127.0.0.1/{port}; printf x >&3; \
                 (exec 4<>/dev/tcp/127.0.0.1/{port}; printf x >&4; read -r _) <&0 & read -r _"
            ));
            let root = child.id();
            let (_a, own) = accept_marked(&listener);
            let (_b, grandchild) = accept_marked(&listener);
            let mut stranger = TcpStream::connect(address).unwrap();
            stranger.write_all(b"x").unwrap();
            let (_c, foreign) = accept_marked(&listener);

            assert!(held_by_tree(root, own, address).unwrap());
            assert!(held_by_tree(root, grandchild, address).unwrap());
            assert!(!held_by_tree(root, foreign, address).unwrap());
            // Rooted at the test process instead, the stranger is its own.
            assert!(held_by_tree(std::process::id(), foreign, address).unwrap());

            drop(child.stdin.take());
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_its_own_socket() {
        use std::os::fd::AsRawFd;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (local, remote) =
            darwin::endpoints(std::process::id() as i32, client.as_raw_fd()).unwrap();
        assert_eq!(local, client.local_addr().unwrap());
        assert_eq!(remote, listener.local_addr().unwrap());
        let v6 = std::net::TcpListener::bind("[::1]:0").unwrap();
        let client = std::net::TcpStream::connect(v6.local_addr().unwrap()).unwrap();
        let (local, remote) =
            darwin::endpoints(std::process::id() as i32, client.as_raw_fd()).unwrap();
        assert_eq!(local, client.local_addr().unwrap());
        assert_eq!(remote, v6.local_addr().unwrap());
    }
}
