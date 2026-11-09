//! `packages/protocol/src/binding.ts`, hand-ported — the second thing in this crate that does
//! not come from the artifact, and the first that is a *security* fence.
//!
//! # Why this is hand-written when everything else is generated
//!
//! [`crate::legacy`] states the general form of this argument: a rule the artifact cannot
//! express has to be ported or skipped, and skipping is only honest when nothing depends on it.
//! Here the reason is narrower and sharper. `binding.ts` holds two kinds of thing:
//!
//! - **schemas** — `SpawnArgs`, `BindingSpec`, `RebindTarget`, `McpServerConfig`,
//!   `MachineCapability`, `RebindTier`, `BindingChangedData`. Those *are* in the artifact, and
//!   [`crate::generated`] already carries them. Nothing here redefines one; every function
//!   below takes the generated type.
//! - **arithmetic and tables** — tier ordering, the per-vendor mode table, the reserved-flag
//!   namespace, the endpoint-variable mapping, the redaction rule. A JSON Schema describes the
//!   *shape* of a message and has no place to put "`-r<uuid>` is `--resume`", so none of it
//!   survived the emit and none of it could have.
//!
//! The consequence was measured rather than assumed: `cadre-daemon`'s `lib.rs` recorded that
//! its `session.spawn` did not refuse a smuggled `--session-id`, because the function that
//! decides that lives here and this file did not exist. A generated-types-only protocol crate
//! is not a protocol crate for a daemon; it is a parser.
//!
//! # What the port costs
//!
//! The same thing [`crate::legacy`] costs, with a worse failure mode. This is a second
//! implementation of a rule whose source of truth is TypeScript, and nothing mechanical keeps
//! the two in step — but where a drifted legacy transform reports the wrong session state, a
//! drifted flag table lets a caller repoint a conversation or displace an approval hook.
//!
//! Three things hold it honest, and none of them is "we were careful":
//!
//! 1. The tests below are a transcription of `packages/protocol/src/binding.test.ts`, case for
//!    case, including the ones that exist because a real CLI was probed (`-r<uuid>`, `-pc`,
//!    `-dc`, `-wcache`, `claude -- --version`).
//! 2. The tables that *can* be checked against the artifact are checked against it at test time
//!    — `VENDORS` and the mode table are cross-read from `protocol.schema.json`'s own `Vendor`
//!    and `SessionMode` enums, so a vendor added in zod cannot be silently missing here.
//! 3. The wire spellings used to build refusal sentences are cross-checked against the
//!    generated types' own serde renames, so a vendor rename cannot leave a stale literal in a
//!    message.
//!
//! What none of that covers is a flag added to `RESERVED_CLI_FLAGS` in TypeScript and not here.
//! That is the same exposure `schema/README.md` records for every hand-maintained pair, and it
//! is stated rather than mitigated.

use std::borrow::Cow;
use std::collections::BTreeMap;

use serde_json::Value;

use crate::generated::{
    BindingSpec, MachineCapability, McpServerConfig, PermissionMode, RebindTarget, RebindTier,
    SessionMode, Vendor,
};

/// A spawn's untyped `args`, as it arrives from the wire.
///
/// The daemon passes `SpawnArgs::extra` — the `.passthrough()` overflow — because the two keys
/// this module judges (`cliArgs`, `persistSession`) are unmodelled and land there. Spelled as a
/// map rather than as `SpawnArgs` so a rebind can pass the *stored* args it relaunches, which
/// are already a plain record by then; `reserved_keys_are_never_modelled_fields` is the fence
/// that keeps the two readings equivalent.
pub type ArgsRecord = BTreeMap<String, Value>;

// ------------------------------------------------------------------- vendors

/// Every vendor, in one list, because three derivations below are filters over it.
///
/// Hand-written and double-fenced: [`vendor_modes`] matches exhaustively, so adding a `Vendor`
/// variant stops the crate compiling until it has modes, and `vendors_match_the_artifact`
/// asserts this array against the artifact's own `Vendor` enum, so a vendor added in zod cannot
/// be missing here either.
pub const VENDORS: [Vendor; 3] = [Vendor::Claude, Vendor::Codex, Vendor::Gemini];

/// The vendor's spelling on the wire.
///
/// A `match` rather than `serde_json::to_value(..)` because these are formatted into refusal
/// sentences on a path that must not allocate a `Value` to say "claude" — and
/// `wire_names_agree_with_serde` asserts the two agree, so the shortcut cannot drift from the
/// rename attributes in [`crate::generated`].
#[must_use]
pub fn vendor_wire_name(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "claude",
        Vendor::Codex => "codex",
        Vendor::Gemini => "gemini",
    }
}

/// The mode's spelling on the wire. See [`vendor_wire_name`].
#[must_use]
pub fn mode_wire_name(mode: SessionMode) -> &'static str {
    match mode {
        SessionMode::Sdk => "sdk",
        SessionMode::Pty => "pty",
        SessionMode::Acp => "acp",
    }
}

/// The vendor's name as a person reads it, for the human half of a refusal.
///
/// The provider descriptor's `product_name` (`crate::providers`).
fn vendor_label(vendor: Vendor) -> &'static str {
    crate::providers::descriptor(vendor).product_name
}

/// Does this advertisement say the machine can run `vendor` in `mode`?
///
/// `None` is **"not advertised"**, never "none", and that distinction is the whole compatibility
/// contract: an older daemon sends no `adapters` at all, and a client that read the silence as
/// "this machine can execute nothing" would hide every session on it. Absent is unknown, so
/// `false` — the caller falls back to whatever it assumed before the field existed. A
/// present-but-empty slice is a real statement and also answers `false`.
#[must_use]
pub fn advertises_mode(
    adapters: Option<&[MachineCapability]>,
    vendor: Vendor,
    mode: SessionMode,
) -> bool {
    adapters.is_some_and(|entries| {
        entries
            .iter()
            .any(|entry| entry.vendor == vendor && entry.mode == mode)
    })
}

/// Which modes CADRE has an adapter for **at all**, per vendor — the *product* half of the
/// question [`advertises_mode`] answers the *per-machine* half of.
///
/// The two are not interchangeable and the difference is the whole reason this exists. "This
/// daemon registered no pty adapter" is a property of one install and another machine may not
/// share it; "CADRE ships no codex pty adapter" is true of every machine there will ever be
/// until one is written, and a refusal that cannot tell the reader which of those it is has told
/// them nothing they can act on.
///
/// **Codex has no `pty` entry, and that is a recorded boundary rather than a gap in this table**
/// (design §5.3, measured against `codex-cli 0.147.0`). A PTY wrapper needs the native session
/// id *before* the first byte so the daemon can claim the transcript it is about to write;
/// `claude` hands that over with `--session-id` and Codex offers no equivalent for an
/// interactive TUI.
///
/// **`pty` now appears for no vendor either, and that is a gate rather than a boundary** (ACP
/// alignment design D9). The `pty` adapter holds the buggiest logic in the tree — the
/// paste-versus-submit timing heuristic, and an approval hook that fails *open* — so Preview
/// ships without it. `crates/cadre-adapter/src/pty/` is retained rather than deleted, and
/// re-enabling the mode is this one match arm; that is precisely why the gate lives here rather
/// than in a `#[cfg]` or a deletion. [`mode_refusal`] says "gated for Preview" for that reason.
///
/// `gemini` runs in `acp` and nothing else (D11). There is no `sdk` row for it because `sdk`
/// names *the vendor's own Agent SDK driven as a subprocess*, which CADRE does not do for
/// Gemini — the ACP client adapter speaks JSON-RPC to `gemini --acp` instead.
///
/// **Derived from the provider descriptor** (`crate::providers`): the modes of each provider's
/// *enabled* session drivers. D9's gate is therefore the `enabled: false` on Claude's
/// `claude-pty` driver, in the same table as the TypeScript's.
#[must_use]
pub fn vendor_modes(vendor: Vendor) -> Vec<SessionMode> {
    crate::providers::descriptor(vendor).modes()
}

/// Does CADRE have an adapter for this `(vendor, mode)` anywhere? See [`vendor_modes`].
#[must_use]
pub fn vendor_can_run_mode(vendor: Vendor, mode: SessionMode) -> bool {
    vendor_modes(vendor).contains(&mode)
}

/// The vendors CADRE can run in a terminal — **none, for Preview** (D9).
///
/// Derived rather than declared, exactly as the TypeScript derives it from `VENDOR_MODES`: a
/// hand-written list would be a second place to update when a terminal adapter is written for
/// something else, and the one that gets forgotten is the one a spawn surface reads. That
/// derivation is also what makes D9's gate a single edit — this empties itself when the `pty`
/// rows go, and refills when they come back.
#[must_use]
pub fn terminal_capable_vendors() -> Vec<Vendor> {
    VENDORS
        .into_iter()
        .filter(|vendor| vendor_can_run_mode(*vendor, SessionMode::Pty))
        .collect()
}

/// The vendors CADRE drives over the Agent Client Protocol, as opposed to a native driver.
///
/// Derived from [`vendor_modes`] for the same reason [`terminal_capable_vendors`] is: a
/// hand-written list is a second place to update, and the one that gets forgotten is the one
/// [`takeover_refusal`] reads.
#[must_use]
pub fn acp_vendors() -> Vec<Vendor> {
    VENDORS
        .into_iter()
        .filter(|vendor| vendor_can_run_mode(*vendor, SessionMode::Acp))
        .collect()
}

// ------------------------------------------------------------ mode refusals

/// Why a mode could not be executed, for a caller that has to **branch** rather than read
/// English.
///
/// The TypeScript spells this as a bare string on the wire (the `FS_DENIAL_REASONS` argument: a
/// reason added later must not make an older peer's parse fail, so a reader treats an
/// unrecognised value as "refused, reason unspecified"). This enum is the *producer's* view —
/// the daemon picks one of two — and [`ModeRefusalReason::as_str`] is the wire value. It is
/// deliberately not a `Deserialize`: a Rust reader of somebody else's refusal must keep the
/// open-string reading, and an enum would make an unknown reason a parse error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModeRefusalReason {
    /// CADRE ships no adapter for this `(vendor, mode)` pair anywhere. A **boundary of the
    /// product**: retrying, choosing another machine or restarting the daemon changes nothing,
    /// so the only honest answer is what the conversation *can* be instead.
    VendorHasNoAdapter,
    /// The pair exists in CADRE and *this daemon* registered nothing for it — the `node-pty`
    /// that failed to load. A property of one install; another machine may well offer it.
    NotRegisteredHere,
    /// The conversation exists, but CADRE cannot **adopt** it: this vendor is driven over ACP,
    /// and take-over is native-only (ACP alignment design D12).
    ///
    /// A third reason rather than a flavour of the first two, because it answers a different
    /// question. Those two are about a `(vendor, mode)` *adapter*; this is about acquiring a
    /// conversation CADRE did not start. The cause is upstream of the protocol: mirror discovery
    /// finds sessions by tailing vendor transcript files, and an ACP agent need not write one —
    /// so mapping take-over onto `session/load` would specify a path discovery never reaches.
    TakeoverNotSupported,
    /// The conversation is a **subagent's** — a child the agent itself started, adopted by discovery
    /// as a session linked to its parent. Nothing outside the agent can drive it, so it cannot be
    /// awakened, taken over or written to; it is read here and steered from the parent chat
    /// (`docs/superpowers/specs/2026-09-03-native-subagents-design.md`).
    SubagentReadOnly,
}

impl ModeRefusalReason {
    /// The value that goes on the wire.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VendorHasNoAdapter => "vendor-has-no-adapter",
            Self::NotRegisteredHere => "not-registered-here",
            Self::TakeoverNotSupported => "takeover-not-supported",
            Self::SubagentReadOnly => "subagent-read-only",
        }
    }
}

/// A refusal that names its reason twice: once for a person, once for a program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModeRefusal {
    pub reason: ModeRefusalReason,
    pub message: String,
}

/// Does this mode mean "do not ask anybody"? See `binding.ts`'s `permissionModeGrantsAll`.
///
/// **The only function in the daemon that may answer that question**, and it answers `false` for
/// everything it does not recognise — including [`PermissionMode::Unknown`], which is reachable
/// from the wire the moment a newer client names a mode this build has never heard of. A gate that
/// tested `mode != Ask` instead would read that string as blanket permission, and the tool would
/// have run before anybody could notice.
///
/// `None` is the daemon's own "nobody set one", which is `ask`.
#[must_use]
pub fn permission_mode_grants_all(mode: Option<&PermissionMode>) -> bool {
    matches!(mode, Some(PermissionMode::Bypass))
}

