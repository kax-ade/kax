//! The usage block, printed after every parse refusal.
//!
//! `cli.ts:1071-1074` is two lines — the refusal, then `USAGE` — for **every** parse error, and the
//! port printed only the first. Both CLIs answer the same machine, so a user who mistypes a flag
//! must be shown the same thing whichever ran; without this they got the complaint and no list of
//! what they could have typed instead.
//!
//! Copied byte for byte from `USAGE` in `packages/cli/src/cli.ts:116-161`, em dashes and all, and
//! verified by running `cadre workspaces bogus` through both CLIs and comparing stderr: 3331 bytes
//! each, `cmp`-identical. That check is a **manual** one. Nothing in the test suite compares this
//! text to the TypeScript, and deliberately so — reading `cli.ts` from a test (`include_str!`)
//! would tie this crate's ability to compile to a file a later PR deletes. Re-run the comparison by
//! hand if either side is edited while both still ship. Lines that document a verb are indented
//! four spaces under it, which is why this reads as prose in places.
//!
//! Two entries name verbs this CLI does not implement yet (`bindings`, `logout`, `users`, `share`).
//! They stay: the block is a copy of what the TypeScript prints, and editing it to match the port's
//! progress is exactly the divergence this exists to prevent.
//!
//! **One entry is not from `cli.ts` at all**: `cadre daemon mirror`, which this binary added after
//! `packages/cli` was deleted. The byte-for-byte rule above was a rule about two CLIs answering one
//! machine; there is only one now, and a verb missing from the usage block is a verb nobody can find
//! — which is the whole reason the mirror switch grew a surface.

/// `USAGE` from `cli.ts`, joined with `\n` as `.join("\n")` does there.
pub const USAGE: &str = r#"usage:
  cadre --version
  cadre up [--port <n>] [--no-mirror] [--state-dir <path>]
  cadre daemon start [--port <n>] [--wait <ms>] [--no-mirror] [--json]
  cadre daemon stop [--port <n>] [--timeout <ms>] [--force] [--json]
  cadre daemon restart [--port <n>] [--wait <ms>] [--timeout <ms>] [--json]
  cadre daemon status [--port <n>] [--json]
  cadre daemon logs [--lines <n>] [--follow] [--json]
    a daemon started this way outlives this command, and nothing supervises it: if it dies,
    it stays dead until someone starts another one — unless login auto-start is enabled.
  cadre daemon mirror [on|off] [--json]
    read or set whether the daemon adopts Claude and Codex conversations you started in your
    own terminal, read-only. On by default. Written to config.json and read when a daemon
    starts, so a change applies to the next one — `cadre restart` to apply it now.
  cadre daemon enable [--port <n>] [--no-mirror] [--json]
  cadre daemon disable [--json]
    register (or remove) a per-user OS-login entry that starts the daemon when you log in.
    No administrator rights are needed. What it promises differs by platform, and `status`
    reports which you have: a KeepAlive LaunchAgent (macOS) and a systemd --user unit with
    lingering (Linux) also restart a crashed daemon; a Windows Scheduled Task starts it at
    logon and retries a failed start, but does not restart one that dies later.
  cadre login <relay-url> [--name <display-name>]
    sign in as a human: approve the device code in the browser this opens.
  cadre login <relay-url> --key <auth-key> [--name <machine-name>] [--machine-only]
    enrol this machine into the workspace the auth key was minted for, and join that workspace
    yourself. Sign in with the line above first: redeeming the key is what makes you a member,
    and it is single-use. --machine-only skips the membership half, for a headless machine.
  cadre bindings
  cadre logout --relay <relay-url> [--workspace <workspace-id>]
  cadre invite [--workspace <id|name>] [--role admin|member|viewer] [--uses <n>] [--ttl <30m|2h|7d>] [--name <label>] [--url <relay-url>] [--json]
    mint an enrollment key for a teammate's machine and print the `cadre login` line they run.
    Defaults to single-use and one hour, and the relay refuses any lifetime over 30d: the key
    is a bearer secret that travels over chat, so it expires whether or not anyone remembers.
  cadre invite list [--workspace <id|name>] [--url <relay-url>] [--json]
  cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>]
    what to run when a key leaks. Revocation is immediate and applies to keys already handed out.
  cadre workspaces [--url <relay-url>] [--json]
  cadre workspaces create <name> [--url <relay-url>]
  cadre users
  cadre share <machineId> <userId> [--role collaborator|observer]
  cadre ps [--url <relay-url>]
  cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]
  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--machine <machineId>] [--relay-only] [--permissions allow|deny|prompt] [--name <display-name>] [--lock]
  cadre run claude [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--name <display-name>] [-- <claude args>]
    launch the real CLI under a daemon-owned terminal and attach this one to it, so the session
    is shared from its first byte — no discovery, no take-over. Ctrl-] detaches and leaves it
    running; only the CLI exiting ends it."#;

#[cfg(test)]
mod tests {
    use super::USAGE;

    /// Structural only. It cannot detect drift from `cli.ts` — see this module's docs for why that
    /// is not attempted — but it does catch the edits that are easy to make by accident: a stray
    /// trailing newline (which would print a blank line the TypeScript does not), a lost leading
    /// `usage:`, or a verb deleted while tidying.
    #[test]
    fn the_block_keeps_the_shape_the_typescript_prints() {
        assert!(USAGE.starts_with("usage:\n"), "the first line names the block");
        // `.join("\n")` produces no trailing newline; `eprintln!` supplies the only one.
        assert!(!USAGE.ends_with('\n'), "a trailing newline would print a blank line the TS omits");
        for verb in [
            "cadre --version", "cadre up ", "cadre daemon start ", "cadre daemon mirror ",
            "cadre daemon enable ",
            "cadre login <relay-url> [", "cadre login <relay-url> --key ", "cadre bindings",
            "cadre logout ", "cadre invite [", "cadre invite list ", "cadre invite revoke ",
            "cadre workspaces [", "cadre workspaces create ", "cadre users", "cadre share ",
            "cadre ps ", "cadre attach ", "cadre spawn ", "cadre run claude ",
        ] {
            assert!(USAGE.contains(verb), "the usage block lost `{verb}`");
        }
    }
}
