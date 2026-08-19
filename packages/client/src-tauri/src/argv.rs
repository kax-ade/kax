//! The argv allowlist for `cadre_exec` (bundled-daemon design §10.2, §12.4).
//!
//! **This is a security boundary, not input tidying.** A webview compromise reaches whatever this
//! function lets through, and it must hold on its own: `app.security.csp` now carries a real policy
//! (it was `null` when this was written, and `e2e/packaged.spec.ts` asserts the installed app serves
//! it), but a CSP constrains what a *page* may load, not what an already-executing script may
//! `invoke`. The rule is therefore a *closed* allowlist — one verb, six subcommands, seven flags,
//! two positional words, integers only — rather than a denylist of dangerous-looking strings. Shell
//! metacharacters, `..`, absolute paths and `--` need no special case: nothing in the grammar below
//! can express them.
//!
//! No shell string is ever constructed either; the validated vector is handed to
//! `std::process::Command` as argv. Between the two, an injected argument has nowhere to go.

/// `cadre daemon <verb>` (§7.9). `up`, `spawn` and `login` are deliberately absent: the app starts a
/// daemon through `daemon start`, which does the detached spawn and exits (§7.4), and it has no
/// business running a foreground engine or a session inside its own process tree.
const VERBS: [&str; 6] = ["start", "stop", "restart", "status", "logs", "mirror"];

/// The only positional any of these verbs takes: `daemon mirror on|off`. A **closed set of two
/// words**, so the grammar stays what this module's header promises — nothing here can express a
/// path, a separator or a metacharacter, and the settings toggle needs no exception to that.
///
/// A verb absent from this table takes no positional at all, which is why the state cannot be
/// smuggled onto `daemon start`.
fn positionals_for(verb: &str) -> &'static [&'static str] {
    match verb {
        "mirror" => &["on", "off"],
        _ => &[],
    }
}

/// Flags that take a non-negative integer. Anything else after them is rejected.
const NUMERIC_FLAGS: [&str; 4] = ["--port", "--wait", "--timeout", "--lines"];

/// Flags that take no value.
const BOOL_FLAGS: [&str; 3] = ["--json", "--force", "--no-mirror"];

/// Flags that take an opaque token.
///
/// One entry, and it is deliberately narrow: `--nonce` is how the app opts *into* the stop gate it
/// is supposed to be bound by (§7.5), so it carries a value the app read out of `daemon.info` rather
/// than anything a person types. Validated as a bounded token rather than passed through, because
/// this list is the boundary between the webview and a process spawn.
const TOKEN_FLAGS: [&str; 1] = ["--nonce"];

/// A nonce is minted by the daemon and echoed back here, so the shape is known: it never needs a
/// space, a quote, or a leading dash, and refusing those keeps a webview from smuggling another flag
/// through the value slot.
const MAX_TOKEN_LEN: usize = 128;

/// Verbs this boundary will not pass without an authorship claim.
///
/// **Allowing `--nonce` is not the same as requiring it, and only requiring it closes the hole.**
/// `cadre daemon stop` is unrestricted when no nonce is named (§7.5, which is right for a person in a
/// terminal), so a webview that simply omits the flag reaches exactly the unrestricted stop this
/// change exists to end - and it does so *through the validated path*, which makes the guard in
/// `useLocalDaemon` decoration rather than defence. A terminal does not come through here, so
/// requiring it costs the CLI nothing.
const NONCE_REQUIRED: [&str; 2] = ["stop", "restart"];

fn valid_token(value: &str) -> bool {
    // A leading dash is refused before the charset, because `-` is *in* the charset: without this,
    // `--nonce --force` reads as a nonce whose text is `--force`. Harmless in itself - the value is
    // consumed rather than interpreted, so the CLI gets a nonce that matches no boot and refuses the
    // stop - but "the value slot never holds something shaped like a flag" is the rule worth having,
    // and a nonce never begins with a dash.
    !value.is_empty()
        && !value.starts_with('-')
        && value.len() <= MAX_TOKEN_LEN
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b':')
}

/// Which flags each subcommand accepts, mirroring `USAGE` in `crates/cadre-cli/src/usage.rs`.
/// A flag the verb does not take is rejected here rather than left for the CLI to ignore.
fn flags_for(verb: &str) -> &'static [&'static str] {
    match verb {
        "start" => &["--port", "--wait", "--json", "--no-mirror"],
        "stop" => &["--port", "--timeout", "--force", "--json", "--nonce"],
        "restart" => &["--port", "--wait", "--timeout", "--json", "--nonce"],
        "status" => &["--port", "--json"],
        "logs" => &["--lines", "--json"],
        "mirror" => &["--json"],
        _ => &[],
    }
}

/// `--follow` never returns, and every call through `cadre_exec` is bounded by a timeout, so asking
/// for it could only ever produce a killed child and a truncated tail. The GUI tails the log through
/// `tauri-plugin-fs` instead (§8.3).
const REJECTED_WITH_REASON: [(&str, &str); 1] = [(
    "--follow",
    "--follow cannot be run through cadre_exec; read the log file directly",
)];

