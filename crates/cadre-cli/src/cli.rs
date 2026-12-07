//! The verb surface — a port of `packages/cli/src/cli.ts`'s daemon half.
//!
//! # What is here and what is not
//!
//! The daemon lifecycle (`up`, `daemon start|stop|restart|status|logs|enable|disable` and the two
//! new top-level aliases), the client verbs (`ps`, `attach`, `spawn`, `run`) and the auth flows
//! (`login`, `logout`, `invite`, `workspaces`, `accounts`, `pair`). What is left — `users` and
//! `share` — is a later PR and is **absent rather than stubbed**, because a stub reads as done.
//!
//! `bindings` landed in #266. `logout` landed with issue #203 §F, which is also what made it
//! possible: the verb it used to mean removed bindings, and this one keeps them. `accounts` arrived
//! with it, as the store the desktop app reads instead of keeping credentials in `localStorage`.
//!
//! # `cadre daemon …` may not change
//!
//! `packages/client/src-tauri/src/argv.rs` is a security boundary: it allowlists exactly
//! `daemon start|stop|restart|logs|status|mirror` with a fixed flag table per verb, and **rejects
//! bare verbs**. So
//! the nested spellings here are not a style choice — the desktop app drives the whole daemon
//! lifecycle through them, and a rename would be a GUI that can no longer start a daemon. The new
//! top-level `stop` and `restart` are additions for humans; they do not replace anything.
//!
//! # Where this diverges from `parseArgs`, deliberately
//!
//! The TypeScript parses every daemon flag in one `parseArgs` call and lets each verb ignore what
//! it does not use, so `cadre daemon status --force` is silently accepted. `clap` binds flags to
//! the verb that owns them, which matches what `argv.rs` already enforces on the app's side and
//! turns a flag with no meaning into an error rather than a no-op.

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};

use crate::control::{
    self, DaemonStatus, DaemonTarget, RestartOptions, StartOptions, StatusOptions, StopGate,
    StopOptions, DEFAULT_LOG_LINES,
};
use crate::errors::{Failure, EXIT_OK};
use crate::format::format_daemon_status;
use crate::uninstall::UninstallArgs;

/// The one line a bug report can quote, **without the leading `cadre`** — `clap` prints the
/// command's name before this value, so naming the product here renders `cadre cadre 0.1.0 …`.
///
/// Three numbers, because each answers a different question: the product version says *which
/// build*, the protocol version says *what it can talk to* (the skew gate refuses on exactly this),
/// and the third says which runtime is under it. The TypeScript prints `node <version>` there
/// because it runs on whatever `node` the reporter's PATH found. This binary carries its own
/// runtime, so the honest third field names the target it was built for — and saying `node …` at
/// all would send a reporter looking for an installation that is not involved.
///
/// **The source commit leads the parenthesis** (#742), because the product version alone does not
/// identify a build: every dispatch between two version bumps, and every local build, carries the
/// same number. `CADRE_BUILD_COMMIT` is the abbreviated sha `crates/cadred/build.rs` stamped, so
/// `cadre 0.2.16 (commit 7f36cdaf, …)` maps a bug report straight to a tree. A build made outside
/// a git checkout has no commit to name and says nothing rather than a placeholder — the same
/// rule `cadred::build_stamp` follows.
#[must_use]
pub fn version_line() -> String {
    render_version_line(
        cadred::CADRE_VERSION,
        cadred::CADRE_BUILD_COMMIT,
        cadre_transport::PROTOCOL_VERSION,
        std::env::consts::OS,
    )
}

/// The pure half of [`version_line`], so both the stamped and the unstamped shape are testable
/// from one build.
fn render_version_line(version: &str, commit: &str, protocol: &str, os: &str) -> String {
    if commit.is_empty() {
        format!("{version} (protocol {protocol}, {os} native)")
    } else {
        format!("{version} (commit {commit}, protocol {protocol}, {os} native)")
    }
}

/// The same string with a `'static` lifetime, which is what `clap` stores.
///
/// Computed once rather than `const`-folded because two of its three parts are `&'static str`
/// *constants* rather than literals, and `concat!` only takes literals.
fn version_line_static() -> &'static str {
    static LINE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    LINE.get_or_init(version_line).as_str()
}

#[derive(Debug, Parser)]
#[command(
    name = "cadre",
    // Pinned, because clap otherwise infers it from `argv[0]` and renders `cadre.exe daemon
    // <COMMAND>` on Windows. The usage line has to name the command a reader types — and on the
    // machine where the file has a suffix, that is exactly where the difference shows.
    bin_name = "cadre",
    about = "CADRE — a control plane for Claude Code and Codex sessions.",
    version = version_line_static(),
    disable_help_subcommand = true,
    arg_required_else_help = true
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Run the daemon in the foreground until it is stopped.
    Up(UpArgs),
    /// Start, stop or inspect the background daemon.
    Daemon {
        #[command(subcommand)]
        verb: DaemonVerb,
    },
    /// Stop the background daemon. Alias for `cadre daemon stop`.
    Stop(StopArgs),
    /// List every machine on the relay and the sessions each is running.
    Ps(PsArgs),
    /// Start a session and drive it from this terminal, line by line.
    Spawn(SpawnArgs),
    /// Join a session that already exists, wherever it is running.
    Attach(AttachArgs),
    /// Read, send to, or watch a session without an interactive terminal.
    Session(SessionArgs),
    /// Launch the real CLI under a daemon-owned terminal and attach this one to it.
    ///
    /// The session is shared from its first byte — no discovery, no take-over. Ctrl-] detaches and
    /// leaves it running; only the CLI exiting ends it.
    Run(RunArgs),
    /// Restart the background daemon. Alias for `cadre daemon restart`.
    Restart(RestartArgs),
    /// Sign in as a human, or enrol this machine with a workspace auth key.
    Login(LoginArgs),
    /// Sign one account out: revoke its refresh token and stop acting as it. Keeps the keypair,
    /// this machine's binding and every running session — see issue #203 §F.
    Logout(LogoutArgs),
    /// Retired: pairing codes were replaced by workspace auth keys.
    Pair(PairArgs),
    /// Mint, list or revoke a machine enrollment key.
    Invite(InviteArgs),
    /// List the workspaces you belong to, or create one.
    Workspaces(WorkspacesArgs),
    /// List this machine's relay bindings.
    Bindings,
    /// Add the machine you are on to a workspace, or list what it is already in.
    Machine(MachineArgs),
    /// Read or write this machine's relay accounts. The desktop app's credential store.
    ///
    /// `cadre account …` is accepted too, because `cadre account export-recovery-key` is how the
    /// verb reads in prose and the docs that name it.
    #[command(visible_alias = "account")]
    Accounts(AccountsArgs),
    /// Isolated Claude/Codex logins for future new chats. Separate from relay accounts.
    ProviderAccounts(ProviderAccountsArgs),
    /// Remove CADRE from this machine: stop the daemon, remove login auto-start, optionally delete
    /// the state directory and its keys.
    Uninstall(UninstallArgs),
    /// Pack a plugin package, publish one to a registry, install one, or list what is installed.
    Plugin(PluginArgs),
    /// Inspect or provision the process sandbox used for agent children.
    Sandbox(SandboxArgs),
}

#[derive(Debug, Args)]
pub struct SandboxArgs {
    #[command(subcommand)]
    pub verb: SandboxVerb,
}

#[derive(Debug, clap::Subcommand)]
pub enum SandboxVerb {
    /// Print sandbox readiness as JSON.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Provision the Windows sandbox account and network fence through one UAC prompt.
    Setup,
    /// Remove the shared Windows sandbox account and network fence through one UAC prompt.
    Uninstall,
}

#[derive(Debug, Args)]
pub struct ProviderAccountsArgs {
    #[arg(long)]
    pub state_dir: Option<PathBuf>,
    #[command(subcommand)]
    pub verb: ProviderAccountsVerb,
}

#[derive(Debug, Subcommand)]
pub enum ProviderAccountsVerb {
    /// Create an empty private account home; login and selection are separate actions.
    Create {
        #[arg(value_parser = ["claude", "codex"])]
        vendor: String,
        name: String,
    },
    /// List account labels and selection; never prints credentials.
    List {
        #[arg(long)]
        json: bool,
    },
    /// Select an account UUID, or `ambient`, for future new CLI-auth chats only.
    Select {
        #[arg(value_parser = ["claude", "codex"])]
        vendor: String,
        id: String,
    },
    /// Run the vendor's own interactive login in an unused account home.
    Login {
        #[arg(value_parser = ["claude", "codex"])]
        vendor: String,
        id: String,
    },
    /// Hide an account from future selection. Keeps credentials/history for existing sessions.
    Retire {
        #[arg(value_parser = ["claude", "codex"])]
        vendor: String,
        id: String,
    },
}

