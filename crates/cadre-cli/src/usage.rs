//! The usage block, printed after every parse refusal.
//!
//! `cli.ts:1071-1074` is two lines — the refusal, then `USAGE` — for **every** parse error, and the
//! port printed only the first. Both CLIs answer the same machine, so a user who mistypes a flag
//! must be shown the same thing whichever ran; without this they got the complaint and no list of
//! what they could have typed instead.
//!
//! **Descended** from `USAGE` in `packages/cli/src/cli.ts:116-161`, em dashes and all. It was once
//! byte-identical — 3331 bytes, `cmp`-identical stderr from `cadre workspaces bogus` through both
//! CLIs — and it is deliberately no longer: `cli.ts` is deleted, and this block has since gained a
//! verb it never had (`daemon mirror`) and lost three it should not have kept (see below). The
//! manual comparison that rule asked for has nothing left to compare against; do not re-derive it.
//! Lines that document a verb are indented four spaces under it, which is why this reads as prose in
//! places. (Both corrections raised by an independent review.)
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
//! `logout` **was** declined rather than merely unported — it could not "be made correct for a
//! machine holding a pre-multi-binding `relay.json`, where it would silently remove nothing" — and
//! its line is back, because that objection was about a different verb. The one it described
//! *removed bindings*, and a machine with a legacy `relay.json` and no `bindings/` directory had
//! none to remove. Issue #203 §F's sign-out keeps the binding by design, so it never reads
//! `bindings/` and there is nothing for a legacy file to make it silently wrong about. See
//! [`crate::verbs::logout_verb`].
//!
//! `users` and `share` are Phase 3R surface that never reached this CLI. Both are recorded in
//! `docs/install.md` and `README.md` with the operations that do work; when one is implemented, its
//! line comes back and `every_verb_the_block_advertises_is_one_this_binary_accepts` stops being the
//! thing that would have caught it.
//!
//! `cadre daemon mirror` and `cadre session` were added after `packages/cli` was deleted.

/// The usage block, joined with `\n` as `cli.ts`'s `.join("\n")` did.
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
    --wait (default 15000) bounds how long start and restart wait for it to answer. One that
    has not answered by then is still starting: the command exits 0 and reports `starting`,
    and `cadre daemon status` tells you when it is up.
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
  cadre login <relay-url> --key <auth-key> [--name <machine-name>] [--machine-only | --account <account-id>]
    enrol this machine into the workspace the auth key was minted for, and join that workspace
    yourself. Sign in with the line above first: redeeming the key is what makes you a member,
    and it is single-use. --machine-only skips the membership half, for a headless machine.
  cadre logout [relay-url] [--user <userId>]
    sign one account out: revoke its refresh token and stop acting as it. Keeps the device
    keypair (archive grants are sealed to it), this machine's relay binding, and every running
    session. Name a relay to pick which account on a machine holding several.
  cadre bindings
  cadre machine add [<relay-url>] [--workspace <id|name>] [--name <machine-name>] [--key-stdin] [--account <account-id>] [--json]
    add the machine you are on to a workspace, in one command: it mints the enrollment key and
    spends it here, so no key is ever printed or passed as an argument. Minting needs owner or
    admin; a member is handed a key by somebody who has it and pipes it in with --key-stdin,
    which joins them to the workspace at the same time. Restart the daemon afterwards to bring
    the new uplink up. Running it twice is a no-op rather than a second machine.
  cadre accounts list [--json] [--all]
  cadre accounts upsert
    the credential store the desktop app reads. `upsert` takes one account as JSON on stdin,
    never as an argument: a command line is readable by every process on the machine.
  cadre invite [--workspace <id|name>] [--role admin|member|viewer] [--uses <n>] [--ttl <30m|2h|7d>] [--name <label>] [--url <relay-url>] [--account <account-id>] [--json]
    mint an enrollment key for a teammate's machine and print the `cadre login` line they run.
    Defaults to single-use and one hour, and the relay refuses any lifetime over 30d: the key
    is a bearer secret that travels over chat, so it expires whether or not anyone remembers.
  cadre invite list [--workspace <id|name>] [--url <relay-url>] [--account <account-id>] [--json]
  cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>] [--account <account-id>]
    what to run when a key leaks. Revocation is immediate and applies to keys already handed out.
  cadre workspaces [--url <relay-url>] [--account <account-id>] [--json]
  cadre workspaces create <name> [--url <relay-url>] [--account <account-id>]
  cadre plugin pack <dir> [--out <file>]
    validate a package directory the way the daemon would and write it out as a .tgz, printing
    the path and the sha256 an install by URL will pin.
  cadre plugin install <archive|dir|url> [--machine <machineId>] [--url <ws-url>]
  cadre plugin list [--machine <machineId>] [--url <ws-url>]
    install a package on this machine, or list what it holds. --machine is refused for now:
    reaching another machine arrives with the plugin registry.
  cadre ps [--url <relay-url>] [--account <account-id>]
  cadre attach <sessionId> [--url <relay-url>] [--account <account-id>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]
  cadre session <history|send|watch> --help
    read a transcript page, send a message, or watch replay and live updates as JSON.
  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--machine <machineId> [--account <account-id>]] [--relay-only] [--permissions allow|deny|prompt] [--name <display-name>] [--lock]
    --account <account-id> acts as one of this machine's accounts (`cadre accounts list` prints
    the ids) instead of the active one, which is the only way to choose between two accounts on
    one relay. Every account failure exits 1 and names the account: none signed in, an active
    account that was signed out or is ambiguous, an id this machine does not hold, and a device
    the relay revoked.
  cadre run claude [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--name <display-name>] [-- <claude args>]
    launch the real CLI under a daemon-owned terminal and attach this one to it, so the session
    is shared from its first byte — no discovery, no take-over. Ctrl-] detaches and leaves it
    running; only the CLI exiting ends it.
  cadre uninstall [--purge] [--yes] [--state-dir <path>]
    stop this machine's daemon and remove its login auto-start entry. --purge also deletes the
    state directory, after naming the keys it holds and asking you to type `delete`; --yes
    answers for you, for scripts. The relay's records of this machine are not removed."#;