/// Can `vendor` be put in `mode` at all? See `binding.ts`'s `permissionModeSupported`.
///
/// `Ask` and `Bypass` are CADRE's own gate and are therefore true for every vendor, present and
/// future. `Plan` is the vendor's own — Claude has `--permission-mode plan`, Codex has no
/// equivalent — and an unknown member is false, because a mode this build cannot name is one it
/// cannot honour.
#[must_use]
pub fn permission_mode_supported(vendor: Vendor, mode: &PermissionMode) -> bool {
    match mode {
        PermissionMode::Ask | PermissionMode::Bypass => true,
        PermissionMode::Plan => crate::providers::descriptor(vendor).capabilities.plan_mode,
        PermissionMode::Auto => {
            crate::providers::descriptor(vendor)
                .capabilities
                .auto_approval
        }
        PermissionMode::Unknown(_) => false,
    }
}

/// Does choosing this mode take a person out of some approvals? `Bypass` (nobody is asked) and
/// `Auto` (the vendor's reviewer decides first). See `binding.ts`'s `permissionModeOwnerOnly`: only
/// a conversation's owner may switch a live session into one.
#[must_use]
pub fn permission_mode_owner_only(mode: &PermissionMode) -> bool {
    matches!(mode, PermissionMode::Bypass | PermissionMode::Auto)
}

/// The vendor's own `--permission-mode` value a **spawn** should pass for this mode, if any.
///
/// `None` for everything CADRE's own gate handles, and `None` is not the same as "the default":
/// it means *pass no flag at all*. The CLI renames what it receives —
/// `ClaudeOptions::permission_mode` in the deleted `crates/cadre-claude-sdk` recorded `manual`
/// coming back as `default` on `system/init` — so sending a mode we did not mean to change is one
/// of the ways to change it.
#[must_use]
pub fn vendor_spawn_permission_mode(mode: &PermissionMode) -> Option<&'static str> {
    match mode {
        PermissionMode::Plan => Some("plan"),
        // "Approve for me": the vendor's reviewer. Claude's own mode of that name; the Codex driver
        // reads it as `approvalsReviewer: "auto_review"`.
        PermissionMode::Auto => Some("auto"),
        _ => None,
    }
}

/// What to tell the vendor when a **live** session moves from `from` to `to`, if anything.
///
/// Three cases, and the middle one is the one a single-value table would have lost:
///
/// - *into* `plan` — the vendor has to be told, because plan mode is its behaviour and not our
///   gate's.
/// - *out of* `plan` — the vendor has to be told **`default`**, or the agent goes on planning
///   while CADRE's picker says it is not. A mapping that only knew how to enter a mode would leave
///   sessions stuck in it.
/// - anything else (`ask` ↔ `bypass`) — nothing here. Those two are CADRE's own gate; a driver
///   whose vendor has a bypass of its own is told separately, through
///   `AgentSession::set_approvals_bypassed`, so the driver and not this table decides what bypass
///   means for its vendor (#1417).
#[must_use]
pub fn vendor_permission_mode_change(
    from: Option<&PermissionMode>,
    to: &PermissionMode,
) -> Option<&'static str> {
    if let Some(entering) = vendor_spawn_permission_mode(to) {
        return Some(entering);
    }
    // Leaving either vendor mode goes back to the vendor's default, or it goes on planning (or
    // approving for itself) while the picker says otherwise.
    matches!(from, Some(PermissionMode::Plan | PermissionMode::Auto)).then_some("default")
}

/// Why [`permission_mode_supported`] said no, as a sentence for the person who asked.
///
/// Spelled here for [`mode_refusal`]'s reason: the daemon and the client both have to say it, and
/// two hand-written sentences for one fact is how a user comes to believe they are two problems.
#[must_use]
pub fn permission_mode_refusal(vendor: Vendor, mode: &PermissionMode) -> Option<String> {
    if permission_mode_supported(vendor, mode) {
        return None;
    }
    let name = vendor_label(vendor);
    Some(match mode {
        PermissionMode::Plan => format!(
            "{name} has no plan mode, so this conversation cannot be put in one. Planning is the \
             agent's own behaviour rather than a permission CADRE can withhold, so no other \
             machine will do better — ask for a plan in the message instead."
        ),
        PermissionMode::Auto => format!(
            "{name} has no reviewer of its own to approve requests, so this conversation cannot \
             be put in Approve for me. Choose Ask for approval, or Full access."
        ),
        other => format!(
            "this daemon does not know the permission mode {other}, so it will not act on it. \
             Every request here still goes to a person, which is what CADRE does when it cannot \
             tell what was asked for."
        ),
    })
}

/// Why `(vendor, mode)` cannot be executed, said the same way at every surface that has to say
/// it.
///
/// Spelled once in the protocol rather than at each daemon call site because the two call sites
/// are a rebind and an awaken, they are reached by the *same* click in the client (asking for
/// the terminal view either restarts a live binding or wakes a dead conversation into one), and
/// two hand-written sentences for one fact is how a user comes to believe they are two different
/// problems.
///
/// `available` is what this daemon can actually run for the vendor, so the `not-registered-here`
/// arm can say what is left instead of only what is missing.
#[must_use]
pub fn mode_refusal(vendor: Vendor, mode: SessionMode, available: &[SessionMode]) -> ModeRefusal {
    let name = vendor_label(vendor);
    let vendor_name = vendor_wire_name(vendor);
    let mode_name = mode_wire_name(mode);
    if !vendor_can_run_mode(vendor, mode) {
        // Named as a limitation with a stated cause and a stated alternative. "No adapter" alone
        // reads as breakage, and a user who reads breakage retries, switches machines, and files
        // a bug — three things that cannot work.
        //
        // The `pty` arm no longer says anything per vendor, because since D9 the answer no longer
        // varies by vendor: the mode is gated off for all of them. Codex's own separate reason for
        // never having had one is recorded on [`vendor_modes`], where it will be needed again if
        // the gate lifts.
        let message = if mode == SessionMode::Pty {
            "Terminal (pty) bindings are gated off for the CADRE Preview, so this conversation \
             cannot run in a terminal — only as a chat (sdk) binding. The terminal adapter is \
             retained rather than removed, but its paste-versus-submit timing heuristic and its \
             fail-open approval hook are the two least trustworthy paths in CADRE, and shipping \
             them unsupported would be worse than not shipping them. This is a product decision, \
             not a failure of this session, and no other machine will do better."
                .to_owned()
        } else {
            let runnable = vendor_modes(vendor)
                .iter()
                .map(|mode| mode_wire_name(*mode))
                .collect::<Vec<_>>()
                .join(", ");
            let runnable = if runnable.is_empty() {
                "nothing".to_owned()
            } else {
                runnable
            };
            format!(
                "CADRE has no {mode_name} adapter for {vendor_name}, so this conversation cannot \
                 run in {mode_name} mode. {name} runs in: {runnable}."
            )
        };
        return ModeRefusal {
            reason: ModeRefusalReason::VendorHasNoAdapter,
            message,
        };
    }
    let list = available
        .iter()
        .map(|mode| mode_wire_name(*mode))
        .collect::<Vec<_>>()
        .join(", ");
    let list = if list.is_empty() {
        "none".to_owned()
    } else {
        list
    };
    ModeRefusal {
        reason: ModeRefusalReason::NotRegisteredHere,
        message: format!(
            "mode {mode_name} has no adapter on this daemon (it has: {list} for {vendor_name}). \
             {name} can run in {mode_name} mode where an adapter for it loads, so another machine \
             may offer one."
        ),
    }
}

/// Why this conversation cannot be **taken over**, or `None` when it can be.
///
/// Every other refusal in this file is about starting a binding; this one is about acquiring a
/// conversation CADRE did not start, which is a different question with a different cause — see
/// [`ModeRefusalReason::TakeoverNotSupported`], and D12.
///
/// Keyed on [`acp_vendors`] rather than on a vendor literal, so a second ACP vendor inherits the
/// refusal instead of silently reaching a code path nobody thought about for it.
#[must_use]
pub fn takeover_refusal(vendor: Vendor) -> Option<ModeRefusal> {
    if !vendor_can_run_mode(vendor, SessionMode::Acp) {
        return None;
    }
    let name = vendor_label(vendor);
    let vendor_name = vendor_wire_name(vendor);
    Some(ModeRefusal {
        reason: ModeRefusalReason::TakeoverNotSupported,
        message: format!(
            "CADRE cannot take over an existing {vendor_name} conversation. {name} is driven over \
             the Agent Client Protocol, and taking a conversation over means finding it first — \
             which CADRE does by tailing the transcript files a vendor writes under its own home \
             directory. An ACP agent need not write one, so there is nothing to adopt and nothing \
             another machine will do better. Start a new {vendor_name} session instead; it will be \
             CADRE's from the first turn."
        ),
    })
}

/// Why a **subagent's** conversation cannot be awakened, taken over or written to. `binding.ts`'s
/// `subagentRefusal`, word for word.
///
/// Not vendor-conditional, unlike [`takeover_refusal`]: the cause is the same for every vendor that
/// has subagents at all. A child is the agent's own — Claude Code's `/tasks` panel is the one place a
/// person can type into one, and only from inside the TUI that runs it; Codex drives its children
/// through its own tools alone. CADRE mirrors the transcript and says where to steer.
#[must_use]
pub fn subagent_refusal(vendor: Vendor) -> ModeRefusal {
    let name = vendor_label(vendor);
    ModeRefusal {
        reason: ModeRefusalReason::SubagentReadOnly,
        message: format!(
            "A subagent that {name} started for itself, read-only here: nothing outside \r
             {name} can send to a running subagent or resume one by its own id. Steer it from the \r
             parent chat instead - the agent that started it is the one that can talk to it."
        ),
    }
}

// ------------------------------------------------------- the reserved namespace

