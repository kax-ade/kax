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
//! **Entries naming verbs this binary does not have are removed, and that reverses an earlier
//! decision here.** This block used to keep `logout`, `users` and `share` on the grounds that it was
//! a copy of what the TypeScript printed, and that editing it to match the port's progress was the
//! divergence the copy existed to prevent. That rule was about *two* CLIs answering one machine, and
//! the note below already recorded that there is only one now — so the parity it protected no longer
//! exists, while the cost stayed: this text is printed at the exact moment somebody has mistyped
//! something and is reading for what they could have typed instead, and three of its lines sent them
//! to `error: unrecognized subcommand`. The note's own argument inverts cleanly — a verb missing from
//! the block is a verb nobody can find, and a verb listed in it is a verb somebody will try.
//!
//! `bindings` was in that group and is no longer: it is implemented (#266).
//!
//! `logout` is not merely unported but declined — it cannot be made correct for a machine holding a
//! pre-multi-binding `relay.json`, where it would silently remove nothing. `users` and `share` are
//! Phase 3R surface that never reached this CLI. All three are recorded in `docs/install.md` and
//! `README.md` with the operations that do work; when one is implemented, its line comes back and
//! [`tests::every_verb_the_block_advertises_is_one_this_binary_accepts`] stops being the thing that
//! would have caught it.
//!
//! **One entry is not from `cli.ts` at all**: `cadre daemon mirror`, which this binary added after
//! `packages/cli` was deleted.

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
  cadre invite [--workspace <id|name>] [--role admin|member|viewer] [--uses <n>] [--ttl <30m|2h|7d>] [--name <label>] [--url <relay-url>] [--json]
    mint an enrollment key for a teammate's machine and print the `cadre login` line they run.
    Defaults to single-use and one hour, and the relay refuses any lifetime over 30d: the key
    is a bearer secret that travels over chat, so it expires whether or not anyone remembers.
  cadre invite list [--workspace <id|name>] [--url <relay-url>] [--json]
  cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>]
    what to run when a key leaks. Revocation is immediate and applies to keys already handed out.
  cadre workspaces [--url <relay-url>] [--json]
  cadre workspaces create <name> [--url <relay-url>]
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
            "cadre invite [", "cadre invite list ", "cadre invite revoke ",
            "cadre workspaces [", "cadre workspaces create ",
            "cadre ps ", "cadre attach ", "cadre spawn ", "cadre run claude ",
        ] {
            assert!(USAGE.contains(verb), "the usage block lost `{verb}`");
        }
    }

    /// **The guard that was pointing the wrong way.** The list above pins what the block *says*, so
    /// it held `cadre users`, `cadre share` and `cadre logout` in place for as long as they were
    /// written down — the text and its test agreed with each other and with nothing else. This asks
    /// the binary instead: every verb the block advertises has to be one `clap` will accept, which is
    /// the property a reader is relying on when they copy a line out of it.
    ///
    /// Read off `Command` rather than a second hand-maintained list, because a hand-maintained list
    /// is what this is replacing.
    #[test]
    fn every_verb_the_block_advertises_is_one_this_binary_accepts() {
        use clap::CommandFactory;

        let command = crate::cli::Cli::command();
        let known: Vec<String> =
            command.get_subcommands().map(|sub| sub.get_name().to_string()).collect();

        let advertised: Vec<&str> = USAGE
            .lines()
            .map(str::trim_start)
            .filter_map(|line| line.strip_prefix("cadre "))
            // The indented prose under a verb is documentation, not another verb.
            .filter(|rest| !rest.is_empty())
            .filter_map(|rest| rest.split_whitespace().next())
            // `cadre --version` is a flag on the root, not a subcommand.
            .filter(|first| !first.starts_with('-'))
            .collect();

        assert!(advertised.len() >= 10, "the block should still advertise verbs: {advertised:?}");
        for verb in advertised {
            assert!(
                known.iter().any(|name| name == verb),
                "the usage block advertises `cadre {verb}`, which this binary answers with \
                 `error: unrecognized subcommand`. Implement it, or take the line out. Known: \
                 {known:?}"
            );
        }
    }
}