#[cfg(test)]
mod tests {
    use super::USAGE;

    /// Structural only. It cannot detect drift from `cli.ts` — see this module's docs for why that
    /// is not attempted — but it does catch the edits that are easy to make by accident: a stray
    /// trailing newline (which would print a blank line the TypeScript does not), a lost leading
    /// `usage:`, or a verb deleted while tidying.
    #[test]
    fn the_block_keeps_the_shape_the_typescript_prints() {
        assert!(
            USAGE.starts_with("usage:\n"),
            "the first line names the block"
        );
        // `.join("\n")` produces no trailing newline; `eprintln!` supplies the only one.
        assert!(
            !USAGE.ends_with('\n'),
            "a trailing newline would print a blank line the TS omits"
        );
        for verb in [
            "cadre --version",
            "cadre up ",
            "cadre daemon start ",
            "cadre daemon mirror ",
            "cadre daemon enable ",
            "cadre login <relay-url> [",
            "cadre login <relay-url> --key ",
            "cadre bindings",
            "cadre machine add ",
            "cadre logout [relay-url] [",
            "cadre accounts list ",
            "cadre accounts upsert",
            "cadre invite [",
            "cadre invite list ",
            "cadre invite revoke ",
            "cadre workspaces [",
            "cadre workspaces create ",
            "cadre plugin pack ",
            "cadre plugin install ",
            "cadre plugin list ",
            "cadre ps ",
            "cadre attach ",
            "cadre spawn ",
            "cadre run claude ",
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

        let root = crate::cli::Cli::command();

        // **Two spaces exactly**, which is how the block indents a verb; documentation under one is
        // indented four. Trimming first would make a prose line that happens to open with "cadre "
        // indistinguishable from a command. (Raised by an independent review.)
        let lines: Vec<&str> = USAGE
            .lines()
            .filter_map(|line| line.strip_prefix("  cadre "))
            .collect();

        let mut paths: Vec<String> = Vec::new();
        for line in lines {
            // `cadre --version` is a flag on the root, not a subcommand.
            if line.starts_with('-') {
                continue;
            }
            // **The whole path, not just its first word.** Checking only the root would accept
            // `cadre daemon bogus`, which is the same defect one level down. (Raised by an
            // independent review.)
            let mut command = &root;
            let mut walked: Vec<String> = Vec::new();
            for token in line.split_whitespace() {
                // A placeholder or a flag ends the verb: everything after it is an argument.
                if token.starts_with('<') || token.starts_with('[') || token.starts_with('-') {
                    break;
                }
                match command
                    .get_subcommands()
                    .find(|sub| sub.get_name() == token)
                {
                    Some(found) => {
                        walked.push(token.to_string());
                        command = found;
                    }
                    // Not a subcommand. Legitimate when this command takes a positional — `cadre run
                    // claude` names a vendor, not a verb — and a defect when it does not.
                    None => {
                        assert!(
                            command.get_positionals().next().is_some(),
                            "the usage block advertises `cadre {}`, and `{token}` is neither a \
                             subcommand of `{}` nor a value it takes. This binary answers it with \
                             `error: unrecognized subcommand`: implement it, or take the line out. \
                             Known here: {:?}",
                            line,
                            command.get_name(),
                            command
                                .get_subcommands()
                                .map(clap::Command::get_name)
                                .collect::<Vec<_>>()
                        );
                        break;
                    }
                }
            }
            if !walked.is_empty() {
                paths.push(walked.join(" "));
            }
        }

        // **Distinct paths**, so a parser that stopped recognising whole families cannot satisfy the
        // floor by repeating one root. (Raised by an independent review.)
        paths.sort();
        paths.dedup();
        assert!(
            paths.len() >= 10,
            "the block should still advertise verbs, and this parser found {paths:?}"
        );
    }
}