/// Vendor CLI flags a caller may not smuggle through `args.cliArgs`.
///
/// `cliArgs` is the raw argv escape hatch: the `pty` adapter appends it **verbatim, last** to
/// the command line it builds (`claudePtyArgv`), after the `--session-id <uuid>` the daemon
/// minted. So a caller-supplied identity flag wins at the vendor CLI and silently decouples the
/// running process from the conversation CADRE believes it is executing — the transcript path is
/// derived for one id while the CLI writes another, the structure channel tails a file nobody
/// writes, and `pinnedNativeId` (the guard that refuses a second CLI on a transcript a surviving
/// terminal still holds) never sees it, because it reads the *structured* args and not this
/// array.
///
/// Here rather than in the CLI: `cadre run` refusing these only binds `cadre run`. The daemon is
/// where `session.spawn` arrives from every caller — the desktop app, a script, a relay peer, a
/// front-end not written yet — so the namespace has to be reserved at the surface that launches
/// the process.
///
/// **Per vendor, not one flat set**, because the same spelling means different things: `-c` is
/// `--continue` for `claude` and `--config <key=value>` for `codex` (`codex --help`, 0.147.0),
/// so a shared list would refuse an ordinary Codex config override as an identity smuggle.
///
/// The claude entries, each verified against `claude --help` (2.1.218) rather than assumed. What
/// was re-checked *for this port*, on this machine, is that all eight named flags still exist in
/// that help output under 2.1.218, and the short-option table below. The **behavioural** claims —
/// what `--from-pr` does to a pinned `--session-id`, what `claude -- --version` starts — are the
/// original PTY probes recorded in `binding.ts`, carried over rather than re-run:
///
/// - `--session-id` — names the conversation outright; the daemon mints this one itself (§3.1).
/// - `--resume` / `-r`, `--continue` / `-c` — join a *different* conversation.
/// - `--fork-session` — branches to a new id the daemon is never told; §3.3 measured that
///   forking also discards file-history/undo state, which is why a rebind never does it.
/// - `--from-pr` — measured, not read off the help text: under a PTY,
///   `claude --session-id <uuid> --from-pr 999999` ignored the pinned id and opened the
///   interactive **Resume session** picker. It is the same capability as `--resume` under a name
///   the CLI-side list did not know about, which is exactly the hole a client-side allowlist
///   leaves.
/// - `--settings` / `--setting-sources` — the *approval gate*, not the conversation's identity.
///   A `pty` binding installs its `PreToolUse` hook through `--settings`; a caller-supplied one
///   arriving in `cliArgs` would be a second `--settings` on the same command line, and
///   whichever the CLI honours, the answer must not be "the caller's".
/// - `--` — the end-of-options marker, and the reason "append CADRE's `--settings` last" is not
///   on its own a defence. **Measured** against 2.1.218: `claude -- --version` printed no
///   version and started a session instead, so everything after `--` is a positional prompt. A
///   caller passing `cliArgs: ["--"]` would therefore turn CADRE's trailing `--settings <json>`
///   into prompt text — the CLI starts happily, the approval hook is never installed, and under
///   `bypassPermissions` every tool call runs ungated.
///
/// **What this table does not defend against, stated so nobody mistakes its scope**: the caller
/// who spawns the session. `SpawnArgs::env` reaches the child process, and a caller who can set
/// `ANTHROPIC_BASE_URL` has already pointed the agent at a model of their choosing — a strictly
/// larger capability than disabling an approval hook. The gate exists against the *agent* (a
/// model that decides to run something) and against other local processes, not against the human
/// who started the session and who is, by construction, its owner.
///
/// Codex is empty, and that is a finding rather than an omission: its identity lives in
/// **subcommands** (`codex resume`, `codex fork`), its interactive flag set carries none, and no
/// adapter feeds it `cliArgs` today.
///
/// **Gemini's entries guard the approval gate, not conversation identity** — the `--bare` class
/// rather than the `--session-id` class. In ACP mode a conversation is named by a `sessionId` the
/// *agent* mints in its `session/new` reply, so there is no flag that joins one and no identity
/// to smuggle. What there is, is a flag that stops the agent asking: `--yolo` / `-y` and
/// `--approval-mode yolo` make Gemini CLI auto-accept, and an agent that never sends
/// `session/request_permission` produces a CADRE session whose approval trail is empty because
/// nothing was ever requested — indistinguishable, from outside, from one that needed no
/// approvals.
///
/// **These three are read from Gemini CLI's documented flag set and are not measured**, because
/// no `gemini` was installed on the machine where this was written. Stated rather than implied,
/// for the same reason `--setting-sources`'s original grounds are stated: a reservation resting
/// on an unverified reading should say so.
#[must_use]
pub fn reserved_cli_flags(vendor: Vendor) -> &'static [&'static str] {
    match vendor {
        Vendor::Claude => &[
            "--session-id",
            "--resume",
            "-r",
            "--continue",
            "-c",
            "--fork-session",
            "--from-pr",
            "--settings",
            "--setting-sources",
            // **A deliberate divergence from `binding.ts`, in the fail-closed direction.**
            //
            // `--bare` is not in the TypeScript table. It is here because the bypass was
            // *measured* on this machine against `claude 2.1.218`, not inferred from the help
            // text — which is ambiguous on exactly this point, promising "Minimal mode: skip
            // hooks …" a few lines above "`--settings` … settings still apply".
            //
            // Two runs, identical but for this flag, with a `PreToolUse` command hook supplied
            // through `--settings` and a prompt that makes the model use a tool:
            //
            //   --settings <hook>            -> hook fired 5 times, tool ran
            //   --settings <hook> --bare     -> hook never fired,    tool ran
            //
            // That is the same failure `--settings` and `--` are reserved against: a session
            // that looks entirely ordinary and executes tools with no approval gate. CADRE's
            // gate *is* a `PreToolUse` hook installed through `--settings`
            // (`packages/adapter/src/pty/approval-hook.ts`), so suppressing hooks suppresses
            // the gate.
            //
            // Diverging here rather than waiting: refusing a spawn the TypeScript would accept
            // is recoverable and loud; accepting one that silently ungates every tool call is
            // neither. `binding.ts` should gain the same row, and until it does the two
            // implementations disagree — recorded in the header rather than left to be found.
            "--bare",
            // **The SDK path's approval gate, by name** (#893). CADRE's Claude sessions route
            // every permission prompt through `canUseTool`
            // (`packages/claude-host/src/session.mjs`), and the vendor's Agent SDK turns that
            // callback into `--permission-prompt-tool stdio` on the child's argv (`sdk.mjs`,
            // 0.3.287). `cliArgs` reaches that CLI as the SDK's `extraArgs`, which the SDK writes
            // after its own flags. A caller-supplied one would be a second occurrence naming some
            // other handler — an MCP tool that answers "allow", say — and whichever the CLI
            // honours, the answer must not be "the caller's": prompts would stop reaching
            // `can_use_tool` while the resolved mode still reads `default`, so the report that
            // covers a self-answering mode would never fire. **Not measured**: reserved in the
            // fail-closed direction, as `--setting-sources` first was, because the flag is CADRE's
            // own plumbing rather than a vendor option a caller has a use for.
            "--permission-prompt-tool",
            // **The `--bare` class again, from a newer CLI** (#893). `claude --help` (2.1.280):
            // "Start with all customizations (… hooks …) disabled … Admin-managed (policy) settings
            // still apply." CADRE's `pty` gate is a hook supplied through `--settings`, which is not
            // policy, so on that reading the flag switches the gate off while the session looks
            // ordinary. **Read off the help text, not measured** — reserved fail-closed.
            "--safe-mode",
            "--",
        ],
        Vendor::Codex => &[],
        Vendor::Gemini => &["--yolo", "-y", "--approval-mode"],
    }
}

/// Short options whose value may be **attached to the same token**, so everything after them in
/// a cluster is a value rather than more flags.
///
/// This table exists because comparing whole tokens is not enough, and that is measured rather
/// than reasoned: `claude --session-id <uuid> -r<uuid>` refused to start with *"--session-id can
/// only be used with --continue or --resume if --fork-session is also specified"* — proof that
/// `-r<value>` is `--resume <value>` even though the token equals neither `-r` nor `-r=…`. `-pc`
/// produced the same refusal, proving short options **cluster**. A whole-token comparison
/// therefore had two live bypasses of the reservation above, both of which repoint the
/// conversation.
///
/// Scanning a cluster has to stop somewhere, or `-wcache` (`--worktree cache`) would be refused
/// for containing a `c`. Measured again: `-dc` and `-wcr` both started normally, so a
/// value-taking short really does swallow the rest of its token. Every claude short is listed
/// here by its `<value>` / `[value]` marker in `claude --help` — re-read on this machine against
/// 2.1.218, which lists exactly `-d, --debug [filter]`, `-n, --name <name>`,
/// `-r, --resume [value]` and `-w, --worktree [name]` as value-taking, and `-c`, `-h`, `-p`,
/// `-v` as booleans, so scanning continues past those four.
///
/// Codex has no entry because it has no reserved short to find.
fn value_attaching_shorts(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Claude => "dnrw",
        Vendor::Codex => "",
        // Here to prevent a **false** refusal rather than to enable a true one: Gemini's only
        // reserved short is the boolean `-y`, so without this a cluster like `-pyolo` — which is
        // `--prompt yolo` — would be scanned past the `p` and refused for the `y` it contains.
        // `-e`, `-i`, `-m`, `-o`, `-p` are the value-taking shorts in Gemini CLI's documented
        // help. **Documented, not measured** (no `gemini` on this machine).
        Vendor::Gemini => "eimop",
    }
}

/// The first reserved flag in a spawn's `cliArgs`, or `None` when there is none.
///
/// Three token shapes, because the vendor's parser accepts three:
///
/// - `--flag` and `--flag=value` — compared on the part before the `=`.
/// - `-abc` — a **cluster** of short flags, scanned left to right and stopped at the first one
///   that attaches its value (see [`value_attaching_shorts`]), because everything after that is
///   the value and not a flag.
/// - anything else (a bare value, a positional) — not a flag, and skipped.
///
/// `--` is matched by the `--flag` branch (it starts with `--`, and splitting on `=` leaves it
/// unchanged), which is what lets it be *reserved* rather than skipped. It is not a flag the
/// vendor acts on — it is the marker that stops the vendor acting on any flag after it.
///
/// Deliberately over-eager in two places, both costing a caller an argument they can rephrase
/// rather than costing a conversation: a reserved spelling sitting in another flag's *value
/// position* (`--model --resume`) is refused, and so is one after a standalone `--`, which the
/// vendor's parser would treat as a positional. Honouring `--` here would mean this function and
/// the vendor's parser had to agree about end-of-options for the refusal to be sound, and the
/// one that is wrong is the one that lets a `--resume` through.
///
/// # Two spellings this Rust reading has to answer for
///
/// **Return type.** The match is always an entry of [`reserved_cli_flags`], so this hands back
/// that `&'static str` rather than a slice of the caller's token. `--resume=abc` therefore
/// answers `"--resume"`, which is what the TypeScript's `arg.split("=")[0]` produces too — but
/// here it is the *table's* string, so a refusal message can never quote a caller-controlled
/// fragment back at a log reader.
///
/// **Cluster iteration.** The TypeScript walks UTF-16 code units and this walks `char`s. They
/// differ only for a token containing a surrogate pair, and every reserved short and every
/// value-attaching short is ASCII, so no reachable input changes verdict: a non-ASCII character
/// matches nothing in either table under either reading.
#[must_use]
pub fn reserved_cli_flag(vendor: Vendor, args: &ArgsRecord) -> Option<&'static str> {
    // Not an array at all: nothing to scan, and this must not refuse a hostile record — a string,
    // an object or a `null` under this key reaches no argv, so refusing it would refuse a spawn the
    // vendor would have run.
    //
    // **"An array" and not "an array of strings", which is a real difference and the port keeps
    // it.** The TypeScript bails on `Array.isArray` alone and then skips non-string *elements*;
    // the adapter that builds the command line is stricter (`Array.isArray(..) && every(isString)`)
    // and discards a mixed array whole. So `["--resume", 0]` is refused here although no argv would
    // have been built from it — a third deliberate over-eagerness beside the two the doc comment
    // above names, and in the same direction: a caller loses an argument they can rephrase, rather
    // than a conversation being repointed by a reading these two functions disagreed about.
    let Some(Value::Array(cli_args)) = args.get("cliArgs") else {
        return None;
    };
    let reserved = reserved_cli_flags(vendor);
    let attaching = value_attaching_shorts(vendor);
    for arg in cli_args {
        let Some(arg) = arg.as_str() else { continue };
        if !arg.starts_with('-') {
            continue;
        }
        if arg.starts_with("--") {
            // `split('=').next()` cannot be `None`, and on `"--"` it is `"--"` — which is the
            // whole reason the end-of-options marker is *matched* here rather than skipped.
            let flag = arg.split('=').next().unwrap_or(arg);
            if let Some(hit) = reserved.iter().find(|entry| **entry == flag) {
                return Some(hit);
            }
            continue;
        }
        for character in arg.chars().skip(1) {
            if let Some(hit) = reserved.iter().find(|entry| is_short(entry, character)) {
                return Some(hit);
            }
            if attaching.contains(character) {
                break;
            }
        }
    }
    None
}

/// Is `entry` the short option `-<character>`?
///
/// Spelled as a comparison rather than as `format!("-{character}")` so that scanning a cluster
/// allocates nothing — this runs on every spawn, and the answer is always a table entry anyway.
fn is_short(entry: &str, character: char) -> bool {
    let mut chars = entry.chars();
    chars.next() == Some('-') && chars.next() == Some(character) && chars.next().is_none()
}

/// Why the flag was refused, in one sentence every caller gets — the desktop app, a script,
/// `cadre run`, a relay peer.
///
/// A **refusal**, not a silent strip, and the choice is deliberate. Stripping would run a
/// command line the caller did not ask for: `--resume X` removed does not mean "resume nothing",
/// it means "start a different conversation", so a strip trades a visible error for an invisible
/// wrong answer — the same lie the reservation exists to prevent, arrived at from the other
/// side. And nothing legitimate is blocked: every capability behind these flags has a modelled
/// door (`args.resume` / `args.resumeThreadId` for a resume, `conversationId` to continue a
/// durable conversation, `session.rebind` to move one), which the message names so a refused
/// caller is redirected rather than stopped.
/// Claude's reserved flags that guard the **approval gate** rather than the conversation's
/// identity, so [`reserved_cli_flag_refusal`] can give the reason that is actually true of them.
const CLAUDE_GATE_FLAGS: &[&str] = &[
    "--settings",
    "--setting-sources",
    "--bare",
    "--permission-prompt-tool",
    "--safe-mode",
    "--",
];