/// Validates a webview-supplied argv against the allowlist and returns it unchanged on success.
///
/// Returning the vector rather than `()` is deliberate: it makes the validated value the only thing
/// a caller can pass on to `Command`, so a future edit cannot accidentally spawn the unvalidated
/// input while still "calling the validator".
pub fn validate_engine_args(args: &[String]) -> Result<Vec<String>, String> {
    let verb = match (args.first().map(String::as_str), args.get(1).map(String::as_str)) {
        (None, _) => return Err("no command given".into()),
        (Some("daemon"), None) => return Err("`daemon` needs a subcommand".into()),
        (Some("daemon"), Some(verb)) if VERBS.contains(&verb) => verb,
        (Some("daemon"), Some(verb)) => {
            return Err(format!("`daemon {verb}` is not one of {}", VERBS.join(", ")))
        }
        (Some(other), _) => return Err(format!("`{other}` is not allowed; only `daemon` is")),
    };

    let allowed = flags_for(verb);
    let positionals = positionals_for(verb);
    // **At most one**, wherever it sits among the flags — a second occurrence falls through to the
    // flag check below and is refused there, so `mirror on off` cannot pass. Position is not
    // constrained because it buys nothing: `clap` accepts the positional on either side of `--json`
    // too, and a rule here that the CLI does not share would refuse argv that works in a terminal.
    let mut positional_taken = false;
    let mut nonce_seen = false;
    let mut rest = args[2..].iter();
    while let Some(arg) = rest.next() {
        if let Some((_, reason)) = REJECTED_WITH_REASON.iter().find(|(flag, _)| flag == arg) {
            return Err((*reason).to_string());
        }
        if !positional_taken && positionals.contains(&arg.as_str()) {
            positional_taken = true;
            continue;
        }
        if !allowed.contains(&arg.as_str()) {
            return Err(format!("`{arg}` is not an allowed argument to `daemon {verb}`"));
        }
        if BOOL_FLAGS.contains(&arg.as_str()) {
            continue;
        }
        if NUMERIC_FLAGS.contains(&arg.as_str()) {
            let value = rest.next().ok_or_else(|| format!("`{arg}` needs a value"))?;
            if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(format!("`{arg}` takes a non-negative integer, got `{value}`"));
            }
            continue;
        }
        if TOKEN_FLAGS.contains(&arg.as_str()) {
            let value = rest.next().ok_or_else(|| format!("`{arg}` needs a value"))?;
            if !valid_token(value) {
                return Err(format!("`{arg}` takes a short opaque token, got `{value}`"));
            }
            nonce_seen = true;
            continue;
        }
        // Unreachable while `flags_for` only names flags from the three tables, and a hard error
        // rather than a silent pass-through if that ever stops being true.
        return Err(format!("`{arg}` is not classified as a flag"));
    }
    if NONCE_REQUIRED.contains(&verb) && !nonce_seen {
        return Err(format!(
            "`daemon {verb}` needs --nonce here: without it the engine stops any daemon, including one this app did not start"
        ));
    }
    Ok(args.to_vec())
}