/// `cadre plugin <verb>` — see [`crate::verbs::plugin_verb`] and
/// [`crate::verbs::plugin_publish`].
#[derive(Debug, Args)]
pub struct PluginArgs {
    #[command(subcommand)]
    pub verb: PluginVerb,
}

#[derive(Debug, clap::Subcommand)]
pub enum PluginVerb {
    /// Validate a package directory and write it out as a `.tgz`, printing its path and sha256.
    Pack(PluginPackArgs),
    /// Upload a packed archive to a plugin registry, as an account or (in CI) a GitHub workflow.
    Publish(PluginPublishArgs),
    /// Install a package on this machine from an archive, a package directory, or an http(s) URL.
    Install(PluginInstallArgs),
    /// List the plugin packages this machine holds.
    List(PluginListArgs),
}

#[derive(Debug, Args)]
pub struct PluginPackArgs {
    /// The package directory: the one holding `manifest.json`.
    pub dir: PathBuf,
    /// Where to write the archive. Defaults to `<id>-<version>.tgz` in the working directory.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

/// `cadre plugin publish <archive> [--platform ...] [--registry ...] [--github-oidc]`.
///
/// Two ways to authenticate: as the signed-in account (the default), or -- in a GitHub Actions job
/// -- as the workflow itself, with the OIDC token GitHub mints for the run (`--github-oidc`). The
/// second is what the official plugins' CI uses; see `services/api/internal/registry/
/// trusted_publishing.go` for what the registry checks.
#[derive(Debug, Args)]
#[command(long_about = "\
Upload a packed plugin archive to a registry.

The id and the version come from the archive's own manifest -- there is nothing to repeat on the \
command line -- and a version that is already published for that platform is refused, because \
versions are immutable. --registry defaults to the development stack on http://127.0.0.1:8792; \
pass the registry you mean.

By default the publish is made as the signed-in account, which must own the id's publisher. In a \
GitHub Actions job with `permissions: id-token: write`, --github-oidc publishes as the workflow \
instead: no account and no stored secret, and the registry admits it only if its \
CADRE_REGISTRY_TRUSTED_PUBLISHERS grants this repository, ref and workflow that publisher.")]
pub struct PluginPublishArgs {
    /// The archive to publish: a `.tgz` or a `.zip`, as `cadre plugin pack` writes.
    pub archive: PathBuf,
    /// Which platform this build is for: `any`, or `<os>-<cpu>` (`win32-x64`, `darwin-arm64`,
    /// `linux-x64`, `linux-arm64`, `win32-arm64`, `darwin-x64`). Defaults to `any`.
    #[arg(long)]
    pub platform: Option<String>,
    /// The registry to publish to. Defaults to the development stack.
    #[arg(long)]
    pub registry: Option<String>,
    /// Which signed-in account to publish as, on a machine signed in to more than one relay.
    #[arg(long, conflicts_with = "github_oidc")]
    pub relay_url: Option<String>,
    /// Publish as this GitHub Actions workflow, with the run's OIDC token, instead of as an
    /// account. Only inside a job granted `id-token: write`.
    #[arg(long)]
    pub github_oidc: bool,
    /// The audience to request the OIDC token for; it must equal the registry's
    /// CADRE_REGISTRY_OIDC_AUDIENCE. Defaults to `cadre-registry`.
    #[arg(long, requires = "github_oidc")]
    pub oidc_audience: Option<String>,
}

#[derive(Debug, Args)]
pub struct PluginInstallArgs {
    /// An archive, a package directory, or an `http(s)` URL. A path is made absolute before it is
    /// sent: the daemon resolves nothing on the caller's behalf.
    pub source: String,
    /// Install on another machine. **Refused for now** — see [`crate::verbs::plugin_verb`].
    #[arg(long)]
    pub machine: Option<String>,
    /// The daemon socket. Defaults to the loopback daemon on port 7878.
    #[arg(long)]
    pub url: Option<String>,
}

#[derive(Debug, Args)]
pub struct PluginListArgs {
    /// List another machine's packages. **Refused for now** — see [`crate::verbs::plugin_verb`].
    #[arg(long)]
    pub machine: Option<String>,
    /// The daemon socket. Defaults to the loopback daemon on port 7878.
    #[arg(long)]
    pub url: Option<String>,
}

/// `cadre login <relay-url> [--name <display-name>]`, and its `--key` form.
///
/// Both positionals are optional and hand-checked, because the two shapes are refused with
/// *different* usage lines and `clap` has one per command. `code` exists only to be refused.
#[derive(Debug, Args)]
pub struct LoginArgs {
    /// `[relay-url, code]`.
    pub positionals: Vec<String>,
    #[arg(long)]
    pub name: Option<String>,
    /// A workspace auth key. Its presence is what selects machine enrolment over the device flow.
    #[arg(long)]
    pub key: Option<String>,
    /// Enrol the machine without joining the workspace yourself — for a headless box.
    #[arg(long = "machine-only")]
    pub machine_only: bool,
    /// With `--key`: which of this machine's accounts on that relay joins the workspace and owns
    /// the binding. Needed only when the machine holds several accounts on that relay.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Option<String>,
    /// Confirm enrolment into a trusted-relay workspace without an interactive prompt (#981).
    #[arg(long = "trust-relay")]
    pub trust_relay: bool,
}

/// `cadre logout [relay-url]`.
///
/// The optional relay url is the same override every other account-aware verb takes, resolved by
/// `resolve_account`: it names *which* account to sign out on a machine holding several. Absent, the
/// active account is used, and a machine holding several accounts on the named relay is refused
/// rather than guessed.
#[derive(Debug, Args)]
pub struct LogoutArgs {
    /// `[relay-url]`.
    pub relay_url: Option<String>,
    /// Which account on that relay, when the machine holds more than one. `AmbiguousRelay`'s
    /// refusal says to pick one by its id; this is that discriminator. Not a secret, so a command
    /// line is a fine place for it.
    #[arg(long = "user")]
    pub user_id: Option<String>,
}

/// `cadre accounts list --json` and `cadre accounts upsert`.
///
/// The store side of the desktop app's credentials: the app reads this machine's accounts and writes
/// the one it just enrolled, rather than keeping its own copy in webview `localStorage`. Exposed as a
/// CLI verb group because the desktop shell drives the bundled sidecar instead of linking the daemon
/// or reimplementing the format — see the design spec's C16.
#[derive(Debug, Args)]
pub struct AccountsArgs {
    #[command(subcommand)]
    pub verb: AccountsVerb,
}

#[derive(Debug, clap::Subcommand)]
pub enum AccountsVerb {
    /// Print this machine's accounts. Signed-out ones are omitted unless `--all` is given.
    List {
        #[arg(long)]
        json: bool,
        /// Include signed-out accounts. They stay on disk to hold decryption keys, so a tool that
        /// audits the store needs a way to see them; nothing that asks "who is signed in" does.
        #[arg(long)]
        all: bool,
    },
    /// Create or update one account, reading it as JSON **from stdin**.
    ///
    /// Stdin rather than an argument because the payload carries a secret key, a usk and a recovery
    /// key, and a command line is readable by every process on the machine.
    Upsert,
    /// Write this account's recovery key to a file, for a password manager.
    ///
    /// The file IS the account: anyone holding it can sign in as you on a new device and read your
    /// archives. Written owner-only (0600 on Unix); refuses to overwrite an existing file without
    /// `--force`. The key goes only into the file -- nothing is sent to a relay.
    ExportRecoveryKey {
        /// Where to write the file.
        #[arg(long)]
        out: std::path::PathBuf,
        /// Which relay's account, when this machine holds several.
        #[arg(long = "relay")]
        relay_url: Option<String>,
        /// Which user on that relay. Signed-out accounts are included when a user is named,
        /// because `cadre logout` keeps the key.
        #[arg(long = "user")]
        user_id: Option<String>,
        /// Overwrite `--out` if it already exists.
        #[arg(long)]
        force: bool,
    },
    /// Rung 4 account reset (#996 §4): mint a new recovery root key, revoke all other devices,
    /// de-register machines, and tombstone unopenable encrypted archives.
    ///
    /// Destructive and irreversible for encrypted archives sealed to the lost root. Requires
    /// `--confirm-reset` to run.
    Reset {
        /// Which relay's account, when this machine holds several.
        #[arg(long = "relay")]
        relay_url: Option<String>,
        /// Which user on that relay.
        #[arg(long = "user")]
        user_id: Option<String>,
        /// Required acknowledgement that existing encrypted archives will be permanently tombstoned,
        /// other devices revoked, and machines de-registered.
        #[arg(long = "confirm-reset")]
        confirm_reset: bool,
        /// Also revoke this device instead of keeping it enrolled under the new root.
        #[arg(long = "revoke-this-device")]
        revoke_this_device: bool,
    },
}

/// `cadre pair` — retired, and answered rather than deleted.
///
/// Every argument is swallowed and ignored: `cli.ts:606` returns the refusal *before* it parses
/// anything, so `cadre pair --whatever CODE` gets the same sentence as a bare `cadre pair`.
#[derive(Debug, Args)]
pub struct PairArgs {
    #[arg(trailing_var_arg = true, allow_hyphen_values = true, hide = true)]
    pub rest: Vec<String>,
}

/// `cadre invite [create|list|revoke] [<keyId>]`.
///
/// The verb is a positional rather than a `clap` subcommand so that `cadre invite mint` is refused
/// with `unknown invite verb: mint (expected create, list or revoke)` — the sentence the other CLI
/// prints — instead of `clap`'s. The string flags are `Vec<String>` so a repetition can be refused
/// by hand; see [`crate::verbs::enroll_verb`] for why last-one-wins is wrong for these four.
#[derive(Debug, Args)]
pub struct InviteArgs {
    /// `[verb, keyId]`.
    pub positionals: Vec<String>,
    #[arg(long)]
    pub workspace: Vec<String>,
    #[arg(long)]
    pub role: Vec<String>,
    #[arg(long)]
    pub uses: Vec<String>,
    #[arg(long)]
    pub ttl: Vec<String>,
    #[arg(long)]
    pub name: Vec<String>,
    /// Override the relay recorded in `user.json`.
    #[arg(long)]
    pub url: Vec<String>,
    /// Act as this account -- an id from `cadre accounts list`. Defaults to the active account.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Vec<String>,
    #[arg(long)]
    pub json: bool,
}

/// `cadre machine <verb>`.
///
/// A noun with one verb, deliberately: `add` is the whole feature, and putting it under `machine`
/// leaves the obvious neighbours (`machine list`, `machine remove`) a place to land without
/// re-spelling anything. `cadre bindings` stays where it is — it is the same list under an older
/// name, and renaming a documented verb is a separate change from adding one.
#[derive(Debug, Args)]
pub struct MachineArgs {
    #[command(subcommand)]
    pub verb: MachineVerb,
}

#[derive(Debug, clap::Subcommand)]
pub enum MachineVerb {
    /// Enrol this machine into a workspace, minting the key it needs and spending it here.
    ///
    /// The key never reaches a command line, a file or a screen — see
    /// [`crate::verbs::machine_verb`]. That is what lets the desktop app drive this verb while
    /// `argv.rs` keeps refusing `login`.
    Add(MachineAddArgs),
}

#[derive(Debug, Args)]
pub struct MachineAddArgs {
    /// Which relay. Omitted means the one account this machine has; on a machine with several it
    /// also selects the identity doing the enrolling, as `--url` does elsewhere.
    pub relay_url: Option<String>,
    /// Workspace id or name. Omitted means the single workspace you manage on that relay.
    #[arg(long)]
    pub workspace: Option<String>,
    /// The machine's name on the relay. Defaults to the configured machine name, or this host's.
    #[arg(long)]
    pub name: Option<String>,
    /// Read a workspace auth key from **stdin** and redeem that instead of minting one — the path
    /// for somebody who is only a member, since minting needs owner or admin.
    #[arg(long = "key-stdin")]
    pub key_stdin: bool,
    /// Enrol as this account -- an id from `cadre accounts list`. Defaults to the active account,
    /// or the one account on the named relay.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Option<String>,
    /// Confirm enrolment into a trusted-relay workspace without an interactive prompt (#981).
    #[arg(long = "trust-relay")]
    pub trust_relay: bool,
    #[arg(long)]
    pub json: bool,
}

/// `cadre workspaces [create <name> [--private]]`.
#[derive(Debug, Args)]
pub struct WorkspacesArgs {
    /// `[verb, name]`.
    pub positionals: Vec<String>,
    #[arg(long)]
    pub url: Vec<String>,
    /// Act as this account -- an id from `cadre accounts list`. Defaults to the active account.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Vec<String>,
    /// With `create`: create a private (zero-trust, end-to-end encrypted) workspace (#981).
    #[arg(long)]
    pub private: bool,
    #[arg(long)]
    pub json: bool,
}

/// `cadre spawn` — every flag a free string, checked against a literal list rather than declared
/// to `clap` as a `ValueEnum`. See [`crate::verbs::spawn_verb`] for why the refusal *sentence* is
/// the thing being preserved.
#[derive(Debug, Args)]
pub struct SpawnArgs {
    #[arg(long)]
    pub vendor: Option<String>,
    #[arg(long)]
    pub cwd: Option<String>,
    #[arg(long)]
    pub adapter: Option<String>,
    /// The daemon socket. Ignored by a `--machine` spawn, which goes over the relay.
    #[arg(long)]
    pub url: Option<String>,
    /// Spawn on another machine, through the relay.
    #[arg(long)]
    pub machine: Option<String>,
    /// With `--machine`: which of this machine's accounts to spawn as -- an id from
    /// `cadre accounts list`. Defaults to the active account. Refused without `--machine`, where
    /// no relay is involved.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Option<String>,
    #[arg(long)]
    pub permissions: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    /// Take the turn lease for this run, and report every change to it.
    #[arg(long)]
    pub lock: bool,
    /// Pin the connection to the relay for IP privacy.
    #[arg(long = "relay-only")]
    pub relay_only: bool,
    /// The binding's model and endpoint (design §2), not adapter passthrough.
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub endpoint: Option<String>,
}

/// `cadre attach <sessionId>` — relay-wide, so its `--url` is a relay URL.
#[derive(Debug, Args)]
pub struct AttachArgs {
    pub session_id: Option<String>,
    /// A second positional, which the TypeScript refuses with the usage line rather than with the
    /// parser's own words. Declared so it can be refused *here*, in that sentence.
    #[arg(hide = true)]
    pub extra: Vec<String>,
    #[arg(long)]
    pub url: Option<String>,
    #[arg(long)]
    pub permissions: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    #[arg(long = "relay-only")]
    pub relay_only: bool,
    /// Act as this account -- an id from `cadre accounts list`. Defaults to the active account.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Option<String>,
}

#[derive(Debug, Args)]
pub struct SessionArgs {
    #[command(subcommand)]
    pub verb: SessionVerb,
}

#[derive(Debug, Subcommand)]
pub enum SessionVerb {
    /// Read one conversation history page as JSON.
    History {
        #[command(flatten)]
        target: SessionTargetArgs,
        /// Opaque cursor from the previous page.
        #[arg(long)]
        before: Option<String>,
    },
    /// Send a message and print the daemon's delivery receipt as JSON.
    Send {
        #[command(flatten)]
        target: SessionTargetArgs,
        #[arg(long, allow_hyphen_values = true, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        text: String,
        /// A correlation id to include in the receipt. Not an idempotency key.
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        client_msg_id: Option<String>,
    },
    /// Replay retained events and follow live updates as newline-delimited JSON.
    Watch {
        #[command(flatten)]
        target: SessionTargetArgs,
        /// First numbered live event to include (inclusive, not a history cursor).
        #[arg(long, default_value_t = 0, value_parser = clap::value_parser!(i64).range(0..=9_007_199_254_740_991))]
        from_seq: i64,
    },
}

impl SessionVerb {
    pub(crate) fn target(&self) -> &SessionTargetArgs {
        match self {
            Self::History { target, .. }
            | Self::Send { target, .. }
            | Self::Watch { target, .. } => target,
        }
    }
}

#[derive(Debug, Args)]
pub struct SessionTargetArgs {
    #[arg(value_parser = clap::builder::NonEmptyStringValueParser::new())]
    pub session_id: String,
    /// Target a specific machine via the relay; otherwise use the local daemon.
    #[arg(long, value_name = "MACHINE_ID", value_parser = clap::builder::NonEmptyStringValueParser::new())]
    pub machine: Option<String>,
    /// Relay URL with --machine, local WebSocket URL otherwise.
    #[arg(long)]
    pub url: Option<String>,
    /// Relay account to act as. Defaults to the active account.
    #[arg(long, value_name = "ACCOUNT_ID", requires = "machine")]
    pub account: Option<String>,
    /// State directory for the local daemon or the relay account.
    #[arg(long)]
    pub state_dir: Option<PathBuf>,
    /// Use the relay path only, without attempting a direct peer connection.
    #[arg(long, requires = "machine")]
    pub relay_only: bool,
    /// Deadline for the receipt, history page, or initial watch attachment.
    #[arg(long, default_value_t = 30_000, value_parser = clap::value_parser!(u64).range(1..=300_000))]
    pub timeout_ms: u64,
}

/// `cadre run claude [flags] [-- <claude args>]`.
///
/// `cli_args` is `last = true`: reachable **only** after `--`, which is `cli.ts:494-497`'s split
/// expressed to the parser instead of ahead of it. `allow_hyphen_values` is what lets the wrapped
/// CLI's own `--version` through to it.
#[derive(Debug, Args)]
pub struct RunArgs {
    pub vendor: Option<String>,
    #[arg(hide = true)]
    pub extra: Vec<String>,
    #[arg(long)]
    pub cwd: Option<String>,
    #[arg(long)]
    pub url: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub endpoint: Option<String>,
    #[arg(last = true, allow_hyphen_values = true)]
    pub cli_args: Vec<String>,
}

#[derive(Debug, Args)]
pub struct UpArgs {
    #[arg(long, default_value_t = crate::probe::DEFAULT_DAEMON_PORT)]
    pub port: u16,
    /// Do not adopt conversations started outside CADRE.
    #[arg(long = "no-mirror")]
    pub no_mirror: bool,
    /// The argv spelling of `CADRE_CONFIG_DIR`.
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    /// Declarative plugin profile (`minimal`, `dev`, `game-studio`, `gear-zero`, or a TOML path).
    #[arg(long = "profile", value_name = "PROFILE")]
    pub profile: Option<String>,
}

/// `cadre ps` — relay-wide, so it takes a relay URL rather than a daemon one.
#[derive(Debug, Args)]
pub struct PsArgs {
    /// Override the relay recorded in `user.json`.
    #[arg(long)]
    pub url: Option<String>,
    /// Act as this account -- an id from `cadre accounts list`. Defaults to the active account.
    #[arg(long, value_name = "ACCOUNT_ID")]
    pub account: Option<String>,
    /// Time budget for online machines to connect and answer, after relay discovery.
    #[arg(long, default_value_t = 5_000, value_parser = clap::value_parser!(u64).range(1..=300_000))]
    pub timeout_ms: u64,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Subcommand)]