#[must_use]
pub fn reserved_cli_flag_refusal(flag: &str, vendor: Vendor) -> String {
    let vendor_name = vendor_wire_name(vendor);
    // Gemini's reservations are the *approval-gate* class, not the identity class, so the sentence
    // below would be a false explanation — there is no `gemini` flag that joins an existing
    // conversation, because in ACP mode the agent mints the session id. Naming the wrong cause is
    // worse than naming none: it sends the reader to `args.resume`, which does not exist here.
    if vendor == Vendor::Gemini {
        return format!(
            "{flag} is reserved by the daemon and cannot be passed in args.cliArgs: it turns off \
             Gemini CLI's own permission prompting, and an agent that never asks produces a CADRE \
             session whose approval trail is empty because nothing was ever requested — which \
             reads exactly like a session that needed no approvals. Approvals are the daemon's to \
             arbitrate; if you want them relaxed, relax them in CADRE where the decision is \
             recorded against a person."
        );
    }
    // Claude's gate-class entries likewise: naming a conversation would be a false explanation.
    if vendor == Vendor::Claude && CLAUDE_GATE_FLAGS.contains(&flag) {
        return format!(
            "{flag} is reserved by the daemon and cannot be passed in args.cliArgs: CADRE's approval \
             gate depends on it, and passing it would let tool calls run without that gate asking \
             anyone while the session looks ordinary. Approvals are the daemon's to arbitrate; if you \
             want them relaxed, choose a permission mode in CADRE, where the decision is recorded."
        );
    }
    let door = if vendor == Vendor::Claude {
        "resume"
    } else {
        "resumeThreadId"
    };
    format!(
        "{flag} is reserved by the daemon and cannot be passed in args.cliArgs: it decides which \
         {vendor_name} conversation the process joins, and cliArgs is appended after the identity \
         the daemon minted — so the CLI would silently write a different transcript than the one \
         CADRE is tracking, past the guard that refuses two CLIs on one transcript. Resume through \
         args.{door}, continue a durable conversation with session.spawn's conversationId, or fork \
         it."
    )
}

/// One reserved `args` key and the predicate that decides whether the caller's value is the
/// refused one. A `fn` pointer rather than a value to compare against, because the TypeScript's
/// table is a table of *predicates* — `persistSession` is refused only at `false`, and the next
/// entry may well be refused on a range.
type ReservedArgValue = (&'static str, fn(&Value) -> bool);

/// Spawn `args` **keys** — not CLI flags — whose value would switch off a guarantee the daemon
/// makes about the session, per vendor.
///
/// `SpawnArgs` is a passthrough and every adapter spreads what it does not model straight into
/// the vendor's own option intake, so the structured record is a second escape hatch beside
/// `cliArgs` — and [`reserved_cli_flag`] cannot see into it. It scans an array of argv tokens;
/// an SDK option key is not a token and never will be. So this is a sibling check rather than
/// another row in [`reserved_cli_flags`], enforced at the same two surfaces (`session.spawn`,
/// and a T1 rebind that relaunches stored args), because it is the same rule about *launching*
/// applied to the other door.
///
/// **The value matters, not the key.** `persistSession: true` is the SDK's own default and must
/// stay legal; only `false` is refused. A key-only table would refuse callers who are asking for
/// exactly what they would get anyway.
///
/// The one claude entry: `persistSession: false` ("disables session persistence to disk.
/// Sessions will not be saved to `~/.claude/projects/` and cannot be resumed later") defeats
/// **durability layers 2 and 3** (design §2.2). Layer 2 mirrors the vendor's own transcript into
/// `~/.cadre/transcripts`, so with nothing written there is nothing to mirror; layer 3 restores
/// that copy before a T1 rebind asks the vendor to resume from it, so a conversation spawned
/// this way cannot be rebound either. Both fail as *absence*: the session runs, the chat renders,
/// and the loss is discovered later by somebody trying to resume a conversation that no longer
/// exists anywhere. The `pty` spelling of the same capability is a **loud** failure — the CLI
/// refuses to start with `--no-session-persistence` outside `--print` mode — which is why that
/// flag is deliberately absent from [`reserved_cli_flags`]. Under the SDK there is no such
/// refusal.
///
/// Codex also reserves `persistSession: false`: the adapter maps this internal probe option to
/// `thread/start.ephemeral`. Ordinary sessions must keep their transcript for resume and archive.
fn reserved_arg_values(vendor: Vendor) -> &'static [ReservedArgValue] {
    match vendor {
        Vendor::Claude | Vendor::Codex => &[("persistSession", is_json_false)],
        // Gemini has no option intake to smuggle into: the ACP client adapter does not spread args
        // into anything — it builds a `session/new` request from `cwd` and `mcpServers` and drops the
        // rest — so the second escape hatch this table guards does not exist for it.
        Vendor::Gemini => &[],
    }
}

/// `value === false` — **strictly**, which is why this is not `!value.is_truthy()`.
///
/// `0` and `"false"` are falsy in JavaScript and are *not* the documented off switch; the
/// TypeScript compares with `===` and leaves them to the SDK, and a Rust reading that treated
/// them as "off" would refuse a spawn the TypeScript accepts.
fn is_json_false(value: &Value) -> bool {
    value == &Value::Bool(false)
}

/// The reserved key names, for tests and for anything that wants to state the namespace.
#[must_use]
pub fn reserved_arg_keys(vendor: Vendor) -> Vec<&'static str> {
    reserved_arg_values(vendor)
        .iter()
        .map(|(key, _)| *key)
        .collect()
}

/// The first reserved `args` key whose value is refused, or `None` when there is none.
///
/// The TypeScript guards this with `Object.prototype.hasOwnProperty`, because `args` arrives
/// from the wire and a key inherited from `Object.prototype` is not a value the caller set. A
/// [`BTreeMap`] has no prototype, so that guard has no Rust spelling and needs none — the
/// property it protects (only keys the caller actually sent are judged) holds by construction.
#[must_use]
pub fn reserved_spawn_arg(vendor: Vendor, args: &ArgsRecord) -> Option<&'static str> {
    reserved_arg_values(vendor)
        .iter()
        .find(|(key, refuse)| args.get(*key).is_some_and(refuse))
        .map(|(key, _)| *key)
}

/// Why the key was refused — a **refusal**, not a silent override, for the mirror image of the
/// reason [`reserved_cli_flag_refusal`] does not strip.
///
/// Forcing `persistSession: true` would be the more convenient answer and it is the wrong one:
/// the caller asked for a conversation that leaves nothing on disk, and quietly writing their
/// transcript to `~/.claude/projects` anyway is a privacy decision taken on their behalf without
/// telling them. Refusing states the incompatibility — CADRE's durability guarantees are built
/// on that file — and leaves the choice where it belongs.
#[must_use]
pub fn reserved_spawn_arg_refusal(key: &str, vendor: Vendor) -> String {
    let vendor_name = vendor_wire_name(vendor);
    format!(
        "args.{key} is reserved by the daemon and cannot be set to that value: it stops \
         {vendor_name} writing the transcript CADRE's durability layers are built on — the local \
         transcript vault has nothing to mirror, and a rebind cannot resume a conversation the \
         vendor never persisted. Spawn without it, or accept that this conversation has no durable \
         history and say so explicitly by not asking CADRE to manage it."
    )
}

/// The spawn `args` keys only `session.branch` sets (#1027): where a native fork cuts.
///
/// Daemon-owned like `sessionId`, and for the same reason: they decide which conversation — and
/// how much of it — the process joins, and the branch that sets them has already applied both of
/// its gates (read on the source, spawn on the target). A caller naming them on `session.spawn`
/// would fork a transcript through a door with neither. Refused whatever the value, and whatever
/// the vendor: a key the adapter ignores is still a claim about the conversation nobody checked.
pub const BRANCH_ARG_KEYS: &[&str] = &["resumeSessionAt", "forkThreadId", "forkLastTurnId"];

/// The first [`BRANCH_ARG_KEYS`] key in `args`, or `None`.
#[must_use]
pub fn reserved_branch_arg(args: &ArgsRecord) -> Option<&'static str> {
    BRANCH_ARG_KEYS
        .iter()
        .copied()
        .find(|key| args.contains_key(*key))
}

/// Why the key was refused, naming the door that does exist.
#[must_use]
pub fn reserved_branch_arg_refusal(key: &str) -> String {
    format!(
        "args.{key} is reserved by the daemon: it says where a branched conversation is cut, and \
         only session.branch may set it. Branch the conversation instead."
    )
}

// ----------------------------------------------------------------- rebinding

/// The cost order of the tiers (design §4.1), cheapest first.
///
/// Not `#[derive(PartialOrd)]` on the generated enum — that file is generated and this crate
/// does not edit it — and not `as usize` on the discriminant either, which would make the
/// ordering an accident of declaration order in a machine-written file.
fn tier_order(tier: RebindTier) -> u8 {
    match tier {
        RebindTier::T0 => 0,
        RebindTier::T1 => 1,
        RebindTier::T2 => 2,
        RebindTier::T3 => 3,
    }
}

/// True when `tier` costs at least as much as `limit`.
#[must_use]
pub fn tier_exceeds(tier: RebindTier, limit: RebindTier) -> bool {
    tier_order(tier) > tier_order(limit)
}

/// The more expensive of two tiers.
#[must_use]
pub fn max_tier(a: RebindTier, b: RebindTier) -> RebindTier {
    if tier_order(a) >= tier_order(b) {
        a
    } else {
        b
    }
}

/// The tier a change costs, given whether the live binding can change model in place.
///
/// `can_set_model_in_place` is not cosmetic: the portability ledger (design §1.2) records that
/// T0 **degrades to T1** wherever the in-place mechanism is unavailable — an adapter with no
/// `setModel`, or a daemon with no stdin control protocol. Computing the tier without it would
/// report `T0` for an operation that in fact restarts the process, which is exactly the silent
/// toggle §4.2 forbids.
///
/// `from_servers` is the MCP servers the live binding is actually running, when the caller has
/// them. `BindingSpec::mcp` carries only *names*, so name comparison alone reports "unchanged"
/// for a server whose command or credentials were rewritten — a change that plainly needs a
/// restart. When the configs are available they are compared instead; when they are not, a
/// target that names any MCP servers is charged T1 rather than assumed equal, because the
/// expensive answer is the safe one for a rule about not restarting silently.
///
/// `None` means nothing changes, so a no-op rebind is not an error.
#[must_use]
pub fn rebind_tier(
    from: &BindingSpec,
    to: &RebindTarget,
    can_set_model_in_place: bool,
    from_servers: Option<&BTreeMap<String, McpServerConfig>>,
) -> Option<RebindTier> {
    let mut tier: Option<RebindTier> = None;
    let mut bump = |next: RebindTier| {
        tier = Some(match tier {
            None => next,
            Some(current) => max_tier(current, next),
        });
    };
    if to.vendor.is_some_and(|vendor| vendor != from.vendor) {
        bump(RebindTier::T2);
    }
    if to.mode.is_some_and(|mode| mode != from.mode) {
        bump(RebindTier::T1);
    }
    if to.profile_id.is_some() && to.profile_id != from.profile_id {
        bump(RebindTier::T1);
    }
    if to.endpoint.is_some() && to.endpoint != from.endpoint {
        bump(RebindTier::T1);
    }
    if let Some(servers) = &to.mcp_servers {
        if !same_mcp(from.mcp.as_deref(), servers, from_servers) {
            bump(RebindTier::T1);
        }
    }
    if to.model.is_some() && to.model != from.model {
        bump(if can_set_model_in_place {
            RebindTier::T0
        } else {
            RebindTier::T1
        });
    }
    // T0 unconditionally, and unlike `model` it does not degrade to T1 — `binding.ts` carries the
    // argument: `ask`/`bypass` are CADRE's own gate and ask the vendor for nothing, and `plan` is a
    // control request on the live session for the one vendor that has it. A vendor that has no such
    // mode is *refused* by `permission_mode_supported` before a tier is computed, because a restart
    // to reach a mode that does not exist would change nothing.
    if to.permission_mode.is_some() && to.permission_mode != from.permission_mode {
        bump(RebindTier::T0);
    }
    // A `session.rebind` that names a different size still restarts, and is still priced as one:
    // *this* message tears the process down and starts a new one, so a target that names a size
    // the live binding does not have describes a restart, and the tier has to say so. (`pty.resize`
    // is the cheap path and is simply not spelled as a rebind.)
    //
    // Charged only when the resulting binding is a PTY. An `sdk` binding has no terminal, and
    // restarting an agent because a client volunteered its pane size would be a restart for
    // nothing.
    if to.mode.unwrap_or(from.mode) == SessionMode::Pty && size_changed(from, to) {
        bump(RebindTier::T1);
    }
    // The one target priced for what it *does* rather than for what it changes. A restart on the
    // binding the session already has kills the process and resumes the conversation on a new one,
    // so it costs what every other T1 costs and `accept_tier` makes the caller say so first.
    // Pricing it lower because "nothing changed" would be §4.2's silent toggle read backwards: the
    // binding is identical afterwards, and the agent was still killed.
    if to.restart == Some(true) {
        bump(RebindTier::T1);
    }
    tier
}