#[cfg(test)]
mod tests {
    use super::validate_engine_args;

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_string()).collect()
    }

    fn accepts(args: &[&str]) {
        assert!(
            validate_engine_args(&argv(args)).is_ok(),
            "expected {args:?} to be accepted, got {:?}",
            validate_engine_args(&argv(args)),
        );
    }

    fn rejects(args: &[&str]) {
        assert!(
            validate_engine_args(&argv(args)).is_err(),
            "expected {args:?} to be REJECTED",
        );
    }

    #[test]
    fn accepts_the_six_daemon_subcommands() {
        for verb in ["start", "status", "logs", "mirror"] {
            accepts(&["daemon", verb, "--json"]);
        }
        // `stop` and `restart` are the two that now need an authorship claim, so they are asserted
        // both ways rather than swept into the loop above.
        for verb in ["stop", "restart"] {
            accepts(&["daemon", verb, "--nonce", "boot-1", "--json"]);
            rejects(&["daemon", verb, "--json"]);
        }
        accepts(&["daemon", "start", "--port", "7878", "--wait", "15000", "--json"]);
        // Was `accepts`: a nonce-less stop is now refused at the boundary, because the engine
        // treats "no nonce" as an unrestricted order.
        accepts(&["daemon", "stop", "--timeout", "10000", "--force", "--json", "--nonce", "b-1"]);
        rejects(&["daemon", "stop", "--timeout", "10000", "--force", "--json"]);
        // The nonce the app opts into the stop gate with (§7.5). A value slot the webview controls,
        // so the shape is checked here rather than left to the CLI.
        accepts(&["daemon", "stop", "--nonce", "boot-1_2:3", "--json"]);
        accepts(&["daemon", "restart", "--nonce", "boot-1", "--json"]);
        rejects(&["daemon", "stop", "--nonce"]);
        rejects(&["daemon", "stop", "--nonce", ""]);
        // Not a flag smuggled through the value slot, and not a path or a shell fragment.
        rejects(&["daemon", "stop", "--nonce", "--force"]);
        rejects(&["daemon", "stop", "--nonce", "a b"]);
        rejects(&["daemon", "stop", "--nonce", "a/../b"]);
        rejects(&["daemon", "stop", "--nonce", &"x".repeat(129)]);
        // Verbs that do not take it still refuse it.
        rejects(&["daemon", "status", "--nonce", "boot-1"]);
        rejects(&["daemon", "start", "--nonce", "boot-1"]);
        accepts(&["daemon", "logs", "--lines", "200", "--json"]);
        accepts(&["daemon", "start", "--no-mirror"]);
        accepts(&["daemon", "status"]);
    }

    /// The mirror switch: the one verb in this allowlist that takes a **positional**, and the words
    /// it takes are a closed set of two. Anything else in that slot is a path, a flag or an
    /// injection attempt, and none of them may reach `Command`.
    #[test]
    fn accepts_the_mirror_switch_with_on_off_or_nothing() {
        accepts(&["daemon", "mirror", "--json"]);
        accepts(&["daemon", "mirror", "on", "--json"]);
        accepts(&["daemon", "mirror", "off", "--json"]);
        accepts(&["daemon", "mirror", "off"]);
    }

    #[test]
    fn rejects_any_mirror_state_that_is_not_on_or_off() {
        for bogus in ["yes", "true", "ON", "Off", "1", "", "-x", "../evil", "C:\\evil.exe", "&&"] {
            rejects(&["daemon", "mirror", bogus]);
        }
        // One positional, once: a second word is not a state, and repeating the state is not a
        // grammar this verb has.
        rejects(&["daemon", "mirror", "on", "off"]);
        rejects(&["daemon", "mirror", "on", "on"]);
        // The positional is the mirror verb's alone; no other subcommand grew one.
        rejects(&["daemon", "status", "on"]);
        rejects(&["daemon", "start", "on"]);
        // ...and its own flag table is still enforced.
        rejects(&["daemon", "mirror", "--no-mirror"]);
        rejects(&["daemon", "mirror", "--port", "7878"]);
    }

    #[test]
    fn rejects_every_other_verb() {
        // §10.2 names these three specifically: `up` would run a foreground daemon inside the app's
        // process tree, and `spawn`/`login` are session and credential operations.
        for verb in ["up", "spawn", "login", "ps", "attach", "pair", "daemons"] {
            rejects(&[verb]);
            rejects(&[verb, "--json"]);
        }
        rejects(&["daemon"]);
        rejects(&["daemon", "up"]);
        rejects(&["daemon", "spawn"]);
        rejects(&["daemon", "Start"]);
        rejects(&[]);
        rejects(&[""]);
    }

    #[test]
    fn rejects_shell_metacharacters_and_separators() {
        for hostile in ["--", "&", "|", ";", "&&", "||", "`", "$(id)", ">", "2>&1", "\n"] {
            rejects(&[hostile]);
            rejects(&["daemon", hostile]);
            rejects(&["daemon", "status", hostile]);
        }
        rejects(&["daemon", "status", "--json;", "rm"]);
    }

    #[test]
    fn rejects_paths_absolute_relative_and_dot_dot() {
        for path in [
            "C:\\Windows\\System32\\cmd.exe",
            "/bin/sh",
            "\\\\?\\C:\\Windows\\System32\\cmd.exe",
            "\\\\server\\share\\evil.exe",
            "../../../etc/passwd",
            "..",
            "./evil.js",
        ] {
            rejects(&[path]);
            rejects(&["daemon", path]);
            rejects(&["daemon", "start", path]);
            rejects(&["daemon", "start", "--port", path]);
        }
    }

    #[test]
    fn rejects_a_flag_the_subcommand_does_not_take() {
        rejects(&["daemon", "status", "--force"]);
        rejects(&["daemon", "status", "--lines", "20"]);
        rejects(&["daemon", "logs", "--port", "7878"]);
        rejects(&["daemon", "stop", "--no-mirror"]);
    }

    #[test]
    fn rejects_follow_with_a_reason_rather_than_a_generic_refusal() {
        let err = validate_engine_args(&argv(&["daemon", "logs", "--follow"])).unwrap_err();
        assert!(err.contains("--follow"), "unexpected message: {err}");
        assert!(err.contains("log file"), "unexpected message: {err}");
    }

    #[test]
    fn rejects_non_integer_and_missing_flag_values() {
        rejects(&["daemon", "start", "--port"]);
        rejects(&["daemon", "start", "--port", "-1"]);
        rejects(&["daemon", "start", "--port", "78 78"]);
        rejects(&["daemon", "start", "--port", "7878 && calc"]);
        rejects(&["daemon", "start", "--port", ""]);
        rejects(&["daemon", "logs", "--lines", "1e3"]);
        rejects(&["daemon", "start", "--port", "--json"]);
    }

    #[test]
    fn returns_the_argv_unchanged_so_the_caller_cannot_spawn_the_raw_input() {
        let args = argv(&["daemon", "start", "--port", "7878", "--json"]);
        assert_eq!(validate_engine_args(&args).unwrap(), args);
    }
}