pub enum DaemonVerb {
    /// Start a daemon that outlives this command.
    ///
    /// Nothing supervises it: if it dies, it stays dead until someone starts another one — unless
    /// login auto-start is enabled.
    Start(StartArgs),
    Stop(StopArgs),
    Restart(RestartArgs),
    /// Report what is (or is not) listening.
    Status(StatusArgs),
    /// Print the daemon's log.
    Logs(LogsArgs),
    /// Turn mirroring of terminal-started conversations on or off, or report the setting.
    Mirror(MirrorArgs),
    /// Register the daemon to start when you log in to this machine.
    Enable(crate::autostart::EnableArgs),
    /// Remove the OS-login registration. A daemon already running keeps running.
    Disable(crate::autostart::DisableArgs),
}

#[derive(Debug, Args)]
pub struct StartArgs {
    #[arg(long)]
    pub port: Option<u16>,
    /// How long to wait for the daemon to answer before reporting `starting`.
    #[arg(long, value_name = "MS")]
    pub wait: Option<u64>,
    #[arg(long = "no-mirror")]
    pub no_mirror: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct StopArgs {
    #[arg(long)]
    pub port: Option<u16>,
    /// How long the graceful `daemon.shutdown` is given before the force fallback.
    #[arg(long, value_name = "MS")]
    pub timeout: Option<u64>,
    /// Skip the graceful path entirely.
    #[arg(long)]
    pub force: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct RestartArgs {
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long, value_name = "MS")]
    pub wait: Option<u64>,
    #[arg(long, value_name = "MS")]
    pub timeout: Option<u64>,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

/// `cadre daemon mirror [on|off] [--state-dir <path>] [--json]`.
///
/// The state is a **free positional** rather than a `ValueEnum` so that `cadre daemon mirror yes` is
/// refused by [`crate::mirror`] with a sentence naming the two words that work, which is the same
/// reason `spawn --vendor` is a `String` here. Omitting it reports the setting and writes nothing.
#[derive(Debug, Args)]
pub struct MirrorArgs {
    /// `on` or `off`. Omitted: report the current setting.
    pub state: Option<String>,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct StatusArgs {
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct LogsArgs {
    #[arg(long, value_name = "N")]
    pub lines: Option<i64>,
    /// Keep printing as the daemon writes.
    #[arg(long)]
    pub follow: bool,
    #[arg(long = "state-dir", value_name = "PATH")]
    pub state_dir: Option<PathBuf>,
    #[arg(long)]
    pub json: bool,
}

impl Command {
    /// `--state-dir`, whichever verb carried it.
    ///
    /// Setting `CADRE_CONFIG_DIR` from it is the whole implementation, exactly as in the
    /// TypeScript: every reader already goes through `default_config_dir()`, so there is nothing to
    /// thread through and no second way for the two to disagree. It exists because an OS-login
    /// entry may have no other channel — Windows Task Scheduler cannot set environment variables.
    #[must_use]
    pub fn state_dir(&self) -> Option<&PathBuf> {
        match self {
            Self::Up(args) => args.state_dir.as_ref(),
            Self::ProviderAccounts(args) => args.state_dir.as_ref(),
            Self::Session(args) => args.verb.target().state_dir.as_ref(),
            // These read the relay or a daemon socket, never a state dir: there is nothing local
            // for them to point at. `login` writes into one, but through `CADRE_CONFIG_DIR` alone
            // — `cli.ts:1088` sets the variable for `up` and `daemon` only.
            Self::Ps(_)
            | Self::Spawn(_)
            | Self::Attach(_)
            | Self::Run(_)
            | Self::Login(_)
            | Self::Logout(_)
            | Self::Pair(_)
            | Self::Invite(_)
            | Self::Workspaces(_)
            // Reads `~/.cadre/bindings/` and nothing else. Grouped with the relay verbs rather than
            // the daemon ones because it takes no `--state-dir`: `CADRE_CONFIG_DIR` is the only way
            // to point it elsewhere, which is what `login` — the thing that writes what this reads —
            // already honours.
            | Self::Bindings
            // Reads and writes `~/.cadre/bindings/` through `CADRE_CONFIG_DIR`, like `login` — the
            // verb it is a one-command shorthand for.
            | Self::Machine(_)
            | Self::Accounts(_)
            // `pack` touches no state dir at all, and `install`/`list` reach a daemon by socket
            // (`--url`) rather than by state directory — the same reason the relay verbs above take
            // none. `CADRE_CONFIG_DIR` remains the channel for anything that has to move.
            | Self::Plugin(_)
            | Self::Sandbox(_) => None,
            Self::Stop(args) => args.state_dir.as_ref(),
            Self::Uninstall(args) => args.state_dir.as_ref(),
            Self::Restart(args) => args.state_dir.as_ref(),
            Self::Daemon { verb } => match verb {
                DaemonVerb::Start(args) => args.state_dir.as_ref(),
                DaemonVerb::Stop(args) => args.state_dir.as_ref(),
                DaemonVerb::Restart(args) => args.state_dir.as_ref(),
                DaemonVerb::Status(args) => args.state_dir.as_ref(),
                DaemonVerb::Logs(args) => args.state_dir.as_ref(),
                DaemonVerb::Mirror(args) => args.state_dir.as_ref(),
                DaemonVerb::Enable(args) => args.state_dir.as_ref(),
                DaemonVerb::Disable(args) => args.state_dir.as_ref(),
            },
        }
    }
}

fn target(state_dir: Option<&PathBuf>, port: Option<u16>) -> DaemonTarget {
    DaemonTarget {
        state_dir: state_dir.cloned(),
        url: None,
        port,
    }
}

/// `cadre daemon stop` and `cadre daemon restart` are **unrestricted** (§7.5): a caller issuing an
/// explicit order may stop a daemon they did not start, including a foreground one.
///
/// This is now the *only* policy, for the app as well as the terminal. The gate this comment used to
/// point at bound the app to authorship, and authorship cannot outlive the app session that earned it,
/// so a daemon the app deliberately outlived became unstoppable from every later app. `StopGate`
/// and `can_stop_daemon` remain for a caller that wants to narrow itself; nothing does today.
fn terminal_order() -> StopGate {
    StopGate {
        observed_nonces: None,
        unrestricted: true,
    }
}

/// Dispatch. Returns the process exit code.
pub async fn run(command: Command) -> u8 {
    if matches!(command, Command::Up(_)) {
        // A detached daemon's stderr goes nowhere; its panics must reach `daemon.log` instead.
        crate::panic_hook::log_panics_to_daemon_log();
    }
    crate::panic_hook::maybe_test_panic();
    match command {
        Command::Up(args) => crate::up::run_up(&args).await,
        Command::Daemon { verb } => match verb {
            DaemonVerb::Start(args) => run_start(&args).await,
            DaemonVerb::Stop(args) => run_stop(&args).await,
            DaemonVerb::Restart(args) => run_restart(&args).await,
            DaemonVerb::Status(args) => run_status(&args).await,
            DaemonVerb::Logs(args) => run_logs(&args).await,
            DaemonVerb::Mirror(args) => crate::mirror::run_mirror(&args),
            DaemonVerb::Enable(args) => crate::autostart::run_enable(&args).await,
            DaemonVerb::Disable(args) => crate::autostart::run_disable(&args).await,
        },
        Command::Ps(args) => {
            crate::verbs::ps_verb::run_ps(
                args.url.as_deref(),
                args.account.as_deref(),
                args.json,
                args.timeout_ms,
            )
            .await
        }
        Command::Spawn(args) => crate::verbs::spawn_verb::run_spawn(&args).await,
        Command::Attach(args) => crate::verbs::attach_verb::run_attach(&args).await,
        Command::Session(args) => crate::verbs::session_verb::run(args.verb).await,
        Command::Run(args) => crate::verbs::run_verb::run_run(&args).await,
        Command::Stop(args) => run_stop(&args).await,
        Command::Restart(args) => run_restart(&args).await,
        Command::Login(args) => crate::verbs::login_verb::run_login(&args).await,
        Command::Logout(args) => {
            crate::verbs::logout_verb::run_logout(
                args.relay_url.as_deref(),
                args.user_id.as_deref(),
            )
            .await
        }
        Command::Pair(_) => crate::verbs::login_verb::run_pair(),
        Command::Invite(args) => crate::verbs::enroll_verb::run_invite(&args).await,
        Command::Workspaces(args) => crate::verbs::enroll_verb::run_workspaces(&args).await,
        Command::Bindings => crate::verbs::enroll_verb::run_bindings(),
        Command::Machine(args) => match &args.verb {
            MachineVerb::Add(add) => crate::verbs::machine_verb::run_machine_add(add).await,
        },
        Command::Accounts(args) => crate::verbs::accounts_verb::run_accounts(&args.verb),
        Command::ProviderAccounts(args) => crate::verbs::provider_accounts_verb::run(&args),
        Command::Plugin(args) => match &args.verb {
            PluginVerb::Pack(pack) => crate::verbs::plugin_verb::run_pack(pack),
            PluginVerb::Publish(publish) => {
                crate::verbs::plugin_publish::run_publish(publish).await
            }
            PluginVerb::Install(install) => crate::verbs::plugin_verb::run_install(install).await,
            PluginVerb::List(list) => crate::verbs::plugin_verb::run_list(list).await,
        },
        Command::Sandbox(args) => run_sandbox(&args),
        Command::Uninstall(args) => crate::uninstall::run_uninstall(&args).await,
    }
}

fn run_sandbox(args: &SandboxArgs) -> u8 {
    configure_sandbox_node();
    match &args.verb {
        SandboxVerb::Status { json } => {
            let status = cadre_process::sandbox::status();
            if *json {
                println!("{}", status.as_json());
            } else {
                println!(
                    "sandbox: {} ({})",
                    if status.ready {
                        "ready"
                    } else {
                        "setup required"
                    },
                    if status.enabled {
                        "enabled"
                    } else {
                        "disabled"
                    }
                );
                if let Some(reason) = status.reason {
                    println!("{reason}");
                }
            }
            EXIT_OK
        }
        SandboxVerb::Setup => match cadre_process::sandbox::install_windows() {
            Ok(()) => EXIT_OK,
            Err(reason) => {
                eprintln!("error: {reason}");
                crate::errors::EXIT_OTHER
            }
        },
        SandboxVerb::Uninstall => match cadre_process::sandbox::uninstall_windows() {
            Ok(()) => EXIT_OK,
            Err(reason) => {
                eprintln!("error: {reason}");
                crate::errors::EXIT_OTHER
            }
        },
    }
}

/// The daemon keeps its Node selection in memory, but sandbox setup/status runs in a fresh CLI
/// process. Resolve the same configured/system/managed runtime before calling the sandbox helper so
/// a desktop install that selected a non-PATH Node does not fall back to an unrelated `node.exe`.
fn configure_sandbox_node() {
    if std::env::var_os(cadre_process::sandbox::NODE_ENV).is_some() {
        return;
    }
    let state_dir = cadred::paths::default_config_dir();
    let store = cadred::node_runtime::NodeRuntimeStore::new(
        &state_dir,
        Arc::new(cadred::http::DaemonHttpTransport::new()),
    );
    if let Some(node) = store.resolve().node {
        std::env::set_var(cadre_process::sandbox::NODE_ENV, node.path);
    }
}

async fn run_status(args: &StatusArgs) -> u8 {
    let status = match control::daemon_status(&StatusOptions {
        target: target(args.state_dir.as_ref(), args.port),
        // Unrestricted is **not** used here: `canStop` exists for a UI deciding whether to offer a
        // Stop button (§10.1), not for this process deciding what it may do. Reporting `true`
        // because a terminal could stop it would make the field useless to its only reader.
        gate: StopGate::default(),
        ..Default::default()
    })
    .await
    {
        Ok(status) => status,
        Err(failure) => return report_failure(&failure, args.json),
    };
    // A `failed` status is a failure, reported through the one shape every verb owes (§7.9) — the
    // TypeScript routes it through `reportDaemonFailure` for the same reason.
    if let Some(failure) = status.as_failure() {
        return report_failure(&failure, args.json);
    }
    // Whether the OS starts a daemon at logon is reported on every status, because it is a fact
    // about the *machine* rather than about the running process — worth reporting even when nothing
    // is listening, which is exactly the case a user enabled auto-start to fix. The TypeScript reads
    // it one line earlier, before the `failed` check, and then discards it on that path; reading it
    // here instead removes a shell-out nothing looks at and changes no output.
    let autostart = crate::autostart::autostart_state(
        &crate::autostart::RealHost::detect(),
        &crate::autostart::AutostartOptions {
            state_dir: args
                .state_dir
                .as_ref()
                .map(|dir| dir.to_string_lossy().into_owned()),
            port: args.port,
            ..Default::default()
        },
    )
    .await;
    // What this box is **enrolled as**, read from `~/.cadre/bindings/` rather than from the running
    // process. Reported on every status for the same reason `autostart` is: it is a fact about the
    // machine, not about the daemon, and it is most needed exactly when nothing is listening. The
    // uplink set on `info.bindings` answers the other question -- what the process is carrying -- and
    // is absent whenever the daemon is not `running`, which is what made the app read a stopped
    // daemon as never enrolled and offer to enrol a box that already had a machine row.
    let configured = crate::verbs::enroll_verb::configured_binding_infos(
        &cadred::paths::read_bindings(&cadred::paths::default_config_dir()),
    );
    if args.json {
        // `{ ...status, autostart, configuredBindings }`, which is the shape `packages/client` parses.
        let mut payload = serde_json::to_value(&status).unwrap_or_default();
        if let Some(object) = payload.as_object_mut() {
            object.insert(
                "autostart".into(),
                serde_json::to_value(&autostart).unwrap_or_default(),
            );
            object.insert(
                "configuredBindings".into(),
                serde_json::to_value(&configured).unwrap_or_default(),
            );
        }
        println!("{}", pretty(&payload));
    } else {
        for line in format_daemon_status(&status) {
            println!("{line}");
        }
        for line in crate::autostart::format_autostart_line(&autostart) {
            println!("{line}");
        }
    }
    EXIT_OK
}

async fn run_start(args: &StartArgs) -> u8 {
    let options = StartOptions {
        target: target(args.state_dir.as_ref(), args.port),
        mirror: args.no_mirror.then_some(false),
        started_by: Some(cadre_protocol::generated::DaemonInfoResultStartedBy::Cli),
        wait_ms: args.wait,
        poll_interval_ms: None,
        info_timeout_ms: None,
    };
    match control::start_daemon_detached(&options).await {
        Ok(result) => {
            emit_status(&result.status, args.json);
            EXIT_OK
        }
        Err(failure) => report_failure(&failure, args.json),
    }
}

async fn run_stop(args: &StopArgs) -> u8 {
    let result = control::stop_daemon(&StopOptions {
        target: target(args.state_dir.as_ref(), args.port),
        timeout_ms: args.timeout,
        force: args.force,
        gate: terminal_order(),
        info_timeout_ms: None,
    })
    .await;
    match result {
        Ok(result) => {
            if args.json {
                println!("{}", pretty(&result));
            } else if result.stopped {
                println!(
                    "stopped the daemon (pid {}, {})",
                    result
                        .pid
                        .map_or_else(|| "unknown".to_string(), |pid| pid.to_string()),
                    serde_json::to_value(result.method)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_string))
                        .unwrap_or_default()
                );
            } else {
                println!("no daemon is running");
            }
            EXIT_OK
        }
        Err(failure) => report_failure(&failure, args.json),
    }
}

async fn run_restart(args: &RestartArgs) -> u8 {
    let options = RestartOptions {
        start: StartOptions {
            target: target(args.state_dir.as_ref(), args.port),
            mirror: None,
            started_by: Some(cadre_protocol::generated::DaemonInfoResultStartedBy::Cli),
            wait_ms: args.wait,
            poll_interval_ms: None,
            info_timeout_ms: None,
        },
        timeout_ms: args.timeout,
        gate: terminal_order(),
        force: false,
    };
    match control::restart_daemon(&options).await {
        Ok(result) => {
            emit_status(&result.status, args.json);
            EXIT_OK
        }
        Err(failure) => report_failure(&failure, args.json),
    }
}

async fn run_logs(args: &LogsArgs) -> u8 {
    let resolved = match control::resolve_target(&target(args.state_dir.as_ref(), None)) {
        Ok(resolved) => resolved,
        Err(message) => return report_failure(&Failure::unknown(message), args.json),
    };
    let (file, lines) = control::read_daemon_logs(
        &resolved.state_dir,
        Some(args.lines.unwrap_or(DEFAULT_LOG_LINES)),
    );
    if args.json {
        println!(
            "{}",
            pretty(&serde_json::json!({ "file": file, "lines": lines }))
        );
    } else {
        for line in lines {
            println!("{line}");
        }
    }
    if !args.follow {
        return EXIT_OK;
    }
    // `--follow` ends on the signal, not on a condition: the log is a stream. `Ok(())` rather than
    // a wildcard, because `ctrl_c()` resolves `Err` when the handler cannot be *installed*, and
    // treating that as a keypress would exit immediately and silently.
    tokio::select! {
        () = control::follow_daemon_logs(&resolved.state_dir, |line| println!("{line}")) => {}
        Ok(()) = tokio::signal::ctrl_c() => {}
    }
    EXIT_OK
}

fn emit_status(status: &DaemonStatus, json: bool) {
    if json {
        println!("{}", pretty(status));
        return;
    }
    for line in format_daemon_status(status) {
        println!("{line}");
    }
}

/// The one failure shape every verb owes (§7.9), on **stderr**, with the documented exit code.
pub(crate) fn report_failure(failure: &Failure, json: bool) -> u8 {
    if json {
        eprintln!("{}", pretty(&failure.to_json()));
        return failure.exit_code;
    }
    eprintln!("error: {}", failure.message);
    if !failure.hint.is_empty() {
        eprintln!("hint: {}", failure.hint);
    }
    // `conflict` is not printed separately: the offender is already interpolated into the message,
    // and it stays in the `--json` payload as the structured escape a UI needs (§10.1).
    if let Some(tail) = failure.log_tail.as_ref().filter(|tail| !tail.is_empty()) {
        eprintln!(
            "last {} log line{}:",
            tail.len(),
            if tail.len() == 1 { "" } else { "s" }
        );
        for line in tail {
            eprintln!("  {line}");
        }
    }
    failure.exit_code
}

/// Two-space JSON, matching `JSON.stringify(x, null, 2)` — the shape the desktop app parses.
fn pretty<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|err| format!("{{\"error\":\"{err}\"}}"))
}