fn size_changed(from: &BindingSpec, to: &RebindTarget) -> bool {
    (to.cols.is_some() && to.cols != from.cols) || (to.rows.is_some() && to.rows != from.rows)
}

/// Sorted, deduplicated MCP server names — the `mcp` half of a [`BindingSpec`].
///
/// The TypeScript spells this `[...new Set(Object.keys(servers))].sort()`; a [`BTreeMap`] is
/// already both, so the port is the key iteration and nothing else.
///
/// **One ordering difference, stated because it is invisible and because it is wire-visible.**
/// JavaScript's `.sort()` compares UTF-16 code units and `BTreeMap<String, _>` compares UTF-8
/// bytes, which disagree whenever a name from `U+E000..U+FFFF` meets an astral-plane one: a TS
/// daemon publishes `["\u{10000}", "\u{E000}"]` in `BindingSpec.mcp` where this publishes them
/// the other way round. Pinned by `mcp_name_order_is_utf8_and_that_is_a_stated_divergence` rather
/// than asserted away, and *not* corrected, for two reasons: it is the same class of gap
/// `schema/README.md` already records for `minLength` (counted in code points here, UTF-16 units
/// in zod), and a UTF-16 comparator here would have to be matched by one in [`same_mcp`]'s other
/// operand or the two would disagree *within* this crate — trading a cross-implementation
/// ordering difference for an intra-implementation one. Both sides of every comparison made here
/// are produced by this function or by the same `BTreeMap`, so Rust is self-consistent.
#[must_use]
pub fn mcp_names(servers: Option<&BTreeMap<String, McpServerConfig>>) -> Option<Vec<String>> {
    servers.map(|servers| servers.keys().cloned().collect())
}

/// Did the MCP set change?
///
/// With configs in hand this is structural equality of two [`BTreeMap`]s, which is
/// order-independent by construction — the TypeScript has to serialize both sides through a
/// key-sorting canonicaliser to get the same answer out of `JSON.stringify`. One reading
/// difference follows from the generated types: an unknown key inside a server config is dropped
/// at deserialization (zod's `.strip()`, reproduced by serde), so two configs differing *only*
/// in a key the protocol does not model compare equal here and would compare unequal in
/// TypeScript if it ever compared unparsed values. It does not: `fromServers` is typed
/// `Record<string, McpServerConfig>` and reaches that function through the same parse.
fn same_mcp(
    names: Option<&[String]>,
    target: &BTreeMap<String, McpServerConfig>,
    from_servers: Option<&BTreeMap<String, McpServerConfig>>,
) -> bool {
    if let Some(from_servers) = from_servers {
        return from_servers == target;
    }
    let left = names.unwrap_or(&[]);
    if left.len() != target.len() || !left.iter().eq(target.keys()) {
        return false;
    }
    // Same names, but nothing to compare the configs against: a rewritten command would be
    // invisible. Declare "changed" so the caller is asked to accept a restart it may not need,
    // rather than performing one it did not.
    left.is_empty()
}

// ------------------------------------------------------------------ endpoints

/// The environment variable a vendor reads for its API base URL.
///
/// There is no vendor-neutral mechanism for this — Anthropic's CLI reads `ANTHROPIC_BASE_URL`
/// and Codex reads `OPENAI_BASE_URL` — so `endpoint` is a first-class binding field that
/// materialises into `env` at spawn time rather than something callers are expected to spell per
/// vendor.
///
/// **`gemini`'s variable is the weakest of the three, and it is named here with that caveat.**
/// `GOOGLE_GEMINI_BASE_URL` is read by the `@google/genai` SDK that Gemini CLI embeds rather than
/// by the CLI itself, and it is honoured only under API-key auth — a cached OAuth session makes
/// the CLI reach Google's own endpoint regardless. So a `gemini` endpoint is best-effort: CADRE
/// puts the variable in the child's environment and cannot verify the child obeyed it. Named
/// anyway rather than dropped, because dropping it silently is the worse failure — a binding that
/// records an endpoint nothing was ever asked to use.
#[must_use]
pub fn endpoint_env(vendor: Vendor, endpoint: &str) -> BTreeMap<String, String> {
    // The variable is the provider descriptor's `endpoint_env` (`crate::providers`).
    let name = crate::providers::descriptor(vendor).endpoint_env;
    BTreeMap::from([(name.to_owned(), endpoint.to_owned())])
}

/// An endpoint with its credentials removed, for anything that leaves the daemon.
///
/// An endpoint is a URL a user typed, and URLs carry secrets in two places: `user:pass@`
/// userinfo and signed query parameters. The binding is flattened onto `SessionSummary`, which
/// is broadcast to every viewer of a shared machine, and into `binding_changed`, which is
/// archived — so the value that reaches those must not be the one handed to the subprocess. The
/// full endpoint stays in the daemon's own env for the agent.
///
/// A value with no `scheme://` is returned unchanged (borrowed, here): it is not CADRE's to
/// reinterpret, and mangling it would make the summary describe something that is not running.
///
/// String surgery rather than a URL parser, which in the TypeScript was forced (the package is
/// consumed by a browser client and must not touch a host global) and is kept here for a second
/// reason: a real parser normalises — case, default ports, percent-encoding, trailing dots — and
/// a summary that says something subtly other than what the user typed is the failure this
/// function exists to avoid. The byte offsets below all come from searches, so they land on
/// character boundaries and the arithmetic is the same arithmetic the UTF-16 version does.
#[must_use]
pub fn redact_endpoint(endpoint: &str) -> Cow<'_, str> {
    let Some(scheme_end) = endpoint.find("://") else {
        return Cow::Borrowed(endpoint);
    };
    let authority_start = scheme_end + "://".len();
    let authority_end = first_index_of(endpoint, &['/', '?', '#'], authority_start);
    let authority = &endpoint[authority_start..authority_end];
    // Userinfo runs to the LAST `@` — a password may legitimately contain one.
    let host = match authority.rfind('@') {
        Some(at) => &authority[at + 1..],
        None => authority,
    };
    // Everything from `?` on: signed URLs carry their credential in the query, and a fragment is
    // never needed to identify an endpoint.
    let tail = &endpoint[authority_end..];
    let query = first_index_of(tail, &['?', '#'], 0);
    Cow::Owned(format!(
        "{}{host}{}",
        &endpoint[..authority_start],
        &tail[..query]
    ))
}

