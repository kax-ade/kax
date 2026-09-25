//! Whether this invocation is the `PreToolUse` approval shim, decided **before** anything else.
//!
//! # Why this is stricter than the adapter's own helper
//!
//! `cadre_adapter::pty::should_run_approval_shim` reads `args.nth(1)`, which answers "is
//! `--approve-hook` the first argument". That was right for `cadred`, whose whole argv was four
//! flags. It is not enough for `cadre`, which now has a verb surface: `nth(1)` also accepts
//! `cadre --approve-hook status --json`, and a shim invocation reads a hook payload from **stdin**
//! and blocks until it arrives. A stray flag would therefore turn a CLI call into a process that
//! hangs forever, holding whatever fd it was given.
//!
//! So the check here is the **exact invocation** the adapter writes — `argv.len() == 2` and
//! `argv[1] == "--approve-hook"` — as the port design requires. The adapter's helper is called as
//! well rather than replaced: it owns the flag's spelling, and two independent spellings of a
//! security control's trigger is how one of them ends up wrong.
//!
//! # Why this cannot be folded into the argument parser
//!
//! `ClaudePtyAdapter` writes `"<current_exe>" --approve-hook` into every gated session's
//! `--settings`, so **this binary is the hook**. If the dispatch ran after `clap`, `--approve-hook`
//! would be an unknown argument, `clap` would print usage and exit 2 — and a `PreToolUse` hook that
//! exits non-zero has *failed*, which hands the decision back to the CLI, which under
//! `bypassPermissions` runs the tool. A missing dispatch is not a missing feature; it is a gate
//! that silently opens.
//!
//! The dispatch is also before the tokio runtime and before any logging, because the shim's
//! contract is a clean stdout carrying one JSON decision. A banner, a warning about a config file,
//! or a runtime's panic message on that stream is a reply the CLI cannot parse — which is a hook
//! that failed, which is fail-open.

/// The flag, in the one spelling the adapter writes.
const APPROVE_HOOK_FLAG: &str = "--approve-hook";

/// `true` only for `<exe> --approve-hook` with nothing else on the line.
#[must_use]
pub fn is_exact_approval_shim_invocation<I>(args: I) -> bool
where
    I: IntoIterator<Item = String>,
{
    let argv: Vec<String> = args.into_iter().collect();
    // Both halves, deliberately. The length check is what this crate adds; the flag comparison is
    // delegated so the adapter stays the single owner of the spelling it writes into `--settings`.
    argv.len() == 2
        && argv[1] == APPROVE_HOOK_FLAG
        && cadre_adapter::pty::should_run_approval_shim(argv.into_iter())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn the_exact_invocation_the_adapter_writes_is_the_shim() {
        assert!(is_exact_approval_shim_invocation(argv(&[
            "cadre",
            "--approve-hook"
        ])));
    }

    #[test]
    fn a_trailing_argument_is_not_the_shim_even_though_the_adapters_helper_accepts_it() {
        // The stricter half, and the reason this function exists at all. `should_run_approval_shim`
        // says yes to both of these; a `cadre` that agreed would block on stdin instead of running
        // the verb the user typed.
        for line in [
            argv(&["cadre", "--approve-hook", "status"]),
            argv(&["cadre", "--approve-hook", "--json"]),
            argv(&["cadre", "--approve-hook", ""]),
        ] {
            assert!(
                cadre_adapter::pty::should_run_approval_shim(line.clone().into_iter()),
                "the adapter's helper is expected to accept {line:?}; if it stopped, this test is \
                 no longer proving the difference"
            );
            assert!(!is_exact_approval_shim_invocation(line.clone()), "{line:?}");
        }
    }

    #[test]
    fn the_flag_anywhere_but_first_is_not_the_shim() {
        // Inherited from the adapter and asserted here too: a stray `--approve-hook` among a
        // daemon's own arguments must not turn a daemon launch into a shim reading stdin forever.
        assert!(!is_exact_approval_shim_invocation(argv(&[
            "cadre",
            "up",
            "--approve-hook"
        ])));
        assert!(!is_exact_approval_shim_invocation(argv(&[
            "cadre",
            "--no-mirror",
            "--approve-hook"
        ])));
        assert!(!is_exact_approval_shim_invocation(argv(&["cadre"])));
        assert!(!is_exact_approval_shim_invocation(argv(&[])));
    }
}