#[cfg(test)]
mod tests {

    /// The verb is wired into clap at all. Every other assertion about `cadre bindings` is on its
    /// formatter, which would keep passing with the subcommand deleted — and a subcommand that does
    /// not parse is exactly the failure this whole change is fixing. (Raised by an independent
    /// review.)
    #[test]
    fn bindings_parses_as_its_own_verb_and_takes_no_arguments() {
        let Command::Bindings = Cli::try_parse_from(["cadre", "bindings"])
            .expect("parses")
            .command
        else {
            panic!("`cadre bindings` must parse as Command::Bindings");
        };
        assert!(
            Cli::try_parse_from(["cadre", "bindings", "extra"]).is_err(),
            "it takes no positional argument"
        );
    }

    use super::*;
    use clap::CommandFactory as _;

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        Cli::try_parse_from(std::iter::once("cadre").chain(args.iter().copied()))
    }

    #[test]
    fn the_grammar_itself_is_well_formed() {
        // clap's own assertions: duplicate long flags, a subcommand with no name, an argument that
        // both takes a value and is a flag. They are debug-only, so without this they fire on a
        // user's first run instead of here.
        Cli::command().debug_assert();
    }

    #[test]
    fn sandbox_uninstall_parses_and_rejects_extra_arguments() {
        let Command::Sandbox(SandboxArgs {
            verb: SandboxVerb::Uninstall,
        }) = parse(&["sandbox", "uninstall"]).expect("uninstall").command
        else {
            panic!("not sandbox uninstall");
        };
        for arg in ["--force", "--json", "C:\\evil.exe", "; whoami"] {
            assert!(parse(&["sandbox", "uninstall", arg]).is_err());
        }
    }

    #[test]
    fn the_six_nested_daemon_verbs_still_parse_because_the_gui_speaks_only_those() {
        // `packages/client/src-tauri/src/argv.rs` allowlists exactly these six and rejects bare
        // verbs. This test is the other half of that boundary: the allowlist is only meaningful if
        // what it lets through still exists here.
        for verb in ["start", "stop", "restart", "status", "logs", "mirror"] {
            assert!(parse(&["daemon", verb]).is_ok(), "daemon {verb}");
            assert!(
                parse(&["daemon", verb, "--json"]).is_ok(),
                "daemon {verb} --json"
            );
        }
    }

    #[test]
    fn the_exact_argv_the_gui_sends_is_accepted() {
        // Copied from `argv.rs`'s own acceptance tests, so the two cannot drift apart silently.
        assert!(parse(&["daemon", "start", "--port", "7878", "--wait", "15000", "--json"]).is_ok());
        assert!(parse(&["daemon", "stop", "--timeout", "10000", "--force", "--json"]).is_ok());
        assert!(parse(&["daemon", "logs", "--lines", "200", "--json"]).is_ok());
        assert!(parse(&["daemon", "start", "--no-mirror"]).is_ok());
        assert!(parse(&["daemon", "status"]).is_ok());
        assert!(parse(&["daemon", "mirror", "off", "--json"]).is_ok());
        assert!(parse(&["daemon", "mirror", "--json"]).is_ok());
    }

    /// The mirror switch, in the three shapes the GUI and a terminal send. The bare form is a
    /// **read**, which is what makes the toggle able to render the current setting before it is
    /// touched.
    #[test]
    fn the_mirror_verb_takes_on_off_or_nothing_at_all() {
        let read = parse(&["daemon", "mirror", "--json"]).expect("read");
        let Command::Daemon {
            verb: DaemonVerb::Mirror(args),
        } = read.command
        else {
            panic!("not daemon mirror")
        };
        assert_eq!(args.state, None, "a bare mirror reports rather than writes");
        assert!(args.json);

        for (argv, expected) in [
            (["daemon", "mirror", "on"], "on"),
            (["daemon", "mirror", "off"], "off"),
        ] {
            let Command::Daemon {
                verb: DaemonVerb::Mirror(args),
            } = parse(&argv).expect("write").command
            else {
                panic!("not daemon mirror")
            };
            assert_eq!(args.state.as_deref(), Some(expected));
        }

        // An unknown state parses so `crate::mirror` can name the two words that work; `clap` would
        // have said "unexpected argument".
        let Command::Daemon {
            verb: DaemonVerb::Mirror(bogus),
        } = parse(&["daemon", "mirror", "yes"]).expect("bogus").command
        else {
            panic!("not daemon mirror")
        };
        assert_eq!(bogus.state.as_deref(), Some("yes"));

        // A flag that means nothing here is still an error, as it is for every other daemon verb.
        assert!(parse(&["daemon", "mirror", "--no-mirror"]).is_err());
        assert!(parse(&["daemon", "mirror", "--port", "7878"]).is_err());
    }

    #[test]
    fn the_new_top_level_aliases_exist_and_do_not_replace_the_nested_forms() {
        assert!(matches!(
            parse(&["stop"]).expect("stop").command,
            Command::Stop(_)
        ));
        assert!(matches!(
            parse(&["restart"]).expect("restart").command,
            Command::Restart(_)
        ));
        assert!(matches!(
            parse(&["daemon", "stop"]).expect("daemon stop").command,
            Command::Daemon {
                verb: DaemonVerb::Stop(_)
            }
        ));
    }

    #[test]
    fn up_defaults_to_port_7878_with_mirroring_on() {
        let Command::Up(args) = parse(&["up"]).expect("up").command else {
            panic!("not up")
        };
        assert_eq!(args.port, crate::probe::DEFAULT_DAEMON_PORT);
        assert!(
            !args.no_mirror,
            "mirroring is on by default, as it is in the TypeScript"
        );
        assert!(args.state_dir.is_none());
    }

    #[test]
    fn state_dir_is_accepted_by_up_and_by_the_daemon_verbs() {
        // The Windows login task runs `daemon start` and cannot carry environment variables, so
        // argv is the only channel it has to pin a state directory.
        let up = parse(&["up", "--state-dir", "/srv/cadre", "--port", "7900"]).expect("up");
        assert_eq!(up.command.state_dir(), Some(&PathBuf::from("/srv/cadre")));
        let start = parse(&[
            "daemon",
            "start",
            "--state-dir",
            "/srv/cadre",
            "--wait",
            "3000",
        ])
        .expect("daemon start");
        assert_eq!(
            start.command.state_dir(),
            Some(&PathBuf::from("/srv/cadre"))
        );
        let logs = parse(&["daemon", "logs", "--state-dir", "/srv/cadre"]).expect("daemon logs");
        assert_eq!(logs.command.state_dir(), Some(&PathBuf::from("/srv/cadre")));
    }

    #[test]
    fn an_unknown_verb_or_flag_is_refused_rather_than_ignored() {
        assert!(
            parse(&["daemon"]).is_err(),
            "`daemon` alone needs a subcommand"
        );
        assert!(parse(&["daemon", "frobnicate"]).is_err());
        assert!(parse(&["daemon", "status", "--nope"]).is_err());
        assert!(parse(&[]).is_err());
        // A mistyped `--no-mirrors` silently dropped would start a daemon doing the opposite of
        // what was asked.
        assert!(parse(&["up", "--no-mirrors"]).is_err());
        assert!(parse(&["up", "--port"]).is_err());
        assert!(parse(&["up", "--port", "not-a-number"]).is_err());
    }

    #[test]
    fn a_flag_that_means_nothing_to_the_verb_is_an_error_rather_than_a_no_op() {
        // Stricter than `parseArgs`, and the same table `argv.rs` enforces: accepting
        // `daemon status --force` teaches a caller that it does something.
        assert!(parse(&["daemon", "status", "--force"]).is_err());
        assert!(parse(&["daemon", "logs", "--port", "7878"]).is_err());
        assert!(parse(&["daemon", "stop", "--no-mirror"]).is_err());
    }

    /// `cli.test.ts`: "parses run, keeping the wrapped CLI's own flags out of its own parse".
    ///
    /// The TypeScript cuts the argv at the first `--` *before* `parseArgs` sees it; `clap`'s
    /// `last = true` is the same rule stated to the parser. What matters is the consequence:
    /// `--model` on the left of the separator is the binding's and on the right is passthrough,
    /// and the same spelling must not collapse into one meaning.
    #[test]
    fn the_separator_keeps_the_wrapped_clis_flags_out_of_this_commands_parse() {
        let Command::Run(bare) = parse(&["run", "claude"]).expect("run claude").command else {
            panic!("not run")
        };
        assert_eq!(bare.vendor.as_deref(), Some("claude"));
        assert!(bare.cli_args.is_empty());
        assert!(bare.extra.is_empty());

        let Command::Run(split) = parse(&[
            "run",
            "claude",
            "--cwd",
            "/w",
            "--model",
            "opus",
            "--url",
            "ws://h:1",
            "--",
            "--model",
            "sonnet",
            "--dangerously-skip-permissions",
        ])
        .expect("run with a passthrough")
        .command
        else {
            panic!("not run")
        };
        assert_eq!(split.cwd.as_deref(), Some("/w"));
        assert_eq!(split.url.as_deref(), Some("ws://h:1"));
        assert_eq!(split.model.as_deref(), Some("opus"), "the binding's model");
        assert_eq!(
            split.cli_args,
            vec!["--model", "sonnet", "--dangerously-skip-permissions"],
            "and claude's, untouched"
        );
    }

    /// `cli.test.ts`: "leaves a wrapped CLI's own --version alone".
    ///
    /// `cadre run claude -- --version` asks *claude* for its version. Matching the flag anywhere
    /// in argv instead of in the subcommand slot would answer for CADRE and never launch anything
    /// — and `clap` has a real `--version` on the root command, so this is not hypothetical.
    #[test]
    fn a_wrapped_clis_own_version_flag_is_not_this_binarys() {
        let Command::Run(args) = parse(&["run", "claude", "--", "--version"])
            .expect("run -- --version")
            .command
        else {
            panic!("not run")
        };
        assert_eq!(args.vendor.as_deref(), Some("claude"));
        assert_eq!(args.cli_args, vec!["--version"]);
        // ...while `cadre --version` still answers for CADRE.
        assert!(matches!(
            parse(&["--version"]).expect_err("version exits").kind(),
            clap::error::ErrorKind::DisplayVersion
        ));
    }

    /// A second positional reaches the verb rather than `clap`'s "unexpected argument", because
    /// the TypeScript answers it with a sentence that names where the flags go
    /// (`cli.ts:508`) and `clap`'s own words do not.
    #[test]
    fn a_stray_positional_reaches_the_verb_so_it_can_answer_in_the_typescripts_words() {
        let Command::Run(args) = parse(&["run", "claude", "extra"]).expect("extra").command else {
            panic!("not run")
        };
        assert_eq!(args.extra, vec!["extra"]);

        let Command::Attach(args) = parse(&["attach", "s-1", "extra"]).expect("extra").command
        else {
            panic!("not attach")
        };
        assert_eq!(args.session_id.as_deref(), Some("s-1"));
        assert_eq!(args.extra, vec!["extra"]);
    }

    /// `cli.test.ts`: "parses spawn with defaults and flags", "parses the binding's model and
    /// endpoint, and omits them when unset", and "parses --relay-only for relay-mode spawns".
    ///
    /// `--adapter` deliberately carries an id **no daemon registers**: the parser passes it through
    /// verbatim and the *daemon* decides, answering `no adapter for vendor codex (id …)` when it
    /// cannot resolve one. An id validated here would move that refusal into the wrong process. It
    /// used to be `codex-sdk`, which was a real driver when the test was written and is now retired.
    #[test]
    fn spawn_carries_every_flag_the_typescript_parses_and_defaults_the_rest() {
        let Command::Spawn(args) = parse(&[
            "spawn",
            "--vendor",
            "codex",
            "--adapter",
            "no-such-adapter",
            "--permissions",
            "allow",
            "--url",
            "ws://h:1",
        ])
        .expect("spawn")
        .command
        else {
            panic!("not spawn")
        };
        assert_eq!(args.vendor.as_deref(), Some("codex"));
        assert_eq!(args.adapter.as_deref(), Some("no-such-adapter"));
        assert_eq!(args.permissions.as_deref(), Some("allow"));
        assert_eq!(args.url.as_deref(), Some("ws://h:1"));
        assert!(!args.lock);
        assert!(!args.relay_only);
        assert_eq!(
            args.model, None,
            "absent rather than a default the daemon would record"
        );

        let Command::Spawn(binding) = parse(&[
            "spawn",
            "--vendor",
            "claude",
            "--model",
            "opus",
            "--endpoint",
            "https://p.test",
        ])
        .expect("spawn")
        .command
        else {
            panic!("not spawn")
        };
        assert_eq!(binding.model.as_deref(), Some("opus"));
        assert_eq!(binding.endpoint.as_deref(), Some("https://p.test"));

        let Command::Spawn(relay) = parse(&[
            "spawn",
            "--vendor",
            "claude",
            "--machine",
            "m-1",
            "--relay-only",
        ])
        .expect("spawn")
        .command
        else {
            panic!("not spawn")
        };
        assert_eq!(relay.machine.as_deref(), Some("m-1"));
        assert!(relay.relay_only);
    }

    /// `cli.test.ts`: "parses attach with options and errors without a session id".
    #[test]
    fn attach_carries_its_five_options_and_leaves_a_missing_id_to_the_verb() {
        let Command::Attach(args) = parse(&[
            "attach",
            "s-1",
            "--url",
            "http://relay.test",
            "--permissions",
            "deny",
            "--relay-only",
            "--name",
            "Alice",
        ])
        .expect("attach")
        .command
        else {
            panic!("not attach")
        };
        assert_eq!(args.session_id.as_deref(), Some("s-1"));
        assert_eq!(args.url.as_deref(), Some("http://relay.test"));
        assert_eq!(args.permissions.as_deref(), Some("deny"));
        assert!(args.relay_only);
        assert_eq!(args.name.as_deref(), Some("Alice"));

        // A missing session id parses and is refused by the verb, in the usage sentence the
        // TypeScript prints. `clap` would have said "the following required arguments were not
        // provided", which is a different message for the same mistake.
        let Command::Attach(bare) = parse(&["attach"]).expect("bare attach").command else {
            panic!("not attach")
        };
        assert_eq!(bare.session_id, None);
    }

    /// An invalid `--vendor` or `--permissions` must reach the verb, not `clap`. This is the
    /// third trap the port's notes name, asserted rather than described: a `ValueEnum` here would
    /// make `cadre spawn --vendor gemini` refuse with a different sentence than the other CLI.
    #[test]
    fn a_bad_enum_like_value_parses_so_the_verb_can_refuse_it_in_the_typescripts_words() {
        assert!(parse(&["spawn", "--vendor", "gemini"]).is_ok());
        assert!(parse(&["spawn", "--vendor", "claude", "--permissions", "maybe"]).is_ok());
        assert!(parse(&["attach", "s-1", "--permissions", "maybe"]).is_ok());
        assert!(parse(&["run", "codex"]).is_ok());
    }

    /// `cli.test.ts`: the two `login` shapes, and the retired `<code>` positional that has to
    /// reach the verb so it can be answered rather than refused by `clap`.
    #[test]
    fn login_carries_both_positionals_and_its_three_flags() {
        let Command::Login(device) = parse(&["login", "http://relay.test", "--name", "Yihao"])
            .expect("login")
            .command
        else {
            panic!("not login")
        };
        assert_eq!(device.positionals, vec!["http://relay.test"]);
        assert_eq!(device.name.as_deref(), Some("Yihao"));
        assert_eq!(device.key, None);
        assert!(!device.machine_only);

        let Command::Login(key) = parse(&[
            "login",
            "http://relay.test",
            "--key",
            "K1",
            "--name",
            "dev-box",
            "--machine-only",
        ])
        .expect("login --key")
        .command
        else {
            panic!("not login")
        };
        assert_eq!(key.key.as_deref(), Some("K1"));
        assert!(key.machine_only);

        // The retired form parses, so the verb can print the sentence naming its two replacements.
        let Command::Login(retired) = parse(&["login", "http://relay.test", "CODE"])
            .expect("retired")
            .command
        else {
            panic!("not login")
        };
        assert_eq!(retired.positionals, vec!["http://relay.test", "CODE"]);

        // ...and so does a bare `cadre login`, which is refused with a usage line rather than
        // `clap`'s "required arguments were not provided".
        let Command::Login(bare) = parse(&["login"]).expect("bare login").command else {
            panic!("not login")
        };
        assert!(bare.positionals.is_empty());
    }

    /// `cadre pair` swallows everything, because `cli.ts:606` refuses before it parses anything.
    #[test]
    fn the_retired_pair_verb_accepts_whatever_it_is_given() {
        for argv in [
            vec!["pair"],
            vec!["pair", "CODE"],
            vec!["pair", "http://relay.test", "CODE"],
            vec!["pair", "--anything", "-x"],
        ] {
            assert!(
                matches!(parse(&argv).expect("pair").command, Command::Pair(_)),
                "{argv:?}"
            );
        }
    }

    /// The invite flags are `Vec<String>` so that a repetition survives to be refused by name;
    /// `clap`'s `Option<String>` would have silently kept the last one.
    #[test]
    fn a_repeated_invite_flag_reaches_the_verb_as_two_values_rather_than_one() {
        let Command::Invite(args) = parse(&["invite", "--role", "member", "--role", "admin"])
            .expect("repeated")
            .command
        else {
            panic!("not invite")
        };
        assert_eq!(args.role, vec!["member", "admin"]);
    }

    /// `cadre invite [create|list|revoke]` — the verb is a positional so the refusal for an
    /// unknown one is the TypeScript's sentence rather than `clap`'s.
    #[test]
    fn invite_carries_its_verb_and_key_id_as_positionals() {
        let Command::Invite(mint) = parse(&[
            "invite",
            "--workspace",
            "Ops",
            "--role",
            "admin",
            "--uses",
            "5",
            "--ttl",
            "2h",
            "--name",
            "bob",
            "--url",
            "http://other.test",
            "--json",
        ])
        .expect("mint")
        .command
        else {
            panic!("not invite")
        };
        assert!(mint.positionals.is_empty(), "the default verb is create");
        assert_eq!(mint.workspace, vec!["Ops"]);
        assert_eq!(mint.ttl, vec!["2h"]);
        assert!(mint.json);

        let Command::Invite(revoke) = parse(&["invite", "revoke", "k-1"]).expect("revoke").command
        else {
            panic!("not invite")
        };
        assert_eq!(revoke.positionals, vec!["revoke", "k-1"]);

        // An unknown verb parses here and is refused by the verb body, by name.
        let Command::Invite(unknown) = parse(&["invite", "mint"]).expect("unknown").command else {
            panic!("not invite")
        };
        assert_eq!(unknown.positionals, vec!["mint"]);
    }

    #[test]
    fn workspaces_defaults_to_a_listing_and_carries_create_as_a_positional() {
        let Command::Workspaces(list) = parse(&["workspaces", "--json"]).expect("list").command
        else {
            panic!("not workspaces")
        };
        assert!(list.positionals.is_empty());
        assert!(list.json);

        let Command::Workspaces(create) =
            parse(&["workspaces", "create", "Dev", "--url", "http://other.test"])
                .expect("create")
                .command
        else {
            panic!("not workspaces")
        };
        assert_eq!(create.positionals, vec!["create", "Dev"]);
        assert_eq!(create.url, vec!["http://other.test"]);
    }

    /// None of the four auth verbs takes `--state-dir`: `cli.ts:1088` sets `CADRE_CONFIG_DIR` for
    /// `up` and `daemon` only, and the environment variable remains the sole channel for the rest.
    #[test]
    fn the_auth_verbs_have_no_state_dir_of_their_own() {
        for argv in [
            vec!["login", "http://relay.test"],
            vec!["invite"],
            vec!["workspaces"],
            vec!["pair"],
        ] {
            assert_eq!(
                parse(&argv).expect("parse").command.state_dir(),
                None,
                "{argv:?}"
            );
        }
        assert!(parse(&["invite", "--state-dir", "/srv/cadre"]).is_err());
    }

    /// What `cadre --version` **prints**, asserted through `clap` rather than on the string handed
    /// to it.
    ///
    /// `render_version` is the same call the flag takes, and it prepends the command's name — so a
    /// version value that names the product itself renders `cadre cadre 0.1.0 …`. Asserting on
    /// [`version_line`] alone could not see that; this is the line a bug report quotes, so the test
    /// reads it the way a user does.
    #[test]
    fn the_version_line_names_the_build_the_protocol_and_the_runtime() {
        use clap::CommandFactory;
        let line = Cli::command().render_version();
        assert_eq!(line, format!("cadre {}\n", version_line()));
        // Pinned to the constants rather than only to the function: `version_line` compared with
        // itself would pass with its fields in any order.
        assert!(
            line.starts_with(&format!("cadre {} (", cadred::CADRE_VERSION)),
            "{line}"
        );
        assert!(
            line.ends_with(&format!(
                "protocol {}, {} native)\n",
                cadre_transport::PROTOCOL_VERSION,
                std::env::consts::OS
            )),
            "{line}"
        );
        // **The commit, when the build has one** (#742). This test runs from a checkout, so
        // `build.rs` found one; a line without it would send a bug report back to guessing which
        // of the builds sharing a version number the reporter ran.
        // This does make `cargo test` fail in a tree with no `.git` (a source tarball); the
        // release and CI build from checkouts, and a silent pass there is the worse failure.
        assert!(
            !cadred::CADRE_BUILD_COMMIT.is_empty(),
            "built outside a checkout?"
        );
        assert!(
            line.contains(&format!(
                "(commit {}, protocol ",
                cadred::CADRE_BUILD_COMMIT
            )),
            "the source commit is missing: {line}"
        );
        // The product name once. `clap` supplies it; a `version` value that repeats it prints
        // `cadre cadre 0.1.0 …`, which is what this binary did until the value was trimmed to the
        // three facts after the name.
        assert!(
            !line.starts_with("cadre cadre"),
            "the product is named twice: {line}"
        );
        // **A build, not the placeholder** (#179). Deleting `packages/cli` took the version's third
        // declaration with it, and this workspace's unset `0.0.0` became what `cadre --version`
        // printed — so every bug report quoted the same non-answer. That the number *matches* the
        // app's is `packages/client/src-tauri/src/paths.rs`'s guard, which is the only place that
        // can read both files; what belongs here is that the binary names a build at all.
        assert!(
            !line.starts_with("cadre 0.0.0 "),
            "the product version is unset: {line}"
        );
        // Never "node": there is none under this binary, and naming one would send a reporter to
        // an installation that is not involved.
        assert!(!line.contains("node"), "{line}");
    }

    /// Both shapes of the line, pinned as literal text: with a commit, and — for a build from a
    /// source tarball — without one, where it must say nothing rather than `commit unknown`.
    #[test]
    fn the_version_line_names_the_commit_only_when_there_is_one() {
        assert_eq!(
            super::render_version_line("0.2.16", "7f36cdaf", "0.1.0", "macos"),
            "0.2.16 (commit 7f36cdaf, protocol 0.1.0, macos native)"
        );
        assert_eq!(
            super::render_version_line("0.2.16", "", "0.1.0", "macos"),
            "0.2.16 (protocol 0.1.0, macos native)"
        );
    }
}