/// The earliest of `needles` at or after `from`, or the length when none is present — the port
/// of a `Math.min` over several `indexOf` calls.
fn first_index_of(value: &str, needles: &[char], from: usize) -> usize {
    value[from..]
        .find(needles)
        .map_or(value.len(), |at| at + from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::{McpServerConfigStdio, SpawnArgs};
    use serde_json::json;

    fn sdk() -> BindingSpec {
        BindingSpec {
            vendor: Vendor::Claude,
            mode: SessionMode::Sdk,
            model: None,
            profile_id: None,
            permission_mode: None,
            endpoint: None,
            mcp: None,
            cols: None,
            rows: None,
        }
    }

    fn target() -> RebindTarget {
        RebindTarget {
            vendor: None,
            mode: None,
            model: None,
            profile_id: None,
            permission_mode: None,
            endpoint: None,
            mcp_servers: None,
            cols: None,
            rows: None,
            restart: None,
        }
    }

    fn stdio(command: &str) -> McpServerConfig {
        McpServerConfig::Stdio(McpServerConfigStdio {
            command: command.to_owned(),
            args: None,
            env: None,
            r#type: None,
        })
    }

    fn servers(entries: &[(&str, &str)]) -> BTreeMap<String, McpServerConfig> {
        entries
            .iter()
            .map(|(name, command)| ((*name).to_owned(), stdio(command)))
            .collect()
    }

    fn args(value: Value) -> ArgsRecord {
        match value {
            Value::Object(map) => map.into_iter().collect(),
            other => panic!("args must be an object, got {other}"),
        }
    }

    fn cli(vendor: Vendor, cli_args: Value) -> Option<&'static str> {
        let mut record = ArgsRecord::new();
        record.insert("cliArgs".to_owned(), cli_args);
        reserved_cli_flag(vendor, &record)
    }

    // ------------------------------------------------- the tables vs the artifact

    /// The one drift this port *can* mechanise: a vendor added in zod reaches the artifact, and
    /// the artifact is on disk at test time. `VENDORS` is hand-written, so without this a new
    /// vendor would be missing from [`terminal_capable_vendors`] with nothing to notice.
    #[test]
    fn vendors_match_the_artifact() {
        assert_eq!(
            artifact_enum("Vendor"),
            VENDORS.map(vendor_wire_name).to_vec()
        );
    }

    /// The same fence for modes: [`vendor_modes`] can only be a subset of what exists, and
    /// `acp`'s absence from every vendor is a *statement* (design §6 designs it, nothing
    /// implements it) that is only meaningful while `acp` is a real mode.
    #[test]
    fn every_mode_this_table_names_is_a_mode_the_artifact_has() {
        let modes = artifact_enum("SessionMode");
        assert_eq!(modes, vec!["sdk", "pty", "acp"]);
        for vendor in VENDORS {
            for mode in vendor_modes(vendor) {
                assert!(modes.contains(&mode_wire_name(mode).to_owned()));
            }
        }
        assert!(!vendor_can_run_mode(Vendor::Claude, SessionMode::Acp));
        assert!(!vendor_can_run_mode(Vendor::Codex, SessionMode::Acp));
    }

    /// The refusal sentences are built from `match`ed literals rather than from serde, so this
    /// asserts the shortcut against the generated renames it is a shortcut for.
    #[test]
    fn wire_names_agree_with_serde() {
        for vendor in VENDORS {
            assert_eq!(
                serde_json::to_value(vendor).unwrap(),
                json!(vendor_wire_name(vendor))
            );
        }
        for mode in [SessionMode::Sdk, SessionMode::Pty, SessionMode::Acp] {
            assert_eq!(
                serde_json::to_value(mode).unwrap(),
                json!(mode_wire_name(mode))
            );
        }
    }

    /// [`ArgsRecord`] is `SpawnArgs`'s *overflow*, and the reserved names are read out of it —
    /// so a reserved name that was also a modelled field would be lifted out of `extra` by
    /// serde and never seen. Neither is today; this is the fence that says so, because the
    /// failure would be silent and would be a security fence going quiet.
    #[test]
    fn reserved_keys_are_never_modelled_fields() {
        let modelled = serde_json::to_value(SpawnArgs {
            adapter_id: Some("a".to_owned()),
            cols: Some(80),
            endpoint: Some("e".to_owned()),
            env: Some(BTreeMap::new()),
            mcp_servers: Some(BTreeMap::new()),
            mode: Some(SessionMode::Sdk),
            model: Some("m".to_owned()),
            permission_mode: Some(PermissionMode::Ask),
            profile_id: None,
            rows: Some(24),
            extra: BTreeMap::new(),
        })
        .unwrap();
        let modelled = modelled.as_object().unwrap();
        for vendor in VENDORS {
            for key in reserved_arg_keys(vendor) {
                assert!(
                    !modelled.contains_key(key),
                    "{key} is a modelled SpawnArgs field"
                );
            }
        }
        assert!(!modelled.contains_key("cliArgs"));
    }

    fn artifact_enum(def: &str) -> Vec<String> {
        let artifact = std::fs::read_to_string(crate::artifact_path(crate::PERMISSIVE_ARTIFACT))
            .expect("the committed artifact is readable");
        let artifact: Value = serde_json::from_str(&artifact).expect("the artifact is JSON");
        artifact["$defs"][def]["enum"]
            .as_array()
            .unwrap_or_else(|| panic!("$defs/{def} has an enum"))
            .iter()
            .map(|value| value.as_str().expect("an enum of strings").to_owned())
            .collect()
    }

    // ------------------------------------------------------------- rebindTier

    #[test]
    fn is_none_when_nothing_changes_so_a_no_op_rebind_is_not_an_error() {
        assert_eq!(rebind_tier(&sdk(), &target(), true, None), None);
        let from = BindingSpec {
            model: Some("a".to_owned()),
            ..sdk()
        };
        let to = RebindTarget {
            model: Some("a".to_owned()),
            mode: Some(SessionMode::Sdk),
            ..target()
        };
        assert_eq!(rebind_tier(&from, &to, true, None), None);
    }

    #[test]
    fn charges_t0_for_a_model_change_only_when_the_agent_can_do_it_in_place() {
        let to = RebindTarget {
            model: Some("opus".to_owned()),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &to, true, None), Some(RebindTier::T0));
        // The portability ledger's "T0 may degrade to T1": no in-place mechanism means a
        // restart, and reporting T0 there would be exactly the silent toggle §4.2 forbids.
        assert_eq!(rebind_tier(&sdk(), &to, false, None), Some(RebindTier::T1));
    }

    #[test]
    fn a_provider_profile_change_requires_a_restart() {
        let from = BindingSpec {
            profile_id: Some("work".to_owned()),
            ..sdk()
        };
        let mut to = RebindTarget {
            profile_id: Some("personal".to_owned()),
            ..target()
        };
        assert_eq!(rebind_tier(&from, &to, true, None), Some(RebindTier::T1));
        to.profile_id = from.profile_id.clone();
        assert_eq!(rebind_tier(&from, &to, true, None), None);
    }

    #[test]
    fn charges_t1_for_mode_endpoint_and_mcp_set_changes() {
        let mode = RebindTarget {
            mode: Some(SessionMode::Pty),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &mode, true, None), Some(RebindTier::T1));
        let endpoint = RebindTarget {
            endpoint: Some("https://proxy.test".to_owned()),
            ..target()
        };
        assert_eq!(
            rebind_tier(&sdk(), &endpoint, true, None),
            Some(RebindTier::T1)
        );
        let mcp = RebindTarget {
            mcp_servers: Some(servers(&[("fs", "mcp-fs")])),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &mcp, true, None), Some(RebindTier::T1));
    }

    #[test]
    fn compares_mcp_configs_when_it_has_them_not_just_the_names() {
        // A server whose command or credential was rewritten under the same name needs the
        // restart just as much as a renamed one; name comparison alone would call it unchanged.
        let from = BindingSpec {
            mcp: Some(vec!["a".to_owned(), "b".to_owned()]),
            ..sdk()
        };
        let live = servers(&[("a", "a"), ("b", "b")]);
        let same = RebindTarget {
            mcp_servers: Some(servers(&[("b", "b"), ("a", "a")])),
            ..target()
        };
        assert_eq!(rebind_tier(&from, &same, true, Some(&live)), None);
        let rewritten = RebindTarget {
            mcp_servers: Some(servers(&[("a", "a"), ("b", "b2")])),
            ..target()
        };
        assert_eq!(
            rebind_tier(&from, &rewritten, true, Some(&live)),
            Some(RebindTier::T1)
        );
        let dropped = RebindTarget {
            mcp_servers: Some(servers(&[("a", "a")])),
            ..target()
        };
        assert_eq!(
            rebind_tier(&from, &dropped, true, Some(&live)),
            Some(RebindTier::T1)
        );
    }

    #[test]
    fn assumes_changed_when_it_has_only_names_to_go_on() {
        // The expensive answer is the safe one for a rule about not restarting silently.
        let from = BindingSpec {
            mcp: Some(vec!["a".to_owned()]),
            ..sdk()
        };
        let to = RebindTarget {
            mcp_servers: Some(servers(&[("a", "a")])),
            ..target()
        };
        assert_eq!(rebind_tier(&from, &to, true, None), Some(RebindTier::T1));
        // An empty target against an empty binding really is unchanged.
        let empty = RebindTarget {
            mcp_servers: Some(BTreeMap::new()),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &empty, true, None), None);
    }

    /// The fail-closed rule, which is the whole security argument of an *open* permission enum.
    ///
    /// `PermissionMode::Unknown` is reachable from the wire the moment a newer client names a mode
    /// this build has never heard of -- `read`, say, which this enum is deliberately not shipping
    /// yet. A gate that tested `mode != Ask` would take it as blanket permission.
    #[test]
    fn only_bypass_grants_everything_and_an_unknown_mode_never_does() {
        assert!(permission_mode_grants_all(Some(&PermissionMode::Bypass)));
        assert!(!permission_mode_grants_all(Some(&PermissionMode::Ask)));
        assert!(!permission_mode_grants_all(Some(&PermissionMode::Plan)));
        assert!(!permission_mode_grants_all(Some(&PermissionMode::Auto)));
        assert!(!permission_mode_grants_all(None));
        assert!(!permission_mode_grants_all(Some(&PermissionMode::from(
            "read".to_owned()
        ))));
        assert!(!permission_mode_grants_all(Some(&PermissionMode::from(
            "bypass all".to_owned()
        ))));
    }

    #[test]
    fn offers_cadres_own_gate_everywhere_and_plan_only_where_the_vendor_has_one() {
        for vendor in [Vendor::Claude, Vendor::Codex, Vendor::Gemini] {
            assert!(permission_mode_supported(vendor, &PermissionMode::Ask));
            assert!(permission_mode_supported(vendor, &PermissionMode::Bypass));
            assert!(permission_mode_refusal(vendor, &PermissionMode::Bypass).is_none());
        }
        assert!(permission_mode_supported(
            Vendor::Claude,
            &PermissionMode::Plan
        ));
        assert!(!permission_mode_supported(
            Vendor::Codex,
            &PermissionMode::Plan
        ));
        // The sentence names the vendor and says no other machine will do better, so a reader does
        // not go looking for one.
        let refusal = permission_mode_refusal(Vendor::Codex, &PermissionMode::Plan)
            .expect("codex has no plan mode");
        assert!(refusal.contains("Codex"), "{refusal}");
        assert!(refusal.contains("no other machine"), "{refusal}");
        // And an unknown mode is refused rather than acted on, saying which way it fails.
        let unknown =
            permission_mode_refusal(Vendor::Claude, &PermissionMode::from("read".to_owned()))
                .expect("an unknown mode is not supported");
        assert!(unknown.contains("goes to a person"), "{unknown}");
    }

    /// T0 and never T1, unlike `model` -- and asserted with `can_set_model_in_place: false`, which
    /// is the point: a daemon with no in-place *model* switch still changes this in place, because
    /// `ask`/`bypass` change what CADRE's own gate does and ask the vendor nothing.
    #[test]
    fn charges_t0_for_a_permission_mode_change_whatever_the_adapter_can_do() {
        let to = RebindTarget {
            permission_mode: Some(PermissionMode::Bypass),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &to, true, None), Some(RebindTier::T0));
        assert_eq!(rebind_tier(&sdk(), &to, false, None), Some(RebindTier::T0));
        let already = BindingSpec {
            permission_mode: Some(PermissionMode::Bypass),
            ..sdk()
        };
        assert_eq!(rebind_tier(&already, &to, true, None), None);
        // And it does not mask a restart the same target also asks for.
        let with_mode = RebindTarget {
            mode: Some(SessionMode::Pty),
            ..to.clone()
        };
        assert_eq!(
            rebind_tier(&sdk(), &with_mode, true, None),
            Some(RebindTier::T1)
        );
    }

    #[test]
    fn charges_t2_for_a_vendor_change() {
        let to = RebindTarget {
            vendor: Some(Vendor::Codex),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &to, true, None), Some(RebindTier::T2));
    }

    #[test]
    fn takes_the_most_expensive_tier_when_several_fields_change_at_once() {
        let to = RebindTarget {
            model: Some("opus".to_owned()),
            mode: Some(SessionMode::Pty),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &to, true, None), Some(RebindTier::T1));
        let to = RebindTarget {
            model: Some("opus".to_owned()),
            vendor: Some(Vendor::Codex),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &to, true, None), Some(RebindTier::T2));
    }

    /// The tier of a target that changes nothing and still kills a process.
    ///
    /// Every other rule prices a *difference*, which is why a restart cannot be reached by sending
    /// a binding back to itself — that is the `None` this starts from.
    #[test]
    fn charges_t1_for_an_explicit_restart_and_only_for_an_explicit_one() {
        assert_eq!(rebind_tier(&sdk(), &target(), true, None), None);
        let restart = RebindTarget {
            restart: Some(true),
            ..target()
        };
        assert_eq!(
            rebind_tier(&sdk(), &restart, true, None),
            Some(RebindTier::T1)
        );
        // `false` is indistinguishable from absent: the other fields decide the tier on their own.
        let declined = RebindTarget {
            restart: Some(false),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &declined, true, None), None);
        // And it does not hide a costlier change riding along with it.
        let with_vendor = RebindTarget {
            restart: Some(true),
            vendor: Some(Vendor::Codex),
            ..target()
        };
        assert_eq!(
            rebind_tier(&sdk(), &with_vendor, true, None),
            Some(RebindTier::T2)
        );
    }

    /// Not in the TypeScript's suite, and here because the Rust reading had a choice the
    /// TypeScript did not: `to.cols` is charged only for a binding that ends up a PTY.
    #[test]
    fn a_size_change_is_priced_only_for_a_terminal_binding() {
        let sized = RebindTarget {
            cols: Some(120),
            ..target()
        };
        assert_eq!(rebind_tier(&sdk(), &sized, true, None), None);
        let pty = BindingSpec {
            mode: SessionMode::Pty,
            cols: Some(80),
            ..sdk()
        };
        assert_eq!(rebind_tier(&pty, &sized, true, None), Some(RebindTier::T1));
        let same = RebindTarget {
            cols: Some(80),
            ..target()
        };
        assert_eq!(rebind_tier(&pty, &same, true, None), None);
        // Entering a terminal *and* naming a size is still one restart.
        let entering = RebindTarget {
            mode: Some(SessionMode::Pty),
            cols: Some(120),
            ..target()
        };
        assert_eq!(
            rebind_tier(&sdk(), &entering, true, None),
            Some(RebindTier::T1)
        );
    }

    #[test]
    fn orders_the_tiers_by_cost() {
        assert!(tier_exceeds(RebindTier::T1, RebindTier::T0));
        assert!(!tier_exceeds(RebindTier::T0, RebindTier::T1));
        assert!(!tier_exceeds(RebindTier::T0, RebindTier::T0));
        assert!(tier_exceeds(RebindTier::T3, RebindTier::T2));
        assert_eq!(max_tier(RebindTier::T0, RebindTier::T2), RebindTier::T2);
        assert_eq!(max_tier(RebindTier::T3, RebindTier::T1), RebindTier::T3);
    }

    #[test]
    fn sorts_names_so_a_binding_mcp_identity_is_order_independent() {
        assert_eq!(
            mcp_names(Some(&servers(&[("z", "z"), ("a", "a")]))),
            Some(vec!["a".to_owned(), "z".to_owned()])
        );
        assert_eq!(mcp_names(None), None);
    }

    /// The one input where this port's answer differs from the TypeScript's, measured rather than
    /// reasoned about. See [`mcp_names`] for why it is recorded instead of corrected.
    #[test]
    fn mcp_name_order_is_utf8_and_that_is_a_stated_divergence() {
        let private_use = "\u{E000}";
        let astral = "\u{10000}";
        assert_eq!(
            mcp_names(Some(&servers(&[(private_use, "a"), (astral, "b")]))),
            Some(vec![private_use.to_owned(), astral.to_owned()]),
            "UTF-8 byte order; `.sort()` in JavaScript puts the astral name first"
        );
        // The JavaScript verdict, spelled out so the divergence is legible without running node:
        // as UTF-16 code units the astral name is the surrogate pair D800 DC00, which sorts before
        // E000.
        assert!("\u{10000}".encode_utf16().next() < "\u{E000}".encode_utf16().next());
        // ...and Rust is self-consistent regardless: `same_mcp` compares a list this function
        // produced against the same map's keys, so both operands use the same order.
        let names = mcp_names(Some(&servers(&[(private_use, "a"), (astral, "b")]))).unwrap();
        let same = RebindTarget {
            mcp_servers: Some(servers(&[(astral, "b"), (private_use, "a")])),
            ..target()
        };
        let from = BindingSpec {
            mcp: Some(names),
            ..sdk()
        };
        let live = servers(&[(private_use, "a"), (astral, "b")]);
        assert_eq!(rebind_tier(&from, &same, true, Some(&live)), None);
    }

    // -------------------------------------------------------------- endpoints

    #[test]
    fn names_the_variable_each_vendor_actually_reads() {
        assert_eq!(
            endpoint_env(Vendor::Claude, "https://p.test"),
            BTreeMap::from([("ANTHROPIC_BASE_URL".to_owned(), "https://p.test".to_owned())])
        );
        assert_eq!(
            endpoint_env(Vendor::Codex, "https://p.test"),
            BTreeMap::from([("OPENAI_BASE_URL".to_owned(), "https://p.test".to_owned())])
        );
        assert_eq!(
            endpoint_env(Vendor::Gemini, "https://p.test"),
            BTreeMap::from([(
                "GOOGLE_GEMINI_BASE_URL".to_owned(),
                "https://p.test".to_owned()
            )])
        );
    }

    /// Gemini's reserved flags guard the **approval gate**, not conversation identity, so the
    /// refusal must not send the reader to `args.resume` — a door that does not exist for it.
    #[test]
    fn a_gemini_refusal_names_the_approval_gate_rather_than_a_resume_door() {
        let mut args = ArgsRecord::new();
        args.insert("cliArgs".to_owned(), json!(["-y"]));
        assert_eq!(reserved_cli_flag(Vendor::Gemini, &args), Some("-y"));
        let refusal = reserved_cli_flag_refusal("-y", Vendor::Gemini);
        assert!(refusal.contains("permission prompting"), "{refusal}");
        assert!(!refusal.contains("args.resume"), "{refusal}");
    }

    /// The value-attaching table exists here to prevent a **false** refusal: `-pyolo` is
    /// `--prompt yolo`, and a scan that did not stop at `p` would refuse it for its `y`.
    #[test]
    fn a_gemini_prompt_that_merely_contains_a_reserved_short_is_not_refused() {
        let mut args = ArgsRecord::new();
        args.insert("cliArgs".to_owned(), json!(["-pyolo"]));
        assert_eq!(reserved_cli_flag(Vendor::Gemini, &args), None);
    }

    #[test]
    fn strips_userinfo_and_query_which_is_where_a_url_keeps_its_secrets() {
        assert_eq!(
            redact_endpoint("https://key:s3cret@proxy.test/v1?token=abc#frag"),
            "https://proxy.test/v1"
        );
        assert_eq!(
            redact_endpoint("https://user@proxy.test/v1"),
            "https://proxy.test/v1"
        );
        assert_eq!(
            redact_endpoint("https://proxy.test:8443/v1"),
            "https://proxy.test:8443/v1"
        );
    }

    #[test]
    fn takes_userinfo_to_the_last_at_since_a_password_may_contain_one() {
        assert_eq!(
            redact_endpoint("https://user:p@ss@proxy.test/v1"),
            "https://proxy.test/v1"
        );
    }

    #[test]
    fn leaves_a_value_it_cannot_parse_alone_rather_than_describing_something_else() {
        assert_eq!(redact_endpoint("not-a-url"), "not-a-url");
        // Borrowed, which is the observable half of "returned unchanged".
        assert!(matches!(redact_endpoint("not-a-url"), Cow::Borrowed(_)));
    }

    // ------------------------------------------------------- reservedCliFlag

    /// Every entry checked against `claude --help` (2.1.218) rather than remembered.
    /// `--from-pr` is the one the CLI-side list never had.
    ///
    /// `--bare` is the one entry that is **not** in `binding.ts`. It is here because the bypass
    /// was measured rather than read: with a `PreToolUse` hook supplied through `--settings`,
    /// adding `--bare` stopped the hook firing while the tool still ran. The table's own comment
    /// carries both transcripts. This assertion is therefore also the record of a deliberate
    /// divergence — if the TypeScript gains the row, only the comment changes.
    #[test]
    fn names_the_identity_flags_claude_actually_has() {
        let mut flags = reserved_cli_flags(Vendor::Claude).to_vec();
        flags.sort_unstable();
        assert_eq!(
            flags,
            vec![
                "--",
                "--bare",
                "--continue",
                "--fork-session",
                "--from-pr",
                "--permission-prompt-tool",
                "--resume",
                "--safe-mode",
                "--session-id",
                "--setting-sources",
                "--settings",
                "-c",
                "-r",
            ]
        );
    }

    /// The approval hook cannot be replaced through the raw argv escape hatch.
    #[test]
    fn refuses_a_caller_supplied_settings_which_would_displace_the_approval_hook() {
        assert_eq!(
            cli(Vendor::Claude, json!(["--settings", "/tmp/mine.json"])),
            Some("--settings")
        );
        assert_eq!(
            cli(Vendor::Claude, json!(["--settings={}"])),
            Some("--settings")
        );
        assert_eq!(
            cli(Vendor::Claude, json!(["--setting-sources", "user"])),
            Some("--setting-sources")
        );
        // `--` is the one that makes "append CADRE's --settings last" insufficient on its own,
        // and it was measured before it was believed: `claude -- --version` printed no version
        // and started a session, so everything after `--` is prompt text.
        assert_eq!(cli(Vendor::Claude, json!(["--"])), Some("--"));
        assert_eq!(
            cli(Vendor::Claude, json!(["--verbose", "--", "hello"])),
            Some("--")
        );
        // Codex has no hook mechanism and no adapter feeding it `cliArgs`.
        assert_eq!(cli(Vendor::Codex, json!(["--settings", "x"])), None);
        assert_eq!(cli(Vendor::Codex, json!(["--"])), None);
    }

    #[test]
    fn finds_a_reserved_flag_wherever_it_sits_and_treats_flag_equals_value_as_the_flag() {
        assert_eq!(
            cli(Vendor::Claude, json!(["--resume", "x"])),
            Some("--resume")
        );
        assert_eq!(
            cli(Vendor::Claude, json!(["--verbose", "--from-pr", "7"])),
            Some("--from-pr")
        );
        assert_eq!(
            cli(Vendor::Claude, json!(["--resume=abc"])),
            Some("--resume")
        );
        assert_eq!(cli(Vendor::Claude, json!(["-r"])), Some("-r"));
    }

    #[test]
    fn sees_a_short_flag_with_its_value_attached() {
        // Measured, not assumed: `claude --session-id <uuid> -r<uuid>` refused to start, so
        // `-r<value>` really is `--resume <value>` even though the token equals neither `-r` nor
        // `-r=…`.
        assert_eq!(
            cli(
                Vendor::Claude,
                json!(["-r99999999-2222-4333-8444-555555555555"])
            ),
            Some("-r")
        );
    }

    #[test]
    fn sees_a_short_flag_inside_a_cluster_and_stops_where_the_cluster_stops_being_flags() {
        // `-pc` produced the same refusal from the real CLI, so shorts do cluster.
        assert_eq!(cli(Vendor::Claude, json!(["-pc"])), Some("-c"));
        assert_eq!(cli(Vendor::Claude, json!(["-hvpc"])), Some("-c"));
        // ...and `-dc` / `-wcr` both started normally, so a value-taking short swallows the rest
        // of its token. Scanning past one would refuse `--worktree cache` for containing a `c`.
        assert_eq!(cli(Vendor::Claude, json!(["-dc"])), None);
        assert_eq!(cli(Vendor::Claude, json!(["-wcache"])), None);
        assert_eq!(cli(Vendor::Claude, json!(["-ncritical-run"])), None);
        // A bare value that happens to start with a letter is not a cluster at all.
        assert_eq!(cli(Vendor::Claude, json!(["--add-dir", "create"])), None);
    }

    #[test]
    fn passes_everything_else_through_because_cli_args_is_still_the_escape_hatch() {
        assert_eq!(
            cli(Vendor::Claude, json!(["--verbose", "--add-dir", "/x"])),
            None
        );
        assert_eq!(reserved_cli_flag(Vendor::Claude, &ArgsRecord::new()), None);
        // Not an array of strings: nothing to scan, and this must not panic on a hostile record.
        assert_eq!(cli(Vendor::Claude, json!("--resume")), None);
        assert_eq!(cli(Vendor::Claude, json!([1, null])), None);
        assert_eq!(
            cli(Vendor::Claude, json!([{ "cliArgs": ["--resume"] }])),
            None
        );
        // A non-string element does not stop the scan reaching a string after it.
        assert_eq!(
            cli(Vendor::Claude, json!([1, "--resume"])),
            Some("--resume")
        );
    }

    #[test]
    fn is_per_vendor_codex_dash_c_is_config_and_codex_names_no_identity_flag() {
        // codex (0.147.0) resumes and forks through *subcommands*, and its interactive flag list
        // carries no identity flag — so reserving bare words there would refuse a legal prompt.
        assert!(reserved_cli_flags(Vendor::Codex).is_empty());
        assert_eq!(cli(Vendor::Codex, json!(["-c", "model=o3"])), None);
        assert_eq!(cli(Vendor::Codex, json!(["--resume", "x"])), None);
    }

    /// The spellings a "different spelling" attack would reach for, each with the verdict the
    /// TypeScript gives — this is a fence, so the ways *past* it are the test.
    #[test]
    fn the_spellings_that_do_not_reach_the_table_are_the_ones_the_cli_also_refuses() {
        // Case: `Set.has` is case-sensitive in TypeScript and so is `commander`'s option table,
        // so `--RESUME` is an unknown option to the vendor rather than a resume. Refusing it
        // here would diverge from the TypeScript for no gain; accepting it is what that costs.
        assert_eq!(cli(Vendor::Claude, json!(["--RESUME", "x"])), None);
        assert_eq!(cli(Vendor::Claude, json!(["-R"])), None);
        // A separator that is not `=`: `--resume:x` and `--resume x` are different tokens, and
        // only the second is a flag the vendor acts on — which the space-separated case covers.
        assert_eq!(cli(Vendor::Claude, json!(["--resume:x"])), None);
        // Leading whitespace makes the token a positional for `commander` too (it tests
        // `startsWith("-")` exactly as this does), so both sides agree it is prompt text.
        assert_eq!(cli(Vendor::Claude, json!([" --resume", "x"])), None);
        // A single dash is not a flag in either reading.
        assert_eq!(cli(Vendor::Claude, json!(["-"])), None);
        // Repeats: the *first* reserved flag is reported, and a later one does not hide it.
        assert_eq!(
            cli(
                Vendor::Claude,
                json!(["--resume", "a", "--continue", "--resume", "b"])
            ),
            Some("--resume")
        );
        // After `--` the vendor would treat these as prompt text; refusing anyway is the
        // deliberate over-eagerness, and `--` itself is what is reported.
        assert_eq!(cli(Vendor::Claude, json!(["--", "--resume"])), Some("--"));
        // A reserved spelling in another flag's value position is refused for the same reason.
        assert_eq!(
            cli(Vendor::Claude, json!(["--model", "--resume"])),
            Some("--resume")
        );
        // `-c=x` is not a long option, so it is scanned as a cluster and the `c` is caught.
        assert_eq!(cli(Vendor::Claude, json!(["-c=x"])), Some("-c"));
        // An empty token and an empty array reach nothing.
        assert_eq!(cli(Vendor::Claude, json!([""])), None);
        assert_eq!(cli(Vendor::Claude, json!([])), None);
    }

    #[test]
    fn explains_the_refusal_by_naming_the_modelled_door() {
        let claude = reserved_cli_flag_refusal("--resume", Vendor::Claude);
        assert!(claude.contains("--resume is reserved by the daemon"));
        assert!(claude.contains("args.resume"));
        assert!(claude.contains("conversationId"));
        assert!(
            reserved_cli_flag_refusal("--resume", Vendor::Codex).contains("args.resumeThreadId")
        );
    }

    // ------------------------------------------------------ reservedSpawnArg

    #[test]
    fn refuses_persist_session_false_the_hatch_reserved_cli_flag_cannot_see() {
        // `cliArgs` is an argv array; this is a structured SDK option key that the claude
        // adapter spreads straight into the SDK's own intake.
        let record = args(json!({ "persistSession": false }));
        assert_eq!(reserved_cli_flag(Vendor::Claude, &record), None);
        assert_eq!(
            reserved_spawn_arg(Vendor::Claude, &record),
            Some("persistSession")
        );
        assert_eq!(reserved_arg_keys(Vendor::Claude), vec!["persistSession"]);
    }

    #[test]
    fn judges_the_value_not_the_key_so_the_sdk_default_stays_legal() {
        for legal in [
            json!({ "persistSession": true }),
            json!({}),
            json!({ "persistSession": 0 }),
        ] {
            assert_eq!(reserved_spawn_arg(Vendor::Claude, &args(legal)), None);
        }
        // Only `false` — a truthy-but-odd value is not the documented off switch.
        assert_eq!(
            reserved_spawn_arg(Vendor::Claude, &args(json!({ "persistSession": "false" }))),
            None
        );
        assert_eq!(
            reserved_spawn_arg(Vendor::Claude, &args(json!({ "persistSession": null }))),
            None
        );
    }

    #[test]
    fn the_branch_cut_keys_are_the_daemons_alone_whatever_their_value() {
        for key in ["resumeSessionAt", "forkThreadId", "forkLastTurnId"] {
            for value in [json!("x"), json!(null), json!(false)] {
                let mut record = args(json!({}));
                record.insert(key.to_string(), value);
                assert_eq!(reserved_branch_arg(&record), Some(key));
            }
        }
        assert_eq!(reserved_branch_arg(&args(json!({ "resume": "s" }))), None);
        assert!(reserved_branch_arg_refusal("forkThreadId").contains("session.branch"));
    }

    #[test]
    fn codex_reserves_the_internal_probe_persistence_toggle() {
        assert_eq!(reserved_arg_keys(Vendor::Codex), vec!["persistSession"]);
        assert_eq!(
            reserved_spawn_arg(Vendor::Codex, &args(json!({ "persistSession": false }))),
            Some("persistSession")
        );
        assert_eq!(
            reserved_spawn_arg(Vendor::Codex, &args(json!({ "persistSession": true }))),
            None
        );
    }

    #[test]
    fn explains_that_the_refusal_is_about_durability() {
        let message = reserved_spawn_arg_refusal("persistSession", Vendor::Claude);
        assert!(message.contains("args.persistSession is reserved by the daemon"));
        // Both layers named, because the loss is invisible at spawn and shows up much later.
        assert!(message.contains("vault"));
        assert!(message.contains("rebind"));
    }

    // ------------------------------------------------------- machine capability

    #[test]
    fn distinguishes_not_advertised_from_none() {
        let claude_pty = [MachineCapability {
            vendor: Vendor::Claude,
            mode: SessionMode::Pty,
        }];
        let claude_sdk = [MachineCapability {
            vendor: Vendor::Claude,
            mode: SessionMode::Sdk,
        }];
        let codex_pty = [MachineCapability {
            vendor: Vendor::Codex,
            mode: SessionMode::Pty,
        }];
        assert!(!advertises_mode(None, Vendor::Claude, SessionMode::Pty));
        assert!(!advertises_mode(
            Some(&[]),
            Vendor::Claude,
            SessionMode::Pty
        ));
        assert!(!advertises_mode(
            Some(&claude_sdk),
            Vendor::Claude,
            SessionMode::Pty
        ));
        assert!(advertises_mode(
            Some(&claude_pty),
            Vendor::Claude,
            SessionMode::Pty
        ));
        // Vendor and mode both have to match.
        assert!(!advertises_mode(
            Some(&codex_pty),
            Vendor::Claude,
            SessionMode::Pty
        ));
    }

    // ----------------------------------------------------- the terminal boundary

    #[test]
    fn keeps_the_terminal_boundary_in_one_place() {
        // **D9: `pty` is gated out for Preview, and `pty/` is retained.** The mode still exists
        // and the adapter still compiles; what changed is that no vendor advertises it, so every
        // surface that reads this table stops offering a terminal at once.
        assert!(!vendor_can_run_mode(Vendor::Claude, SessionMode::Pty));
        assert!(!vendor_can_run_mode(Vendor::Codex, SessionMode::Pty));
        assert_eq!(terminal_capable_vendors(), Vec::<Vendor>::new());
        assert!(vendor_can_run_mode(Vendor::Codex, SessionMode::Sdk));
        assert!(!vendor_can_run_mode(Vendor::Claude, SessionMode::Acp));
    }

    #[test]
    fn gemini_runs_in_acp_and_nothing_else() {
        // D11's first ACP batch. `sdk` names the vendor's own Agent SDK driven as a subprocess,
        // which CADRE does not do for Gemini; the ACP client adapter is the whole driver.
        assert_eq!(vendor_modes(Vendor::Gemini), vec![SessionMode::Acp]);
        assert!(vendor_can_run_mode(Vendor::Gemini, SessionMode::Acp));
        assert!(!vendor_can_run_mode(Vendor::Gemini, SessionMode::Sdk));
        assert!(!vendor_can_run_mode(Vendor::Gemini, SessionMode::Pty));
    }

    #[test]
    fn says_a_codex_terminal_is_cadres_boundary_and_names_what_it_can_be_instead() {
        let refusal = mode_refusal(Vendor::Codex, SessionMode::Pty, &[SessionMode::Sdk]);
        assert_eq!(refusal.reason, ModeRefusalReason::VendorHasNoAdapter);
        assert_eq!(refusal.reason.as_str(), "vendor-has-no-adapter");
        assert!(refusal.message.contains("cannot run in a terminal"));
        assert!(refusal.message.contains("chat (sdk) binding"));
        // The one thing it must not say: no daemon anywhere has this adapter.
        assert!(!refusal.message.contains("on this daemon"));
    }

    #[test]
    fn says_a_claude_terminal_is_gated_for_preview_rather_than_absent_forever() {
        // A gate is a product decision, so "another machine may offer one" would be a lie; but so
        // would "no terminal adapter exists", since `pty/` is retained and the gate is one row.
        let refusal = mode_refusal(Vendor::Claude, SessionMode::Pty, &[SessionMode::Sdk]);
        assert_eq!(refusal.reason, ModeRefusalReason::VendorHasNoAdapter);
        assert!(refusal.message.contains("Preview"));
        assert!(!refusal.message.contains("on this daemon"));
    }

    #[test]
    fn a_daemon_with_no_adapters_at_all_says_none_rather_than_nothing() {
        // `sdk` rather than `pty`, now that `pty` is refused as the product's boundary before the
        // per-daemon arm is ever reached.
        let refusal = mode_refusal(Vendor::Claude, SessionMode::Sdk, &[]);
        assert_eq!(refusal.reason, ModeRefusalReason::NotRegisteredHere);
        assert!(refusal.message.contains("(it has: none for claude)"));
    }

    /// **D12: mirror take-over is unsupported for ACP-vendored sessions**, refused by name.
    ///
    /// The cause is upstream of the protocol: discovery finds sessions by tailing vendor
    /// transcript files, and an ACP agent need not write one.
    #[test]
    fn an_acp_vendor_is_refused_a_take_over_by_name() {
        let refusal = takeover_refusal(Vendor::Gemini).expect("an ACP vendor cannot be adopted");
        assert_eq!(refusal.reason, ModeRefusalReason::TakeoverNotSupported);
        assert_eq!(refusal.reason.as_str(), "takeover-not-supported");
        assert!(refusal.message.contains("gemini"));
        assert!(refusal.message.contains("transcript"));
    }

    /// A subagent is refused for every vendor, native ones included: the cause is the child, not
    /// the driver.
    #[test]
    fn a_subagent_is_refused_by_name_for_a_native_vendor() {
        let refusal = subagent_refusal(Vendor::Claude);
        assert_eq!(refusal.reason, ModeRefusalReason::SubagentReadOnly);
        assert_eq!(refusal.reason.as_str(), "subagent-read-only");
        assert!(refusal.message.contains("Claude"));
        assert!(refusal.message.contains("parent chat"));
    }

    #[test]
    fn the_two_native_vendors_can_still_be_taken_over() {
        assert!(takeover_refusal(Vendor::Claude).is_none());
        assert!(takeover_refusal(Vendor::Codex).is_none());
    }

    /// The refusal keys on the *mode table*, not on a vendor literal, so a second ACP vendor
    /// inherits it rather than reaching a take-over path nobody considered for it.
    #[test]
    fn every_acp_vendor_is_refused_a_take_over() {
        for vendor in VENDORS {
            assert_eq!(
                takeover_refusal(vendor).is_some(),
                vendor_can_run_mode(vendor, SessionMode::Acp),
                "{}",
                vendor_wire_name(vendor)
            );
        }
    }

    #[test]
    fn an_acp_refusal_is_the_products_boundary_and_does_not_borrow_the_terminal_sentence() {
        let refusal = mode_refusal(Vendor::Claude, SessionMode::Acp, &[SessionMode::Sdk]);
        assert_eq!(refusal.reason, ModeRefusalReason::VendorHasNoAdapter);
        assert_eq!(
            refusal.message,
            "CADRE has no acp adapter for claude, so this conversation cannot run in acp mode. \
             Claude runs in: sdk."
        );
    }
}

