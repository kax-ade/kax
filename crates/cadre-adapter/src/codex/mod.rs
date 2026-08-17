//! `codex-*/executable.ts` — where the `codex` binary comes from, and the sidecar directories that
//! have to travel with it.
//!
//! # What is ported and what is not
//!
//! `packages/adapter/src/codex-sdk/executable.ts` served two callers: the `codex-sdk` driver (which
//! this crate deliberately did not port, and which has since been retired outright — see [`crate`])
//! and `codex-app-server` (which it does). What is here is the half `codex-app-server` uses: the
//! `CADRE_CODEX_PATH` override check, the `PATH` walk, and the vendored-layout sidecar discovery.
//! What is *not* here is everything about the SDK's own resolution — `sdkCanResolve`,
//! `codexPathOverride`, `codexSdkOptions` — because there is no `@openai/codex-sdk` in this
//! process, or in any CADRE process now, to defer to.
//!
//! # The sidecars, and why they are not optional
//!
//! The vendored CLI ships **sidecar executables it shells out to**:
//! `vendor/<triple>/codex-path/rg[.exe]`, the ripgrep the Codex CLI uses for file search (the legacy
//! layout calls the directory `path/`). The SDK prepends them to the child's `PATH` so the CLI finds
//! its own tools regardless of what the user has installed; a raw spawn has to do it itself.
//!
//! The triple check is what keeps discovery from firing on an ordinary install: `/usr/local/bin/codex`
//! also has a `bin` parent, and without it any stray `/usr/local/codex-path` would be prepended to
//! the child's `PATH`. A system install (WinGet, Homebrew, a distro package) needs nothing from here
//! anyway — its sidecars sit *in* the directory that was found on `PATH`.

pub mod executable;

pub use executable::{
    codex_app_server_env, codex_availability, resolve_codex_app_server_command, sidecar_path_dirs,
    CodexAppServerCommand, CODEX_COMMAND, CODEX_PATH_ENV,
};