#[cfg(test)]
mod bare_probe_tests {
    use super::*;

    /// `--bare` suppresses a `--settings`-provided `PreToolUse` hook, which is CADRE's approval
    /// gate. Measured on `claude 2.1.218`: with the flag the hook never fired and the tool still
    /// ran. See the table's comment for the two runs.
    ///
    /// This is a deliberate divergence from `binding.ts`, so the test says so — if the
    /// TypeScript ever gains the row, this stops being a divergence and the comment should go,
    /// but the assertion stays.
    fn with_cli_args(vendor: Vendor, args: &[&str]) -> Option<&'static str> {
        let mut record = ArgsRecord::new();
        record.insert(
            "cliArgs".to_owned(),
            Value::Array(
                args.iter()
                    .map(|a| Value::String((*a).to_owned()))
                    .collect(),
            ),
        );
        reserved_cli_flag(vendor, &record)
    }

    #[test]
    fn bare_is_reserved_because_it_silently_disables_the_approval_gate() {
        assert_eq!(with_cli_args(Vendor::Claude, &["--bare"]), Some("--bare"));
        // Still refused when it is not the first token. `--bare` is long-form only, so there is
        // no attached-value or cluster spelling to cover.
        assert_eq!(
            with_cli_args(Vendor::Claude, &["--verbose", "--bare"]),
            Some("--bare"),
        );
        // Codex has no such flag and must not inherit the row.
        assert_eq!(with_cli_args(Vendor::Codex, &["--bare"]), None);
    }

    /// #893: a reserved gate flag is refused for the gate's reason, not the identity one.
    #[test]
    fn a_gate_flag_is_refused_for_the_gate_s_reason() {
        for flag in [
            "--permission-prompt-tool",
            "--safe-mode",
            "--bare",
            "--settings",
        ] {
            let refusal = reserved_cli_flag_refusal(flag, Vendor::Claude);
            assert!(refusal.contains("approval"), "{flag}: {refusal}");
            assert!(!refusal.contains("args.resume"), "{flag}: {refusal}");
        }
        assert!(reserved_cli_flag_refusal("--resume", Vendor::Claude).contains("args.resume"));
        assert_eq!(
            with_cli_args(Vendor::Claude, &["--safe-mode"]),
            Some("--safe-mode")
        );
    }

    /// #893: the SDK path's gate is `--permission-prompt-tool stdio`, and a second one in `cliArgs`
    /// would route prompts away from CADRE with nothing in the resolved mode to show it.
    #[test]
    fn permission_prompt_tool_is_reserved_because_it_names_the_approval_gate() {
        assert_eq!(
            with_cli_args(
                Vendor::Claude,
                &["--permission-prompt-tool", "mcp__x__allow"]
            ),
            Some("--permission-prompt-tool"),
        );
        assert_eq!(
            with_cli_args(Vendor::Claude, &["--permission-prompt-tool=mcp__x__allow"]),
            Some("--permission-prompt-tool"),
        );
        assert_eq!(
            with_cli_args(Vendor::Codex, &["--permission-prompt-tool"]),
            None
        );
    }

    /// "Approve for me" (owner, 2026-10-24): the vendor's reviewer, offered where one exists,
    /// entered as `auto` and left as `default`, and the owner's to choose.
    #[test]
    fn approve_for_me_is_the_vendors_reviewer() {
        assert!(permission_mode_supported(
            Vendor::Claude,
            &PermissionMode::Auto
        ));
        assert!(permission_mode_supported(
            Vendor::Codex,
            &PermissionMode::Auto
        ));
        assert!(!permission_mode_supported(
            Vendor::Gemini,
            &PermissionMode::Auto
        ));
        assert!(
            permission_mode_refusal(Vendor::Gemini, &PermissionMode::Auto)
                .expect("refused")
                .contains("Approve for me")
        );
        assert_eq!(
            vendor_spawn_permission_mode(&PermissionMode::Auto),
            Some("auto")
        );
        assert_eq!(
            vendor_permission_mode_change(Some(&PermissionMode::Ask), &PermissionMode::Auto),
            Some("auto")
        );
        assert_eq!(
            vendor_permission_mode_change(Some(&PermissionMode::Auto), &PermissionMode::Ask),
            Some("default")
        );
        assert_eq!(
            vendor_permission_mode_change(Some(&PermissionMode::Auto), &PermissionMode::Bypass),
            Some("default"),
            "leaving the reviewer for CADRE's bypass still takes the vendor out of it"
        );
        assert!(permission_mode_owner_only(&PermissionMode::Auto));
        assert!(permission_mode_owner_only(&PermissionMode::Bypass));
        assert!(!permission_mode_owner_only(&PermissionMode::Ask));
    }
}
