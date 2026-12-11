//! The command paths: spawn, write intent, turn arbitration, approvals, take-over and teardown.
//!
//! Split from `manager.rs` only for length. The lock discipline is the same one stated in `lib.rs`:
//! state is mutated inside `with_state`, agent handles are cloned out and awaited afterwards.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use kax_protocol::binding::{
    endpoint_env, mcp_names, permission_mode_grants_all, permission_mode_owner_only,
    permission_mode_refusal, reserved_cli_flag, reserved_cli_flag_refusal, reserved_spawn_arg,
    reserved_spawn_arg_refusal, vendor_spawn_permission_mode,
};
use kax_protocol::generated::{
    BindingSpec, EventKind, InjectedSpanKind, McpServerConfig, PermissionDecision,
    PermissionDecisionScope, PermissionWithdrawalCause, RebindTarget, RebindTier, Role,
    SessionActivityState, SessionInput, SessionInterrupt, SessionLifecycleChange,
    SessionMcpRefresh, SessionMode, SessionQueueClear, SessionQueueDefer, SessionQueueFlush,
    SessionQueueRemove, SessionQueueSteer, SessionSetPermissionMode, SessionSpawn, SessionState,
    SessionStatus, SessionSubagentBackground, SessionSubagentInput, SessionSubagentStop,
    SessionSummary, SessionTakeover, SpawnArgs, Vendor, Viewer,
};
use kax_protocol::lifecycle::Operation as LifecycleOperation;
use serde_json::{json, Value};

use crate::adapter::{AgentAdapter, AgentError, SpawnOptions, StartedAgent};
use crate::manager::{ReplyContext, SessionManager};
use crate::state::{
    apply_binding, basename, identity_of, redact_binding, spawned_summary, AnswerItem, Connection,
    DeferredMirror, LiveConversation, LiveMirror, MirrorFactory, Origin,
};

#[derive(serde::Serialize, serde::Deserialize)]
struct DeferredHandover {
    text: String,
    summary: SessionSummary,
    owner_user_id: String,
    binding_id: Option<String>,
    #[serde(default)]
    attempted_native_id: Option<String>,
}

fn mark_handover_attempt(
    state: &mut crate::state::State,
    session_id: &str,
    native_id: Option<String>,
) -> bool {
    let Some(mut saved) = state
        .session_meta
        .get(session_id)
        .and_then(|row| row.pending_branch_seed.as_deref())
        .and_then(|text| serde_json::from_str::<DeferredHandover>(text).ok())
    else {
        return false;
    };
    saved.attempted_native_id = native_id;
    let now = state.now();
    state.session_meta.set_pending_branch_seed(
        session_id,
        Some(&serde_json::to_string(&saved).expect("serializable handover")),
        &now,
    );
    true
}

/// Which refused directory this `cwd` is inside, if any.
///
/// **A usability guard, not the boundary.** `kax_fs::FsAuthorizer::with_protected_roots` is what
/// actually stops the UI reading these paths, and it does so above the grants and with a `realpath`
/// pass. This one exists so the refusal arrives when the session is started rather than later, as
/// files that will not open — so it is deliberately the cheap comparison, and a link into a refused
/// directory getting a session started here costs nothing that the authorizer does not still refuse.
///
/// Case-folded on Windows, where two spellings of a path are one directory. Both sides are
/// separator-normalised and `.`/`..` are collapsed first, so `…/worktrees/..` is recognised as the
/// state directory it resolves to.
///
/// **What it therefore misses, stated so nobody widens it by accident**: a cwd that reaches the
/// protected directory through a symlink, and a UNC path whose share root this `..` handling would
/// happily pop past. Both mean a session starts and its files then will not open — the exact
/// outcome this guard softens rather than the one it prevents. Making it exact means resolving
/// paths here too, which is the authorizer's job and is already done there; duplicating it would be
/// a second copy of a security decision, which is worse than an approximate hint in front of an
/// exact rule.
/// What a failed launch says, in words a person can act on.
///
/// The commonest cause by far is a working directory that has gone - a removed git worktree, a
/// deleted scratch folder - and a vendor resumes a conversation from that directory, so there is
/// nowhere else to start it. The OS reports that as a bare "No such file or directory (os error
/// 2)", with nothing to say *which* file, and that is what people read when they typed into such a
/// conversation. Checked only after the launch failed, so a launch that works never touches disk.
///
/// Only a path that is **not there at all** is blamed: a file in its place, or a permission error
/// reading it, is a different problem with a different fix, so those keep the original error. And
/// the original error is kept after the diagnosis rather than replaced, because the folder is the
/// first thing in the way, not necessarily the only one.
pub(crate) fn launch_failure_message(error: &str, cwd: &str) -> String {
    if cwd.is_empty() {
        return error.to_string();
    }
    let missing = matches!(
        std::fs::metadata(cwd),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound
    );
    if !missing {
        return error.to_string();
    }
    format!(
        "the folder this conversation runs in, {cwd}, no longer exists, so it cannot be \
         started; restore that folder to continue it ({error})"
    )
}

/// Where a conversation whose folder has gone can be resumed instead, or `None` when its folder is
/// still there.
///
/// A vendor resumes a conversation by its id from any directory (Claude finds the transcript and
/// files the continuation under the new folder; Codex resumes by thread id), so a deleted folder
/// does not end the conversation - only the place it runs in has to change. The nearest ancestor
/// that still exists, stepping **out of hidden folders**: a removed `<repo>/.claude/worktrees/x` lands
/// on `<repo>`, the repository the worktree belonged to, rather than on the tool's bookkeeping
/// directory beside it.
///
/// Only a path that is truly gone (`NotFound`) is moved; a file in its place or a folder that
/// cannot be read is a different problem, which the launch reports in its own words.
/// The status phase a resumed conversation reports when its folder had gone. See [`resume_folder`].
pub const CWD_RELOCATED_PHASE: &str = "cwd_relocated";

pub(crate) fn resume_folder(cwd: &str) -> Option<String> {
    if cwd.is_empty() {
        return None;
    }
    match std::fs::metadata(cwd) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        _ => return None,
    }
    let mut candidate = std::path::Path::new(cwd).parent()?;
    while !candidate.is_dir() {
        candidate = candidate.parent()?;
    }
    // Out of the agents' own bookkeeping folders - where their worktrees live - and no others: a
    // repository that is itself a dot-folder (`~/.dotfiles`) is still a place to work. The
    // outermost one wins, so `<repo>/.claude/worktrees` lands on `<repo>`.
    let mut out = candidate.to_path_buf();
    for ancestor in candidate.ancestors() {
        let bookkeeping = ancestor
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| BOOKKEEPING_FOLDERS.contains(&name));
        if bookkeeping {
            if let Some(parent) = ancestor.parent() {
                out = parent.to_path_buf();
            }
        }
    }
    Some(out.to_string_lossy().into_owned())
}

/// The folders an agent keeps its own worktrees and state in, which a conversation is moved out of
/// rather than into. See [`resume_folder`].
const BOOKKEEPING_FOLDERS: &[&str] = &[".claude", ".codex"];

pub(crate) fn refused_cwd(
    refused: &[std::path::PathBuf],
    except: &[std::path::PathBuf],
    cwd: &str,
) -> Option<String> {
    if refused.is_empty() {
        return None;
    }
    let normalize = |path: &str| {
        let slashed = path.replace('\\', "/");
        let cased = if cfg!(windows) {
            slashed.to_lowercase()
        } else {
            slashed
        };
        let mut out: Vec<&str> = Vec::new();
        for segment in cased.split('/') {
            match segment {
                "." | "" => {}
                ".." => {
                    out.pop();
                }
                name => out.push(name),
            }
        }
        out.join("/")
    };
    let under = |root: &str, path: &str| path == root || path.starts_with(&format!("{root}/"));

    let target = normalize(cwd);
    // The exemption first: a worktree is inside the state directory and is the ordinary case.
    if except
        .iter()
        .any(|ok| under(&normalize(&ok.to_string_lossy()), &target))
    {
        return None;
    }
    refused.iter().find_map(|root| {
        let root = normalize(&root.to_string_lossy());
        under(&root, &target).then_some(root)
    })
}

#[cfg(test)]
mod refused_cwd_tests {
    use super::{launch_failure_message, refused_cwd, resume_folder};
    use std::path::PathBuf;

    fn state() -> (Vec<PathBuf>, Vec<PathBuf>) {
        (
            vec![PathBuf::from("/home/me/.kax")],
            vec![PathBuf::from("/home/me/.kax/worktrees")],
        )
    }

    /// The mistake this exists to name: a session's cwd becomes an `fs.*` grant, so one started
    /// here handed the UI the whole state directory.
    #[test]
    fn a_session_in_the_state_directory_is_refused() {
        let (under, except) = state();
        assert!(refused_cwd(&under, &except, "/home/me/.kax").is_some());
        assert!(refused_cwd(&under, &except, "/home/me/.kax/accounts").is_some());
    }

    /// And the exemption, without which most of KAX's own sessions would be refused.
    #[test]
    fn a_session_in_a_worktree_is_allowed() {
        let (under, except) = state();
        assert!(refused_cwd(&under, &except, "/home/me/.kax/worktrees/feat-a").is_none());
        assert!(refused_cwd(&under, &except, "/home/me/.kax/worktrees/feat-a/packages").is_none());
    }

    /// `..` is collapsed before the comparison, so the exemption is not a way back up.
    #[test]
    fn climbing_out_of_the_exemption_is_refused() {
        let (under, except) = state();
        assert!(refused_cwd(&under, &except, "/home/me/.kax/worktrees/../accounts").is_some());
    }

    /// A sibling that merely shares the prefix as a string is a different directory.
    #[test]
    fn a_prefix_neighbour_is_not_the_state_directory() {
        let (under, except) = state();
        assert!(refused_cwd(&under, &except, "/home/me/.kax-notes").is_none());
    }

    /// Nothing is refused unless the composition root asked for it.
    #[test]
    fn an_empty_list_refuses_nothing() {
        assert!(refused_cwd(&[], &[], "/home/me/.kax").is_none());
    }

    /// Where a conversation whose folder has gone resumes: the nearest folder that remains, stepped
    /// out of hidden folders, so a removed worktree lands on its repository.
    #[test]
    fn a_gone_folder_resumes_in_the_nearest_ordinary_folder_that_remains() {
        let base = std::env::temp_dir().join(format!("kax-resume-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join(".claude").join("worktrees")).unwrap();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        let file = repo.join("a-file");
        std::fs::write(&file, b"x").unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();

        // Still there: nothing moves.
        assert_eq!(resume_folder(&s(&repo)), None);
        // A file in its place is not "gone": the launch reports that itself.
        assert_eq!(resume_folder(&s(&file)), None);
        assert_eq!(resume_folder(""), None);
        // A removed worktree under `.claude/worktrees` lands on the repository, not inside `.claude`.
        let worktree = repo.join(".claude").join("worktrees").join("feature-x");
        assert_eq!(resume_folder(&s(&worktree)), Some(s(&repo)));
        // A repository that is itself a dot-folder is still a place to work: only the agents' own
        // bookkeeping folders are stepped out of.
        let dotted = base.join(".dotfiles");
        std::fs::create_dir_all(dotted.join(".claude").join("worktrees")).unwrap();
        assert_eq!(
            resume_folder(&s(&dotted.join(".claude").join("worktrees").join("gone"))),
            Some(s(&dotted))
        );
        assert_eq!(resume_folder(&s(&dotted.join("deleted"))), Some(s(&dotted)));
        // An ordinary missing subfolder lands on its nearest existing parent.
        let gone = repo.join("src").join("deleted").join("deeper");
        assert_eq!(resume_folder(&s(&gone)), Some(s(&repo.join("src"))));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A launch failure blames the folder only when the folder is truly gone, and keeps the
    /// original error either way.
    #[test]
    fn a_launch_failure_blames_only_a_folder_that_is_not_there() {
        let base = std::env::temp_dir().join(format!("kax-launch-msg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let file = base.join("a-file");
        std::fs::write(&file, b"x").unwrap();
        let gone = base.join("gone");

        // There and a directory: untouched.
        assert_eq!(
            launch_failure_message("boom", &base.to_string_lossy()),
            "boom"
        );
        // A file where the folder should be is not "deleted": a different fix, so the original error.
        assert_eq!(
            launch_failure_message("boom", &file.to_string_lossy()),
            "boom"
        );
        // No cwd at all: nothing to blame.
        assert_eq!(launch_failure_message("boom", ""), "boom");
        // Truly gone: named, with the original error kept, since it may be a second problem.
        let said = launch_failure_message("claude: unknown option", &gone.to_string_lossy());
        assert!(said.contains("no longer exists"), "{said}");
        assert!(said.ends_with("(claude: unknown option)"), "{said}");
        let _ = std::fs::remove_dir_all(&base);
    }
}

/// Ingredients for `startManaged`: everything a spawn, a fork or an awakening has in common.
pub(crate) struct StartParams {
    pub machine_id: String,
    pub vendor: Vendor,
    pub cwd: String,
    /// The whole `SpawnArgs`, typed keys included — [`binding_from`] is what splits it, and it is
    /// deliberately not split by the caller: a caller that pre-split would decide the binding, and
    /// the binding is decided by the *adapter that was resolved* (its mode) as well as by the args.
    pub args: SpawnArgs,
    pub name: Option<String>,
    pub binding_id: Option<String>,
    pub conversation_id: Option<String>,
    pub project_id: Option<String>,
    pub worktree_id: Option<String>,
    /// Who asked for this session, when the caller knows. Passed to the archiver so a machine with
    /// no relay-side owner lookup still archives under the right identity.
    pub owner_user_id: Option<String>,
    /// **The same person, as a name a ledger row can show.**
    ///
    /// Beside the id rather than replacing it because the archiver wants the id and only the id.
    /// It exists because a spawn can ask for a permissive approval mode, and the row recording an
    /// auto-allowed request then has to name somebody — `identity_of` produces both halves at the
    /// command, and dropping one here made the daemon reconstruct it by searching connections,
    /// which an independent review pointed out has no defined answer for a user with two windows.
    pub owner_name: Option<String>,
    /// The owner's identity was self-asserted ([`crate::ReplyContext::local`]), so an approval the
    /// gate answers in their name is recorded as "(local, unverified)" (#893).
    pub owner_local: bool,
    pub native_account_authorized: bool,
    /// Set only by a fork, and only so the archive it creates records what it was branched from.
    pub parent_session_id: Option<String>,
    /// What the row says started this conversation (#977).
    pub attribution: SpawnAttribution,
    /// Set only by a branch (#1027): what it was branched from, on the summary from the first
    /// publication.
    pub branched_from: Option<kax_protocol::generated::SessionBranchOrigin>,
    /// Args for **this launch only** (#1027), over the recorded ones: a branch's fork identity. Not
    /// recorded as the conversation's args, so a later rebind or awakening resumes the branch
    /// rather than forking its source again.
    pub launch_args: BTreeMap<String, Value>,
}

/// Whose conversation a started session is, for `SessionSummary.spawnSource`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SpawnAttribution {
    /// KAX began it just now — a spawn or a fork — so it is `kax`, by the owner.
    Fresh,
    /// KAX resumed a conversation something else began (an awakening / take-over). What began it
    /// has not changed, so the row keeps what discovery read, **including** "nothing": relabelling a
    /// taken-over `claude -p` run as KAX's would be a claim about its history that is false.
    Resumed(Option<MirrorSpawnOrigin>),
}

/// What started a discovered mirror, as its transcript says (#977).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorSpawnOrigin {
    /// What started the conversation, from the transcript's own metadata.
    pub source: kax_protocol::generated::SessionSpawnSource,
    /// The raw vendor word behind it; display only.
    pub detail: Option<String>,
}

/// The session a discovered mirror is a **subagent** of, as the transcript names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorParent {
    /// The parent's native id - a Claude session id, a Codex thread id. Resolved to a session id by
    /// [`SessionManager::register_deferred_mirror`].
    pub native_id: String,
    /// The parent's tool call that started this child, when the vendor records one.
    pub tool_call_id: Option<String>,
    pub subagent_path: Option<String>,
}

/// `SpawnArgs` split into the binding (§2) and the adapter passthrough.
pub(crate) struct BindingSplit {
    pub binding: BindingSpec,
    /// Empty means "nothing to set", which is what the adapter's default already is.
    pub env: BTreeMap<String, String>,
    pub mcp_servers: Option<BTreeMap<String, McpServerConfig>>,
    pub rest: BTreeMap<String, Value>,
}

/// Split `session.spawn` args into the binding and the adapter passthrough.
///
/// `endpoint` materialises into `env` **last**, so it wins over a hand-written `ANTHROPIC_BASE_URL`.
/// The alternative — letting the raw escape hatch win — would let the recorded binding disagree with
/// the process actually running, and the whole point of recording it is that it does not.
///
/// The **adapter's** mode is the default, not `sdk`. A caller naming `adapterId: "claude-pty"` and
/// no mode gets the pty adapter from `resolve`, and defaulting the binding to `sdk` there would
/// record a binding that disagrees with the process — the same lie the rebind path refuses, arrived
/// at through the other door.
///
/// `adapterId` stays in `rest` although it is a modelled field here and an overflow key in
/// TypeScript. That is not tidiness: a T1 resolves the replacement adapter from `live.args`, so an
/// `adapterId` dropped at spawn would silently become "any adapter for this vendor and mode" on the
/// next restart.
pub(crate) fn binding_from(
    vendor: Vendor,
    args: &SpawnArgs,
    adapter_mode: SessionMode,
) -> BindingSplit {
    let mut env = args.env.clone().unwrap_or_default();
    if let Some(endpoint) = &args.endpoint {
        env.extend(endpoint_env(vendor, endpoint));
    }
    let mode = args.mode.unwrap_or(adapter_mode);
    let mut rest = args.extra.clone();
    if let Some(adapter_id) = &args.adapter_id {
        rest.insert("adapterId".to_string(), Value::String(adapter_id.clone()));
    }
    if let Some(profile_id) = &args.profile_id {
        // Keep the selected provider instance with the stored launch recipe so a T1 rebind can
        // restart the same conversation under the requested instance. The adapter bridge removes
        // this KAX-only key before handing args to the vendor.
        rest.insert("profileId".to_string(), Value::String(profile_id.clone()));
    }
    BindingSplit {
        binding: BindingSpec {
            vendor,
            mode,
            profile_id: args.profile_id.clone(),
            model: args.model.clone(),
            /*
              The spawn's own asking, carried onto the binding so every window sees it and a later
              change is priced against it. Validated by the caller — `SessionManager::spawn` refuses
              a mode this vendor cannot be put in before reaching here, because the honest place to
              refuse is the one that can still decline to start anything.
            */
            permission_mode: args.permission_mode.clone(),
            endpoint: args.endpoint.clone(),
            mcp: mcp_names(args.mcp_servers.as_ref()),
            // Only for a terminal-backed binding: recording a size on an `sdk` binding would make a
            // later `{ cols }` rebind compute a restart for a process that has no screen.
            cols: if mode == SessionMode::Pty {
                args.cols
            } else {
                None
            },
            rows: if mode == SessionMode::Pty {
                args.rows
            } else {
                None
            },
        },
        env,
        mcp_servers: args.mcp_servers.clone(),
        rest,
    }
}

/// `SpawnArgs` with nothing set — the base every daemon-built arg list starts from.
///
/// The artifact gives `SpawnArgs` no `default`, so the generated type derives none. Spelled once
/// here rather than at each of the three daemon-owned call sites (awaken, fork, a T1's relaunch),
/// because a hand-written literal that forgets a field would be a *typed* key silently defaulting.
pub(crate) fn bare_spawn_args() -> SpawnArgs {
    SpawnArgs {
        adapter_id: None,
        profile_id: None,
        cols: None,
        endpoint: None,
        env: None,
        mcp_servers: None,
        mode: None,
        model: None,
        // The daemon's own arg lists never *ask* for a mode. An awakening, a fork and a T1 relaunch
        // all start where a fresh session does -- asking -- for the reason
        // `conversation::store`'s read gives: `bypass` is a decision about the session somebody was
        // looking at, and it must not be inherited by one nobody is.
        permission_mode: None,
        rows: None,
        extra: BTreeMap::new(),
    }
}

/// The passthrough `args` keys a relay collaborator may put on a spawn: the two the desktop app
/// sends to file a session under an organisation project. Everything else under `args.extra` is
/// spread into the vendor's own option intake by the adapters (`cliArgs`, an executable path, hooks,
/// settings, …), so it is launch-shaping and the machine owner's alone.
const COLLABORATOR_SPAWN_EXTRA_KEYS: &[&str] = &["checkoutId", "orgProjectId"];

/// Why a relay principal may not make this spawn, or `None` when they may.
///
/// `relay_role` is [`SessionManager::relay_machine_role`]: `None` is a local connection — the
/// machine's own user — and is never refused here.
///
/// 1. **A relay principal needs `owner` or `collaborator` on the machine.** An observer may watch
///    and nothing else; starting an agent is code execution as the host's user, and the spawner is
///    then recorded as the new session's owner, which would outrank the observer role for every
///    later command. **No role is a refusal**, never the `collaborator` default
///    `State::effective_role` gives an unknown id.
/// 2. **Launch-shaping fields are the machine owner's alone.** `env`, `mcpServers`, `endpoint` and
///    `profileId`
///    each act outside the agent's approval gate — an environment variable or an MCP server's
///    `command` runs a program before any tool call is asked about, and an endpoint decides where
///    the host's credentials are sent — which is the same line the shell (owner-only, and local
///    only) and plugin writes (owner-only) already draw. A collaborator keeps what the desktop app
///    sends: a model, a mode, a permission mode, a terminal size, and the project it is filed under.
///    `bypass` stays allowed: the spawner becomes the session's owner and could set it one command
///    later through `session.setPermissionMode`, so refusing it here would protect nothing.
pub(crate) fn spawn_role_refusal(
    relay_role: Option<Option<Role>>,
    args: &SpawnArgs,
) -> Option<String> {
    let role = match relay_role {
        None | Some(Some(Role::Owner)) => return None,
        Some(Some(Role::Collaborator)) => Role::Collaborator,
        Some(Some(Role::Observer)) => {
            return Some(
                "observer role is read-only: starting an agent on this machine needs the \
                 collaborator or owner role"
                    .to_string(),
            );
        }
        Some(None) => {
            return Some(
                "this machine is not shared with you, so you cannot start an agent on it"
                    .to_string(),
            );
        }
    };
    debug_assert_eq!(role, Role::Collaborator);
    let mut owner_only: Vec<&str> = Vec::new();
    if args.env.is_some() {
        owner_only.push("env");
    }
    if args.mcp_servers.is_some() {
        owner_only.push("mcpServers");
    }
    if args.endpoint.is_some() {
        owner_only.push("endpoint");
    }
    if args.profile_id.is_some() {
        owner_only.push("profileId");
    }
    for key in args.extra.keys() {
        if !COLLABORATOR_SPAWN_EXTRA_KEYS.contains(&key.as_str()) {
            owner_only.push(key.as_str());
        }
    }
    if owner_only.is_empty() {
        return None;
    }
    Some(format!(
        "only this machine's owner may set {} on a new session. Start it without them, or ask \
         the owner to.",
        owner_only
            .iter()
            .map(|key| format!("args.{key}"))
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

impl SessionManager {
    // -------------------------------------------------------------- spawning

    /// `session.spawn`.
    pub(crate) async fn spawn(&self, command: SessionSpawn, ctx: &ReplyContext) {
        self.spawn_inner(command, ctx, None).await;
    }

    /// Spawn through the ordinary role, workspace and adapter gates, returning its native receipt.
    /// Internal services must retain an uncertain dispatch before calling and must never replay it
    /// when this future or its reply is lost. This grants no additional launch permissions.
    pub async fn spawn_correlated(
        &self,
        command: SessionSpawn,
        ctx: &ReplyContext,
    ) -> Option<String> {
        self.spawn_inner(command, ctx, None).await
    }

    /// Admit one coordinator writer atomically against every overlapping ordinary writer.
    /// The UUID must have been journaled before this call; refused/uncertain launches are never
    /// replayed with a new UUID. The unique admission lasts through observed native writer exit.
    pub async fn spawn_correlated_reserved_unique(
        &self,
        command: SessionSpawn,
        ctx: &ReplyContext,
        session_id: String,
    ) -> Option<String> {
        self.reserve_unique_writer(&session_id);
        self.spawn_correlated_reserved(command, ctx, session_id)
            .await
    }

    /// Internal services may durably record this UUID before any process can launch.
    /// This uses every ordinary spawn gate and does not replace an existing native session.
    pub async fn spawn_correlated_reserved(
        &self,
        command: SessionSpawn,
        ctx: &ReplyContext,
        session_id: String,
    ) -> Option<String> {
        if uuid::Uuid::parse_str(&session_id).is_err()
            || !self.inner.with_state(|state| {
                !state.summaries.contains_key(&session_id)
                    && state.reserved_spawn_ids.insert(session_id.clone())
            })
        {
            return None;
        }
        self.spawn_inner_with_identity(command, ctx, None, Some(session_id))
            .await
    }

    /// `session.spawn`, and the spawn a `session.branch` runs through (#1027).
    ///
    /// A branch is a spawn in every respect the caller controls — the same role table, the same
    /// reserved-flag and permission-mode refusals, the same cwd fence — plus what `branch` carries:
    /// daemon-owned identity args merged in **after** those checks (they are the fork's, not the
    /// caller's), provenance on the summary, and a first message sent on the caller's behalf.
    /// Returns the new session's id when it started.
    pub(crate) async fn spawn_inner(
        &self,
        command: SessionSpawn,
        ctx: &ReplyContext,
        branch: Option<crate::branch::BranchLaunch>,
    ) -> Option<String> {
        self.spawn_inner_with_identity(command, ctx, branch, None)
            .await
    }

    async fn spawn_inner_with_identity(
        &self,
        command: SessionSpawn,
        ctx: &ReplyContext,
        branch: Option<crate::branch::BranchLaunch>,
        reserved: Option<String>,
    ) -> Option<String> {
        let adapter_id = command.args.adapter_id.clone();
        let mode = command.args.mode;
        // Minted before the first refusal, not after the last one. Every answer this method can give
        // has to be able to carry the correlation, and a refusal stamped with an id that was never
        // associated with the request is precisely the unattributable answer `requestId` exists to
        // end.
        let session_id = reserved.unwrap_or_else(|| (self.inner.deps.new_id)());
        let checkpoint_fresh = branch.is_none()
            && command
                .args
                .extra
                .keys()
                .all(|key| matches!(key.as_str(), "checkoutId" | "orgProjectId"));
        if let Some(request_id) = command.request_id.clone() {
            self.inner.with_state(|state| {
                state.spawn_requests.insert(session_id.clone(), request_id);
            });
        }
        /*
          **Who may start an agent on this machine at all** (issue #867), checked before anything
          else — before the target resolver, which can create a worktree on disk. See
          `spawn_role_refusal` for the rule.
        */
        if let Some(message) = spawn_role_refusal(self.relay_machine_role(ctx), &command.args) {
            self.inner.with_state(|state| {
                let answers = state.take_spawn_request(&session_id);
                state.reply_error(ctx, &session_id, &message, answers.as_deref());
            });
            return None;
        }
        // The reserved vendor-flag namespace (§3.1), enforced here because *here* is where every
        // caller arrives. `kax run` refuses these in its own passthrough, which binds only
        // `kax run`; the desktop app, a script or a relay peer sending `session.spawn` directly
        // went straight past it. First of the checks on purpose: it is a statement about the
        // request itself, true whether or not this daemon happens to have an adapter for the
        // vendor — and a caller who is told "no pty adapter" for a request that was invalid anyway
        // goes looking for a machine that has one.
        //
        // **Two gates cover every command line this daemon builds**, and the list is short enough
        // to state: `adapter.start` is reached from exactly [`Self::start_managed`] and
        // `rebind_t1`. `start_managed`'s callers are this method and `awaken` — and `awaken` builds
        // `args` itself out of daemon-owned fields (`resume`, `resumeThreadId`), so no caller
        // `cliArgs` reaches it. `rebind_t1` relaunches the conversation's *stored* args, and is
        // checked in `rebind.rs` where the tier is decided. **A new caller of `start_managed` that
        // forwards caller args must add a check, or move both to `start_managed`.**
        //
        // Read from `args.extra` because that is where a passthrough key lands: `cliArgs` and
        // `persistSession` are unmodelled, and `reserved_keys_are_never_modelled_fields` in the
        // protocol crate is the fence that keeps it true.
        if let Some(flag) = reserved_cli_flag(command.vendor, &command.args.extra) {
            let message = reserved_cli_flag_refusal(flag, command.vendor);
            self.inner
                .with_state(|state| state.emit_error(&session_id, &message, None));
            return None;
        }
        // The other escape hatch, checked in the same breath and for the same reason. `cliArgs` is
        // raw argv; `args` itself is a passthrough record that every adapter spreads into the
        // vendor's own option intake, so a key there reaches the vendor just as directly.
        // `persistSession: false` is the one that matters today: it switches off the transcript
        // durability layers 2 and 3 are built on, and unlike the PTY spelling of the same
        // capability it fails as silence.
        // The branch cut keys (#1027): only `session.branch` sets them, through `branch` below, never
        // through the caller's own args.
        if let Some(key) = kax_protocol::binding::reserved_branch_arg(&command.args.extra) {
            let message = kax_protocol::binding::reserved_branch_arg_refusal(key);
            self.inner
                .with_state(|state| state.emit_error(&session_id, &message, None));
            return None;
        }
        if let Some(key) = reserved_spawn_arg(command.vendor, &command.args.extra) {
            let message = reserved_spawn_arg_refusal(key, command.vendor);
            self.inner
                .with_state(|state| state.emit_error(&session_id, &message, None));
            return None;
        }
        /*
          **A permission mode this vendor cannot be put in refuses the spawn**, rather than being
          recorded and quietly ignored.

          Found by mutating `permission_mode_grants_all` and watching every daemon test stay green:
          the refusal in `set_permission_mode` covers the *live* command, and this path had nothing
          at all — so a spawn could record a mode the vendor has no equivalent for, or one this
          build cannot name, and the summary would then claim it for the life of the session. With a
          predicate one edit less careful than the shipped one, "cannot name" would have meant
          "grants everything".

          Refused rather than downgraded to `ask`, which is the choice worth stating: a caller that
          asked for `plan` and silently got an ordinary session would be told nothing, and the agent
          would start *acting* on work somebody meant to have planned first. A well-behaved client
          cannot reach this — the picker disables exactly these rows — so a refusal here means a
          client got it wrong, and saying so is how it gets fixed.
        */
        if let Some(mode) = &command.args.permission_mode {
            if let Some(refusal) = permission_mode_refusal(command.vendor, mode) {
                self.inner
                    .with_state(|state| state.emit_error(&session_id, &refusal, None));
                return None;
            }
        }
        // Resolved by mode when the caller named one. Reading `mode` straight into the recorded
        // binding while resolving the adapter by vendor alone made `session.spawn` with
        // `mode: "pty"` start the *sdk* adapter and then record `pty` — the same summary-versus-
        // process lie the rebind path refuses.
        let registry = Arc::clone(&self.inner.deps.registry);
        let adapter = match mode {
            None => registry.resolve(command.vendor, adapter_id.as_deref()),
            Some(mode) => registry.resolve_for_mode(command.vendor, mode, adapter_id.as_deref()),
        };
        let Some(adapter) = adapter else {
            let vendor = crate::state::vendor_name(command.vendor);
            let message = match mode {
                None => {
                    let hint =
                        adapter_id.unwrap_or_else(|| default_id_hint(command.vendor).to_string());
                    format!("no adapter for vendor {vendor} (id {hint})")
                }
                Some(mode) => {
                    let modes: Vec<&str> = registry
                        .modes_for(command.vendor)
                        .into_iter()
                        .map(mode_name)
                        .collect();
                    let modes = if modes.is_empty() {
                        "none".to_string()
                    } else {
                        modes.join(", ")
                    };
                    format!(
                        "no adapter for vendor {vendor} in mode {} (this daemon has: {modes})",
                        mode_name(mode)
                    )
                }
            };
            self.inner
                .with_state(|state| state.emit_error(&session_id, &message, None));
            return None;
        };

        // `target` resolution (project / worktree). Injected rather than reached for, because the
        // project registry lives in another crate and the manager's only interest in it is one
        // question: which directory, and under which project, does this target name?
        let mut cwd = command.cwd.clone();
        let mut project_id = None;
        let mut worktree_id = None;
        let mut r#ref = None;
        if let (Some(target), Some(resolver)) = (
            command.target.as_ref(),
            self.inner.deps.resolve_target.clone(),
        ) {
            match resolver.resolve(target).await {
                Ok(resolved) => {
                    cwd = Some(resolved.cwd);
                    project_id = resolved.project_id;
                    worktree_id = resolved.worktree_id;
                    r#ref = resolved.r#ref;
                }
                Err(message) => {
                    // The TypeScript wraps the whole of `resolveAndStart` in one `try`, so a
                    // resolver that throws answers with its own message. Same answer, narrower
                    // scope: only the resolver's failure is caught here, because everything else on
                    // this path reports its own refusals and swallowing those would turn a precise
                    // sentence into a generic one.
                    self.inner
                        .with_state(|state| state.emit_error(&session_id, &message, None));
                    return None;
                }
            }
        }
        let Some(cwd) = cwd.filter(|c| !c.is_empty()) else {
            self.inner.with_state(|state| {
                state.emit_error(&session_id, "spawn requires cwd or target", None)
            });
            return None;
        };

        /*
            A session's cwd becomes an `fs.*` grant, so starting one inside the daemon's own state
            directory used to hand the UI everything in it - the user's signing key included, and
            writable. `kax_fs`'s authorizer refuses those reads on its own now, above the grants;
            this refusal is here so the mistake is reported *when it is made* rather than as a
            session whose files inexplicably will not open. See `Deps::refuse_cwd_under`.
        */
        if let Some(refused) = refused_cwd(
            &self.inner.deps.refuse_cwd_under,
            &self.inner.deps.refuse_cwd_except,
            &cwd,
        ) {
            self.inner.with_state(|state| {
                state.emit_error(
                    &session_id,
                    &format!(
                        "a session cannot run in {refused}: it is KAX's own state directory. \
                         Pick a project folder, or a worktree under it."
                    ),
                    None,
                )
            });
            return None;
        };

        // Invariant I1 across a daemon restart. `conversation_of` enforces one live binding per
        // conversation only for conversations *this* process started; a PTY that outlived the
        // daemon that owned it is recorded in `live_session` and in nothing else, so without this
        // the first spawn after a crash happily starts a second CLI on the same transcript.
        if let Some(pinned) = Self::pinned_native_id(&command.args.extra) {
            if let Some(foreign) = self.foreign_pty_still_running(&pinned) {
                let message = format!(
                    "{pinned} is still being run by pid {} (a terminal from an earlier daemon, in \
                     {}). End it, or fork instead — two CLIs on one transcript branch it.",
                    foreign.pid, foreign.cwd
                );
                self.inner
                    .with_state(|state| state.emit_error(&session_id, &message, None));
                return None;
            }
        }

        let who = identity_of(ctx, None);
        let owner_user_id = who.user_id.clone();
        let refused = self.inner.with_state(|state| {
            if let Some(conversation_id) = &command.conversation_id {
                // Invariant I1: a caller may continue a conversation, but not run a second agent for
                // one this daemon is already executing.
                let busy = state
                    .conversation_of
                    .iter()
                    .find(|(_, live)| &live.conversation_id == conversation_id)
                    .map(|(id, _)| id.clone());
                if let Some(busy) = busy {
                    let message = format!(
                        "conversation {conversation_id} already has a live binding (session {busy})"
                    );
                    state.emit_error(&session_id, &message, None);
                    return true;
                }
            }
            state.set_role(&session_id, &owner_user_id, Role::Owner);
            false
        });
        if refused {
            return None;
        }

        let conversation_id = command
            .conversation_id
            .clone()
            .unwrap_or_else(|| (self.inner.deps.new_conversation_id)());
        if let Some(store) = self.inner.deps.conversations.clone() {
            let record = kax_daemon_support::conversation::store::NewConversation {
                id: conversation_id.clone(),
                project_id: project_id.clone(),
                title: None,
                cwd: Some(cwd.clone()),
                at: (self.inner.deps.now)(),
            };
            if let Err(err) = store.create_conversation(record).await {
                self.inner
                    .with_state(|state| state.emit_error(&session_id, &err.to_string(), None));
                return None;
            }
        }
        // Pass our own id to the Claude SDK so the persisted transcript stem is a known id, which
        // lets discovery skip kaxd's own sessions via `is_claimed`.
        let mut args = command.args.clone();
        if command.vendor == Vendor::Claude {
            args.extra
                .insert("sessionId".to_string(), Value::String(session_id.clone()));
        }
        // A branch's carried conversation, installed before the session is published so no input
        // can arrive ahead of it, and reserved for the branch's own first message.
        // The reservation is an id nobody else can guess, minted here, so no other writer's message
        // can claim the seed by naming it.
        let first_message = if branch.is_some() {
            format!("branch-{session_id}-{}", (self.inner.deps.new_id)())
        } else {
            String::new()
        };
        if let Some(seed) = branch.as_ref().and_then(|b| b.seed.clone()) {
            if branch.as_ref().is_some_and(|b| b.defer_input) {
                let mut summary = spawned_summary(
                    &session_id,
                    &command.machine_id,
                    command.vendor,
                    &cwd,
                    Some(r#ref.clone().unwrap_or_else(|| basename(&cwd))),
                    SessionMode::Sdk,
                    command.args.model.clone(),
                    (self.inner.deps.now)(),
                );
                summary.project_id = project_id.clone();
                summary.worktree_id = worktree_id.clone();
                summary.conversation_id = Some(conversation_id.clone());
                summary.branched_from = branch.as_ref().map(|b| b.origin.clone());
                summary.spawn_source = Some(kax_protocol::generated::SessionSpawnSource::Kax);
                summary.spawn_source_detail = Some(who.name.clone());
                let stored = serde_json::to_string(&DeferredHandover {
                    text: seed.clone(),
                    summary,
                    owner_user_id: owner_user_id.clone(),
                    binding_id: ctx.binding_id.clone(),
                    attempted_native_id: None,
                })
                .expect("serializable handover");
                let reserved = self.inner.with_state(|state| {
                    if state
                        .session_meta
                        .records()
                        .iter()
                        .filter(|row| {
                            row.pending_branch_seed.is_some()
                                || row.suspension.is_some()
                                || row.rewind_ledger.is_some()
                        })
                        .count()
                        >= state.deps.session_meta_cap
                    {
                        return false;
                    }
                    let now = state.now();
                    state
                        .session_meta
                        .set_pending_branch_seed(&session_id, Some(&stored), &now);
                    if let Some(origin) = branch
                        .as_ref()
                        .and_then(|b| serde_json::to_string(&b.origin).ok())
                    {
                        state
                            .session_meta
                            .set_branched_from(&session_id, &origin, &now);
                    }
                    true
                });
                if !reserved || !self.persist_session_meta(&session_id).await {
                    self.inner.with_state(|state| {
                        state.session_meta.discard(&session_id);
                        state.emit_error(
                            &session_id,
                            "could not save the deferred handover context",
                            None,
                        )
                    });
                    return None;
                }
            }
            let first_message = first_message.clone();
            self.inner.with_state(|state| {
                state.pending_branch_seeds.insert(
                    session_id.clone(),
                    crate::state::PendingSeed {
                        text: seed,
                        for_msg: if branch.as_ref().is_some_and(|b| b.defer_input) {
                            None
                        } else {
                            Some(first_message)
                        },
                    },
                );
            });
        }
        if let Some(operation_id) = branch
            .as_ref()
            .and_then(|branch| branch.rewind_request_id.as_deref())
        {
            let source_id = &branch.as_ref().expect("rewind branch").origin.session_id;
            if let Err(error) = self
                .reserve_rewind_target(source_id, operation_id, &session_id, ctx)
                .await
            {
                self.inner
                    .with_state(|state| state.emit_error(&session_id, &error, None));
                return None;
            }
        }
        self.start_managed(
            &session_id,
            adapter.as_ref(),
            StartParams {
                machine_id: command.machine_id.clone(),
                vendor: command.vendor,
                cwd: cwd.clone(),
                args,
                name: Some(r#ref.unwrap_or_else(|| basename(&cwd))),
                binding_id: ctx.binding_id.clone(),
                conversation_id: Some(conversation_id),
                project_id,
                worktree_id,
                owner_user_id: Some(owner_user_id),
                owner_name: Some(who.name.clone()),
                owner_local: ctx.local,
                native_account_authorized: self.native_account_permit(ctx),
                parent_session_id: None,
                attribution: SpawnAttribution::Fresh,
                branched_from: branch.as_ref().map(|b| b.origin.clone()),
                // The fork identity (#1027): daemon-owned, merged after every check that judged the
                // caller's args, and handed to this launch alone — never recorded as the
                // conversation's args, which a rebind or an awakening relaunches from.
                launch_args: branch.as_ref().map(|b| b.args.clone()).unwrap_or_default(),
            },
        )
        .await;
        let started = self
            .inner
            .with_state(|state| state.sessions.contains_key(&session_id));
        if !started {
            self.inner.with_state(|state| {
                state.pending_branch_seeds.remove(&session_id);
                state.session_meta.discard(&session_id);
            });
            self.persist_session_meta(&session_id).await;
            return None;
        }
        if checkpoint_fresh {
            if let Some(files) = self.file_checkpoints() {
                files.fresh(&session_id);
            }
        }
        if let Some(branch) = branch {
            self.follow_through_branch(&session_id, &first_message, branch, ctx)
                .await;
        }
        Some(session_id)
    }

    pub(crate) async fn start_managed(
        &self,
        session_id: &str,
        adapter: &dyn AgentAdapter,
        p: StartParams,
    ) {
        // A restore drains in-flight launches before checking the running roster.
        let _file_launch = self.inner.file_launch_gate.read().await;
        if self
            .inner
            .with_state(|state| state.file_restore_busy(&p.cwd))
        {
            self.inner.with_state(|state| {
                state.emit_error(
                    session_id,
                    "file restoration holds this folder; retry after it finishes",
                    None,
                )
            });
            return;
        }
        let mut split = binding_from(
            p.vendor,
            &p.args,
            adapter.capabilities().mode.unwrap_or(SessionMode::Sdk),
        );
        // A `pty` binding tails the transcript for its structured events (§3.1). For Claude the path
        // is derivable because the daemon supplied `--session-id` itself, which is why the *session*
        // id is the native id here.
        let mut args = split.rest.clone();
        for (key, value) in &p.launch_args {
            args.insert(key.clone(), value.clone());
        }
        self.with_transcript_path(&split.binding, &mut args, p.vendor, session_id, &p.cwd);
        let writer = match self.admit_native_writer(&p.cwd, session_id) {
            Ok(writer) => writer,
            Err(error) => {
                self.inner
                    .with_state(|state| state.emit_error(session_id, &error, None));
                return;
            }
        };
        let started = adapter
            .start(SpawnOptions {
                cwd: p.cwd.clone(),
                args,
                model: split.binding.model.clone(),
                // Translated at the seam rather than passed through: the binding holds KAX's
                // vocabulary and the adapter takes the vendor's, and for every mode KAX answers
                // itself this is `None` -- no flag at all. See `vendor_spawn_permission_mode`.
                permission_mode: split
                    .binding
                    .permission_mode
                    .as_ref()
                    .and_then(vendor_spawn_permission_mode)
                    .map(str::to_owned),
                // No-approval mode, for a driver whose vendor can skip asking (#1417). The gate
                // below answers either way, so a driver that cannot loses nothing.
                bypass_approvals: permission_mode_grants_all(
                    split.binding.permission_mode.as_ref(),
                ),
                env: split.env.clone(),
                mcp_servers: split.mcp_servers.clone().unwrap_or_default(),
                cols: split.binding.cols,
                rows: split.binding.rows,
                session_id: Some(session_id.to_owned()),
                provider_account_source: p
                    .branched_from
                    .as_ref()
                    .filter(|origin| origin.machine_id == p.machine_id && origin.vendor == p.vendor)
                    .map(|origin| origin.session_id.clone()),
                owner_local: p.owner_local,
                native_account_authorized: p.native_account_authorized,
                tool_free_planning: false,
            })
            .await;
        let started = match started {
            Ok(started) => started,
            Err(err) => {
                self.native_launch_failed(writer, &err.to_string());
                let message = launch_failure_message(&err.to_string(), &p.cwd);
                self.inner
                    .with_state(|state| state.emit_error(session_id, &message, None));
                return;
            }
        };
        self.observe_native_writer(writer, Arc::clone(&started.session));
        // The size the PTY actually allocated, not the one that was asked for. Recording the request
        // would let a later rebind that names the *running* size compute a restart, and the point of
        // recording a binding is that it describes the process.
        if split.binding.mode == SessionMode::Pty {
            if let Some(pty) = started.session.pty() {
                split.binding.cols = pty.cols();
                split.binding.rows = pty.rows();
            }
        }
        let native_id = started.session.vendor_session_id();
        // A vendor whose native id is only known after start (Codex) may have had discovery register
        // our own fresh session as a *discovered* transcript before we could claim the id.
        let bogus_mirror = self.inner.with_state(|state| {
            native_id
                .as_ref()
                .filter(|id| state.sessions.contains_key(id))
                .cloned()
        });
        if let Some(bogus) = bogus_mirror {
            self.stop(&bogus).await;
        }
        let started_at = (self.inner.deps.now)();
        // Cloned out before `register` moves the `StartedAgent`: the archiver reads the native id
        // *lazily* (Codex mints it only once the thread starts), and `record_live_pty` needs the
        // terminal handle. Neither is reachable from state, and both are needed after the guard.
        let agent = Arc::clone(&started.session);
        let (opened, summary, persist_kept) = self.inner.with_state(|state| {
            let mut persist_kept = false;
            if let Some(native_id) = &native_id {
                state.claimed_native_ids.insert(native_id.clone());
                // Antigravity ACP writes no client marker or `history.jsonl` entry, so remember
                // KAX-managed Gemini native ids as `kept` to keep them visible across restarts.
                if p.vendor == Vendor::Gemini {
                    persist_kept = state.session_meta.set_kept(native_id, &started_at);
                    if persist_kept {
                        state.reconcile_kept_descendants();
                    }
                }
            }
            let mut summary = spawned_summary(
                session_id,
                &p.machine_id,
                p.vendor,
                &p.cwd,
                p.name.clone(),
                split.binding.mode,
                split.binding.model.clone(),
                started_at.clone(),
            );
            summary.project_id = p.project_id.clone();
            summary.worktree_id = p.worktree_id.clone();
            // What started it (#977). Never `automated`: this daemon executes it, so it is tracked,
            // and a tracked conversation is a person's whatever program first wrote the file.
            match &p.attribution {
                SpawnAttribution::Fresh => {
                    summary.spawn_source = Some(kax_protocol::generated::SessionSpawnSource::Kax);
                    // Who started it, when the command said: "Started in KAX by <name>".
                    summary.spawn_source_detail = p
                        .owner_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(|name| name.chars().take(64).collect());
                }
                SpawnAttribution::Resumed(origin) => {
                    summary.spawn_source = origin.as_ref().map(|o| o.source.clone());
                    summary.spawn_source_detail = origin.as_ref().and_then(|o| o.detail.clone());
                }
            }
            // Rehydration, and it runs **after** `spawned_summary` deliberately: a spawn *can* land
            // on an id somebody has already named or filed — `session.fork` and an awakening both
            // reuse one — and a stored name has to beat the one this spawn supplied, because it is
            // the more recent statement of intent.
            state.apply_session_meta(&mut summary);
            if let Some(origin) = &p.branched_from {
                summary.branched_from = Some(origin.clone());
            }
            let conversation_id = p
                .conversation_id
                .clone()
                .or_else(|| {
                    state
                        .conversation_of
                        .get(session_id)
                        .map(|c| c.conversation_id.clone())
                })
                .unwrap_or_else(|| (state.deps.new_conversation_id)());
            apply_binding(&mut summary, &conversation_id, &split.binding);
            /*
              A spawn that asked for a permissive mode needs a name in the ledger, for the reason
              `note_permission_mode_actor` gives: without one the gate keeps asking while every
              window draws a session nobody is being asked about — the wrong lie in the wrong
              direction. The spawner is the right name and needs no separate check: this same block
              makes them the conversation's `Owner`, which is exactly who the live command requires.
            */
            state.note_permission_mode_actor(
                session_id,
                &split.binding,
                // `StartParams::owner_user_id` rather than a `ctx`: `start_managed` is reached by a
                // spawn, a fork and an awakening, and the owner is the one identity all three
                // carry. `identity_of` is not available here for exactly that reason.
                &Viewer {
                    user_id: p.owner_user_id.clone().unwrap_or_default(),
                    // The id where no name travelled, which is `identity_of`'s own fallback.
                    name: p
                        .owner_name
                        .clone()
                        .or_else(|| p.owner_user_id.clone())
                        .unwrap_or_default(),
                    avatar: None,
                },
                p.owner_local,
            );
            if p.owner_local {
                state.started_locally.insert(session_id.to_string());
            } else {
                state.started_locally.remove(session_id);
            }
            // KAX launched this process, so its transcript is KAX's to claim from discovery. Set
            // *before* `register`, because the `created` lifecycle it emits derives the state from
            // exactly this.
            state
                .origins
                .insert(session_id.to_string(), Origin::Spawned);
            let generation = state.next_generation;
            state.next_generation += 1;
            state.conversation_of.insert(
                session_id.to_string(),
                LiveConversation {
                    conversation_id: conversation_id.clone(),
                    binding: split.binding.clone(),
                    cwd: p.cwd.clone(),
                    args: split.rest.clone(),
                    env: split.env.clone(),
                    mcp_servers: split.mcp_servers.clone(),
                    native_session_id: native_id.clone(),
                    artifact_filed: None,
                    generation,
                },
            );
            let published = summary.clone();
            state.register(session_id, summary, started, p.binding_id.clone(), None);
            (conversation_id, published, persist_kept)
        });
        if persist_kept {
            self.persist_session_meta(session_id).await;
        }
        // Outside the guard, because it awaits — the rule this crate is built on. The binding row is
        // metadata: a store that fails must not take the live session down with it, so the failure
        // goes into the session's own stream and the agent keeps running.
        if let Some(store) = self.inner.deps.conversations.clone() {
            if let Err(err) = store
                .open_binding(&opened, redact_binding(&split.binding), &started_at)
                .await
            {
                self.inner
                    .with_state(|state| state.emit_error(session_id, &err.to_string(), None));
            }
        }
        self.record_live_pty(session_id, &agent, &p.cwd, &started_at)
            .await;
        // Both are fire-and-forget by design and for different reasons: the archiver start retries a
        // transcript lookup for seconds (see `crate::archive`), and the capture loop is a timer.
        // Neither may decide how long a `session.spawn` takes to answer.
        self.launch_archiver_for(
            summary,
            agent,
            p.owner_user_id.clone(),
            p.parent_session_id.clone(),
        );
        self.start_capture(session_id);
    }

    // ---------------------------------------------------------------- mirror

    /// Register an externally-created agent (a read-only mirror) under a caller-supplied id.
    ///
    /// `too_many_arguments` is allowed rather than wrapped in a params struct because the
    /// TypeScript call site is an object literal with exactly these keys, and a Rust struct with the
    /// same eight fields is the same argument list with more ceremony.
    #[allow(clippy::too_many_arguments)]
    pub fn adopt(
        &self,
        session_id: &str,
        machine_id: &str,
        vendor: Vendor,
        cwd: &str,
        started: StartedAgent,
        resume_id: Option<String>,
        binding_id: Option<String>,
    ) {
        let now = (self.inner.deps.now)();
        self.inner.with_state(|state| {
            if state.sessions.contains_key(session_id) {
                return;
            }
            if let Some(resume_id) = &resume_id {
                state
                    .mirror_resume_ids
                    .insert(session_id.to_string(), resume_id.clone());
            }
            state
                .origins
                .insert(session_id.to_string(), Origin::Discovered);
            // `Running`, and unlike the discovery path this one is not a guess: `adopt` is handed
            // a live `StartedAgent`, so something is executing this transcript by construction.
            let resolved_repo_root = state.cached_repo_root(cwd);
            let mut summary = crate::state::discovered_summary_with_repo_root(
                session_id,
                machine_id,
                vendor,
                cwd,
                None,
                None,
                now,
                SessionStatus::Running,
                resolved_repo_root,
            );
            state.apply_session_meta(&mut summary);
            state.register(session_id, summary, started, binding_id, None);
        });
    }

    /// Register a discovered mirror by summary alone: everything the roster, take-over and status
    /// paths need, with no agent and no tailer. The factory runs on the first `session.attach`.
    ///
    /// `parent` makes the mirror a **subagent** of another session - Claude's `subagents/agent-*.jsonl`,
    /// Codex's `thread_source: "subagent"` rollout - which the daemon keeps read-only
    /// (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §2.1). It names the parent by
    /// *native* id, which the row keeps; `State::publishable` resolves it to a session id on every
    /// emit (`resolve_native_parent`), so a KAX-spawned Codex parent registered *after* its child,
    /// or re-filed across a restart, is found the next time the row goes out rather than never.
    #[allow(clippy::too_many_arguments)]
    pub fn register_deferred_mirror(
        &self,
        session_id: &str,
        machine_id: &str,
        vendor: Vendor,
        cwd: &str,
        factory: MirrorFactory,
        resume_id: Option<String>,
        binding_id: Option<String>,
        modified_at: Option<String>,
        started_at: Option<String>,
        parent: Option<MirrorParent>,
        status: SessionStatus,
    ) {
        self.register_deferred_mirror_with_origin(
            session_id,
            machine_id,
            vendor,
            cwd,
            factory,
            resume_id,
            binding_id,
            modified_at,
            started_at,
            parent,
            status,
            None,
        );
    }

    /// [`Self::register_deferred_mirror`], naming what started the conversation (#977).
    ///
    /// A separate entry point rather than a twelfth argument on the first, so the thirty-odd callers
    /// that have nothing to say about it do not all learn to say `None`. The origin is applied
    /// **before** the row is first emitted: set afterwards, an agent's `claude -p` run would flash
    /// into every client's list for one frame and then vanish.
    #[allow(clippy::too_many_arguments)]
    pub fn register_deferred_mirror_with_origin(
        &self,
        session_id: &str,
        machine_id: &str,
        vendor: Vendor,
        cwd: &str,
        factory: MirrorFactory,
        resume_id: Option<String>,
        binding_id: Option<String>,
        modified_at: Option<String>,
        started_at: Option<String>,
        parent: Option<MirrorParent>,
        status: SessionStatus,
        origin: Option<MirrorSpawnOrigin>,
    ) {
        let now = (self.inner.deps.now)();
        self.inner.with_state(|state| {
            // **Claimed is asked again here, under the lock that registers** (#1476). Discovery
            // asked before it awaited, and one of this daemon's own chats can name this transcript
            // in between; a mirror registered after that would list the chat a second time with
            // nothing left to retire it.
            if state.sessions.contains_key(session_id)
                || state.deferred_mirrors.contains_key(session_id)
                || state.is_claimed(session_id)
            {
                return;
            }
            if let Some(resume_id) = &resume_id {
                state
                    .mirror_resume_ids
                    .insert(session_id.to_string(), resume_id.clone());
            }
            state
                .origins
                .insert(session_id.to_string(), Origin::Discovered);
            let resolved_repo_root = state.cached_repo_root(cwd);
            let mut summary = crate::state::discovered_summary_with_repo_root(
                session_id,
                machine_id,
                vendor,
                cwd,
                modified_at,
                started_at,
                now,
                status,
                resolved_repo_root,
            );
            if let Some(parent) = &parent {
                // The native id, as the transcript named it. `publishable` resolves it to a session
                // id on every emit, so the answer follows the roster rather than this moment's.
                summary.parent_session_id = Some(parent.native_id.clone());
                summary.parent_tool_call_id = parent.tool_call_id.clone();
                summary.subagent_path = parent.subagent_path.clone();
            }
            if let Some(origin) = origin {
                // `automated` is the *transcript's* claim. A conversation somebody took over is
                // theirs whatever program first wrote the file, so `apply_session_meta` below
                // withdraws it for one (`SessionMetaRecord::kept`); a KAX spawn never gets here
                // with one, because its transcript says `sdk-rs` and it is registered by
                // `start_managed`, not by discovery.
                summary.automated = origin.source.is_automated().then_some(true);
                summary.spawn_source = Some(origin.source);
                summary.spawn_source_detail = origin.detail;
            }
            // **The rehydration that matters.** A mirrored session's id is derived from its
            // transcript and is therefore stable across restarts, so this is the path on which a name
            // or a flag set before a restart comes back — and it is synchronous under the state lock,
            // which is why the metadata was loaded at boot rather than read from the database here.
            state.apply_session_meta(&mut summary);
            state.summaries.insert(session_id.to_string(), summary);
            state.reconcile_kept_descendants();
            if let Some(binding_id) = binding_id {
                state
                    .session_bindings
                    .insert(session_id.to_string(), binding_id);
            }
            state.deferred_mirrors.insert(
                session_id.to_string(),
                DeferredMirror {
                    factory,
                    start_seq: 0,
                    start_offset: None,
                    last_attached_tick: 0,
                    // Never materialised, so there is nothing to carry: the first attach reads the
                    // backfill window.
                    seed: Vec::new(),
                    seed_bytes: 0,
                },
            );
            state.emit_lifecycle(session_id, SessionLifecycleChange::Created, None);
        });
    }

    /// True while a mirror is registered but has no tailer (deferred or evicted).
    #[must_use]
    pub fn is_deferred_mirror(&self, session_id: &str) -> bool {
        self.inner
            .with_state(|state| state.deferred_mirrors.contains_key(session_id))
    }

    /// Retire a mirror completely: emits ended, then drops the summary and any tailer.
    ///
    /// An **origin** question: evicting a row discovery created is a cache decision, where retiring
    /// one KAX spawned would end a session somebody is using.
    pub async fn drop_mirror(&self, session_id: &str) {
        let discovered = self
            .inner
            .with_state(|state| state.origins.get(session_id) == Some(&Origin::Discovered));
        if !discovered {
            return;
        }
        self.stop(session_id).await;
    }

    /// Create the tailer for a deferred mirror. De-duplicated, so N concurrent attaches produce
    /// exactly one tailer.
    async fn materialise_mirror(&self, session_id: &str) -> Result<(), AgentError> {
        // Whoever gets the gate builds it; everyone else waits and then finds it built. The wait is
        // the point — two tailers on one file would each consume seqs the other does not know about.
        let gate = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .materialising
                    .entry(session_id.to_string())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _guard = gate.lock().await;
        // `start_deferred_mirror` is a no-op for a mirror that is no longer deferred, so the loser
        // of the race needs no separate check.
        self.start_deferred_mirror(session_id).await
    }

    async fn start_deferred_mirror(&self, session_id: &str) -> Result<(), AgentError> {
        let vendor = self
            .inner
            .with_state(|state| state.summaries.get(session_id).map(|s| s.vendor));
        if vendor.is_some_and(|vendor| self.provider_refusal(vendor).is_some()) {
            return Ok(());
        }
        let plan = self.inner.with_state(|state| {
            let has_summary = state.summaries.contains_key(session_id);
            // The ring is **cloned**, not taken. A factory that fails leaves the mirror deferred so
            // a later attach can retry, and moving the ring out here would mean that retry -- and
            // every attach after it -- replayed nothing: the failure would silently convert into the
            // empty conversation this whole path exists to prevent.
            let deferred = state.deferred_mirrors.get(session_id).map(|d| {
                (
                    Arc::clone(&d.factory),
                    d.start_seq,
                    d.start_offset,
                    d.last_attached_tick,
                    d.seed.clone(),
                )
            });
            if deferred.is_none() || !has_summary {
                state.deferred_mirrors.remove(session_id);
                return None;
            }
            deferred
        });
        let Some((factory, start_seq, start_offset, last_tick, seed)) = plan else {
            return Ok(());
        };
        self.evict_live_mirrors().await;
        // A factory that fails leaves the mirror deferred: the error goes to the requester and a
        // later attach can retry, rather than stranding a listed summary whose every attach answers
        // `unknown session`.
        let started = factory(start_offset).await?;
        let refused = self.inner.with_state(|state| {
            let Some(summary) = state.summaries.get(session_id).cloned() else {
                return Some(started);
            };
            // The factory awaited disk I/O. A disable may already have settled while this mirror
            // was still deferred, so it must not publish a new live tailer afterwards.
            if self.provider_refusal(summary.vendor).is_some() {
                return Some(started);
            }
            state.deferred_mirrors.remove(session_id);
            state.mirror_tick += 1;
            let tick = state.mirror_tick;
            state.live_mirrors.insert(
                session_id.to_string(),
                LiveMirror {
                    factory,
                    last_attached_tick: tick.max(last_tick),
                },
            );
            let binding_id = state.session_bindings.get(session_id).cloned();
            // The ring the evicted tailer built, carried into its replacement. `Vec::new()` here is
            // what made an evicted mirror render empty for good: the resumed tailer starts at the
            // byte offset it had reached, so nothing re-reads the transcript and nothing refills the
            // buffer.
            state.register(
                session_id,
                summary,
                started,
                binding_id,
                Some((start_seq, seed)),
            );
            None
        });
        if let Some(started) = refused {
            let _ = started.session.stop().await;
        }
        Ok(())
    }

    /// How far a live mirror's tailer has read, or `None` when this session has no tailer.
    ///
    /// The observable half of the stall watchdog: discovery knows how big the transcript is, this
    /// knows how much of it has been consumed, and neither can answer on its own. See
    /// `MirrorDiscovery`'s `visit`, which is where the two are compared.
    #[must_use]
    pub fn mirror_tail_offset(&self, session_id: &str) -> Option<u64> {
        self.inner.with_state(|state| {
            // Live mirrors only. A deferred one has no tailer *by design*, and answering `0` for it
            // would read as a tailer that has consumed nothing — which is the watchdog's alarm.
            if !state.live_mirrors.contains_key(session_id) {
                return None;
            }
            state
                .sessions
                .get(session_id)
                .and_then(|session| session.agent.tail_offset())
        })
    }

    /// Rebuild a live mirror's tailer in place.
    ///
    /// **The repair half of the watchdog, and it is deliberately the eviction path.** `evict_mirror`
    /// already stops a tailer, snapshots the byte offset it reached and the replay ring it built,
    /// and returns the mirror to the deferred map; materialising then resumes from exactly there.
    /// So a rebuild costs no re-read, loses no event and leaves no gap — the mechanism for making a
    /// tailer disappear and come back invisibly is the one eviction is built on, and it is reused
    /// rather than reimplemented.
    ///
    /// A no-op for a mirror that is not live, so a watchdog racing an eviction cannot resurrect a
    /// tailer nobody asked for.
    pub async fn remirror(&self, session_id: &str) {
        if !self
            .inner
            .with_state(|state| state.live_mirrors.contains_key(session_id))
        {
            return;
        }
        self.evict_mirror(session_id).await;
        // The error is dropped rather than reported: nobody asked for this, so there is no caller
        // to answer, and a failed rebuild leaves the mirror deferred — which the next attach
        // retries. That is the same recovery an eviction already relies on.
        let _ = self.materialise_mirror(session_id).await;
    }

    /// Enforce the live-tailer cap **on a timer**, not only when a new mirror is opened.
    ///
    /// `evict_live_mirrors` is reached from one place: materialising a *new* mirror. So the cap is
    /// checked when the set grows and never again — and the set does not only grow by opening. A
    /// reader closing a pane makes a mirror evictable without materialising anything, so nothing
    /// re-runs the check, and the tailer goes on polling its file four times a second for as long
    /// as the daemon lives.
    ///
    /// Measured on this machine, a daemon up for two and a quarter hours against a 485-conversation
    /// corpus had burned **1,160 CPU-seconds** — about 14% of a core, sustained — where the same
    /// binary started fresh against the same corpus burned 3.8s in five minutes. 90 threads against
    /// 52, 174 MB against 39. That is the shape of tailers nobody is watching, accumulating.
    ///
    /// This does not claim to be the whole of the reported "a mirror stops updating and reopening
    /// does not help": that reproduces only on a daemon left running, and this is the accumulation
    /// most clearly visible in it. What it does claim is that a cap enforced only on growth is not
    /// a cap.
    pub async fn sweep_live_mirrors(&self) {
        self.evict_live_mirrors().await;
    }

    /// Apply provider plugin changes without retiring conversations or their replay buffers.
    pub async fn settle_provider_plugins(&self) {
        let (off, resume) = self.inner.with_state(|state| {
            let off: Vec<(String, bool)> = state
                .summaries
                .values()
                .filter(|s| self.provider_refusal(s.vendor).is_some())
                .map(|s| {
                    (
                        s.session_id.clone(),
                        state.live_mirrors.contains_key(&s.session_id),
                    )
                })
                .collect();
            let resume: Vec<String> = state
                .deferred_mirrors
                .keys()
                .into_iter()
                .filter(|id| {
                    state.has_viewers(id)
                        && state
                            .summaries
                            .get(id)
                            .is_some_and(|s| self.provider_refusal(s.vendor).is_none())
                })
                .collect();
            (off, resume)
        });
        for (id, mirror) in off {
            if mirror {
                self.evict_mirror(&id).await;
            } else {
                let _ = self.end_agent(&id).await;
            }
        }
        for id in resume {
            let _ = self.materialise_mirror(&id).await;
        }
    }

    /// Free live tailers until one more fits under the cap. Only mirrors with zero attached
    /// connections are candidates; if every one is attached the cap is exceeded rather than
    /// enforced, because concurrency there is user-driven.
    async fn evict_live_mirrors(&self) {
        loop {
            let victim = self.inner.with_state(|state| {
                if state.live_mirrors.len() < state.deps.max_live_mirrors {
                    // Under the cap again, so the next breach is news. Latched `true` forever, the
                    // warning described the first breach of a daemon's life and stayed silent
                    // through every one after it — including the one somebody is debugging.
                    state.live_mirror_cap_warned = false;
                    return None;
                }
                let mut oldest: Option<(String, u64)> = None;
                for session_id in state.live_mirrors.keys() {
                    if state.has_viewers(&session_id) {
                        continue;
                    }
                    let tick = state
                        .live_mirrors
                        .get(&session_id)
                        .map_or(u64::MAX, |m| m.last_attached_tick);
                    if oldest.as_ref().is_none_or(|(_, best)| tick < *best) {
                        oldest = Some((session_id, tick));
                    }
                }
                if oldest.is_none() && !state.live_mirror_cap_warned {
                    state.live_mirror_cap_warned = true;
                    eprintln!(
                        "[daemon] all {} live mirrors are attached; exceeding max_live_mirrors",
                        state.live_mirrors.len()
                    );
                }
                oldest.map(|(id, _)| id)
            });
            let Some(victim) = victim else { return };
            self.evict_mirror(&victim).await;
        }
    }

    /// Stop a mirror's tailer and put it back in the deferred map at the byte offset and seq it
    /// reached. Emits nothing: the mirror is not ended, merely not being watched.
    async fn evict_mirror(&self, session_id: &str) {
        let taken = self.inner.with_state(|state| {
            let live = state.live_mirrors.remove(session_id)?;
            // Taken out of the map *before* the agent is stopped, which is what makes the close
            // silent: `finish_session` retires a registration it can still find, and this one is
            // already gone. Owned locally rather than parked in `closing` (which `stop` does),
            // because an evicted mirror has no withdrawals to emit and no ending to announce.
            state.invalidate_input(session_id);
            let session = state.sessions.remove(session_id)?;
            // Held here too, for the window before the deferred entry below exists: an awakening
            // that lands in it finds no session and no mirror to carry the numbering from.
            state.raise_seq_floor(session_id, session.last_seq() + 1);
            Some((live, session))
        });
        let Some((live, session)) = taken else { return };
        let agent = Arc::clone(&session.agent);
        let _ = agent.stop().await;
        self.inner.await_pump(session_id, session.epoch).await;
        self.inner.with_state(|state| {
            // Snapshot AFTER stopping: `stop` drains lines already read from the file, and those
            // consume seqs and are covered by the tailer's offset.
            let start_offset = session.tail_offset();
            // And the replay ring with it. Keeping the offset without the ring is the combination
            // that renders an empty conversation: the resumed tailer skips what it already read, and
            // there is nothing left to replay in its place.
            let seed = session.snapshot();
            let seed_bytes = seed.iter().map(|entry| entry.bytes).sum();
            state.deferred_mirrors.insert(
                session_id.to_string(),
                DeferredMirror {
                    factory: live.factory,
                    start_seq: session.last_seq() + 1,
                    start_offset,
                    last_attached_tick: live.last_attached_tick,
                    seed,
                    seed_bytes,
                },
            );
            state.trim_deferred_seeds();
        });
    }

    // ---------------------------------------------------------------- attach

    pub(crate) async fn attach(&self, session_id: &str, from_seq: i64, ctx: &ReplyContext) {
        // Relay bindings are isolated session namespaces. The forwarder must allow the machine-key
        // fallback for `session.attach`, but that command still cannot attach to a session owned by
        // another binding. Local callers intentionally retain the machine-wide view.
        if let Some(binding_id) = ctx.binding_id.as_deref().filter(|_| !ctx.local) {
            if !self.session_is_listed_for(binding_id, session_id) {
                self.inner.with_state(|state| {
                    state.reply_error(
                        ctx,
                        session_id,
                        &format!("unknown session {session_id}"),
                        None,
                    );
                });
                return;
            }
        }
        let needs_materialise = self.inner.with_state(|state| {
            !state.sessions.contains_key(session_id)
                && state.deferred_mirrors.contains_key(session_id)
        });
        if needs_materialise {
            // First attach to a discovered mirror: build its tailer now, then attach for real.
            if let Err(err) = self.materialise_mirror(session_id).await {
                self.inner
                    .with_state(|state| state.reply_error(ctx, session_id, &err.to_string(), None));
                return;
            }
        }
        /*
          The vendor half of the `session.commands` reply below, from disk, for a session whose
          agent has not spoken: a mirror has no agent to speak, and a fresh spawn's handshake lands
          after the attach that asked. Read here — outside the lock, on a blocking thread, cached
          30 s per `(vendor, cwd)` — because the walk visits every enabled plugin's directory. See
          `DiskCommandCache` and `State::session_commands`.
        */
        let fallback = {
            let key = self.inner.with_state(|state| {
                state
                    .summaries
                    .get(session_id)
                    .map(|summary| (summary.vendor, summary.cwd.clone()))
            });
            match key {
                Some((vendor, cwd)) if self.provider_refusal(vendor).is_none() => {
                    self.inner.disk_commands.get(vendor, &cwd).await
                }
                _ => Vec::new(),
            }
        };
        self.inner.with_state(|state| {
            if !state.sessions.contains_key(session_id)
                && !state.deferred_mirrors.contains_key(session_id)
            {
                // Replied to the requester only: a broadcast would tell every client about one
                // connection's mistake.
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("unknown session {session_id}"),
                    None,
                );
                return;
            }
            if state.live_mirrors.contains_key(session_id) {
                state.mirror_tick += 1;
                let tick = state.mirror_tick;
                if let Some(live) = state.live_mirrors.get_mut(session_id) {
                    live.last_attached_tick = tick;
                }
            }
            let identity = identity_of(ctx, None);
            match state.connections.get_mut(&ctx.connection_id) {
                Some(conn) => {
                    conn.identity = identity;
                    conn.sessions.insert(session_id.to_string());
                }
                None => {
                    let mut sessions = HashSet::new();
                    sessions.insert(session_id.to_string());
                    state
                        .connections
                        .insert(ctx.connection_id.clone(), Connection { identity, sessions });
                }
            }
            let replay = state
                .sessions
                .get(session_id)
                .map(|s| s.buffered(from_seq))
                .or_else(|| {
                    state.deferred_mirrors.get(session_id).map(|mirror| {
                        mirror
                            .seed
                            .iter()
                            .filter(|entry| entry.event.seq >= from_seq)
                            .map(|entry| entry.event.clone())
                            .collect()
                    })
                })
                .unwrap_or_default();
            for event in replay {
                state.reply(
                    ctx,
                    kax_protocol::generated::DaemonEvent::SessionEvent(event),
                );
            }
            state.emit_presence(session_id);
            // The `turn` event is ephemeral (not in the replay buffer), so an attaching client would
            // otherwise render "Keyboard free" until the next turn change. Replayed to this
            // connection only, never broadcast.
            if let Some(lease) = state.turns.get(session_id) {
                let event = kax_protocol::generated::Turn {
                    r#type: kax_protocol::generated::Turn::TYPE.to_string(),
                    session_id: session_id.to_string(),
                    holder: Some(lease.holder.clone()),
                    expires_at: Some(lease.expires_at.clone()),
                    taken_from: None,
                };
                state.reply(ctx, kax_protocol::generated::DaemonEvent::Turn(event));
            }
            /*
              The send queue, for the same reason and by the same route as the lease above: it is
              **out-of-band state**, so unlike everything in `replay` it has no seq and is not in the
              buffer a `fromSeq` walks. A client attaching after somebody queued a message would
              otherwise never learn of it — no strip, and a turn that later arrives from nowhere.

              Replayed to this connection only, never broadcast: every other viewer already has it.
              `QueueState` documents the replay as part of the contract, and the promise was made
              before the code was written — an independent review is what noticed the gap.
            */
            state.reply_queue_state(ctx, session_id);
            /*
              And what the composer's `/` menu may offer here, out-of-band for the same reason the
              queue is: it has no seq, so a `fromSeq` walk never reaches it. A client that attached
              without this would open a menu with nothing in it and type every command as text —
              which is what a daemon predating the event legitimately produces, and therefore
              indistinguishable from one.
            */
            state.reply_session_commands(ctx, session_id, &fallback);
        });
        // Outside `with_state`, because reading it means touching the bridge. See
        // `SessionManager::replay_pty_activity`.
        self.replay_pty_activity(session_id, ctx);
    }

    // ----------------------------------------------------------- write intent

    /// A daemon-owned result. Attribution is internal, so session.input cannot forge this origin.
    pub async fn submit_reply_command_result(
        &self,
        session_id: &str,
        run_id: &str,
        epoch: u64,
        text: String,
        ctx: &ReplyContext,
    ) {
        let command: SessionInput = serde_json::from_value(json!({
            "type": "session.input", "sessionId": session_id,
            "userId": ctx.identity.as_ref().map(|i| i.user_id.as_str()).unwrap_or(""),
            "text": text, "clientMsgId": format!("reply-command:{run_id}"),
            "queueWhenBusy": true,
        }))
        .expect("internal session.input shape");
        self.input_with_review(command, ctx, true, None, Some((run_id.into(), epoch)))
            .await;
    }

    /// Resolve only a live SDK binding: results never become keystrokes or awaken another agent.
    pub fn reply_command_target(
        &self,
        session_id: &str,
        user_id: &str,
    ) -> Result<(String, u64), String> {
        self.inner.with_state(|state| {
            if state.effective_role(session_id, user_id) == Role::Observer
                || state.provider_suspended(session_id)
            {
                return Err("reply commands need a live writable SDK session".into());
            }
            let session = state
                .sessions
                .get(session_id)
                .ok_or("reply commands need a live writable SDK session")?;
            if session.agent.pty().is_some() || state.state_of(session_id) != SessionState::Alive {
                return Err("reply commands need a live writable SDK session".into());
            }
            let summary = state.summaries.get(session_id).ok_or("unknown session")?;
            Ok((summary.cwd.clone(), session.epoch))
        })
    }

    /// `session.input` — **write intent**, the trigger that replaced the take-over ritual.
    ///
    /// Sending the first message to a `dead` conversation *awakens* it and then delivers the
    /// message, in that order, with no prompt. The silence is not a claim that awakening is safe: it
    /// is justified by divergence detection being the thing that protects the data, and by the
    /// alternative — a refusal, or a ritual — standing in front of the overwhelmingly common case
    /// where nothing is competing.
    ///
    /// `awakened` marks the retry an awakening was performed *for*. **Exactly one awakening per
    /// message, and this is what enforces it.** Without it the retry can find the conversation
    /// `dead` again — a resumed agent that exits immediately — and awaken a second time, which
    /// awakens a third, unbounded. Measured: it exhausted a test worker's heap.
    pub(crate) fn input<'a>(
        &'a self,
        command: SessionInput,
        ctx: &'a ReplyContext,
        awakened: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        self.input_inner(command, ctx, awakened, None, None, None, false)
    }

    pub(crate) fn input_from_client<'a>(
        &'a self,
        command: SessionInput,
        ctx: &'a ReplyContext,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        let reset_peer_hop = command.plugin_origin.is_none();
        self.input_inner(command, ctx, false, None, None, None, reset_peer_hop)
    }

    pub(crate) fn input_with_peer<'a>(
        &'a self,
        command: SessionInput,
        ctx: &'a ReplyContext,
        awakened: bool,
        peer_origin: Option<crate::peer::PeerWriteOrigin>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        self.input_inner(command, ctx, awakened, None, None, peer_origin, false)
    }

    pub(crate) fn input_with_review<'a>(
        &'a self,
        command: SessionInput,
        ctx: &'a ReplyContext,
        awakened: bool,
        reviewed: Option<crate::input_provenance::ReviewedInput>,
        reply_command: Option<(String, u64)>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        self.input_inner(command, ctx, awakened, reviewed, reply_command, None, false)
    }

    #[allow(clippy::too_many_arguments)] // Shared internal delivery path for human, reviewed, and peer inputs.
    fn input_inner<'a>(
        &'a self,
        command: SessionInput,
        ctx: &'a ReplyContext,
        awakened: bool,
        reviewed: Option<crate::input_provenance::ReviewedInput>,
        reply_command: Option<(String, u64)>,
        peer_origin: Option<crate::peer::PeerWriteOrigin>,
        reset_peer_hop: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            // `/compact` is an operation, including for vendors whose CLI has no slash parser.
            // Never submit it as an ordinary prompt and claim compaction happened.
            if command.text.split_whitespace().next() == Some("/compact") {
                self.inner.with_state(|state| state.reply_error(ctx, &command.session_id,
                    "use the explicit session.context compact action; /compact cannot be sent as an ordinary prompt",
                    Some(&command.client_msg_id)));
                return;
            }
            let admission = self
                .rewind_delivery_gate(&command.session_id)
                .read_owned()
                .await;
            /*
              **A plugin prompt becomes its text here, before anything else reads it** -- the
              `user_message` logged below, a queue that holds it, the turn that delivers it. See
              `crate::plugin_prompts`. Not on the retry an awakening makes: that carries this same,
              already expanded, command.

              Nor on two kinds of message the expansion would break. One carrying **mentions**: their
              offsets point into the text as typed, and a moved `@Bob` stops being a mention, which
              would send a message meant for Bob to the agent instead of holding it. And one for a
              **terminal** session, where text is typed into the CLI as keystrokes and a template's
              line breaks would submit it a paragraph at a time.
            */
            let mut command = command;
            if reply_command.is_none()
                && !awakened
                && command.mentions.is_empty()
                && !self.has_terminal(&command.session_id)
            {
                if let Some(expanded) = self
                    .inner
                    .deps
                    .plugin_prompts
                    .as_ref()
                    .and_then(|prompts| prompts.expand(&command.text))
                {
                    command.text = expanded;
                }
            }
            // `/compact` is an operation, including for vendors whose CLI has no slash parser.
            // Never submit it as an ordinary prompt and claim compaction happened.
            if command.text.split_whitespace().next() == Some("/compact") {
                self.inner.with_state(|state| state.reply_error(ctx, &command.session_id,
                    "use the explicit session.context compact action; /compact cannot be sent as an ordinary prompt",
                    Some(&command.client_msg_id)));
                return;
            }
            let session_id = command.session_id.clone();
            let msg_id = command.client_msg_id.clone();
            enum Next {
                Done,
                Awaken,
                /// The agent to hand the text to, and whether a refusal is this session's news.
                ///
                /// `true` only when the daemon both logged a `user_message` for this send **and**
                /// that log entry is what started the lifecycle — see the `Err` arm below, which
                /// is the whole reason the flag is carried instead of recomputed.
                ///
                /// The third field is **what to send**, which is no longer `command.text`: a
                /// message that flushes a held exchange carries it in front. Passed rather
                /// than recomputed after the lock, because the queue was drained *inside* it
                /// and recomputing would find it empty.
                ///
                /// The fourth is the send queue this delivery drained **and did not log** —
                /// non-empty only on the `pty` path, where R2 makes the tail the sole writer. It
                /// travels so a refusal can put it back; see [`Session::restore_queued`]. Empty on
                /// the `sdk` path, whose queued messages are already in the numbered stream and so
                /// survive a refusal there.
                Deliver(
                    Arc<dyn crate::adapter::AgentSession>,
                    bool,
                    String,
                    Vec<QueuedMessage>,
                    // A branch's carried conversation this send took (#1027), so a refusal puts
                    // back exactly this one — owned by the delivery, not by the session.
                    Option<String>,
                    // What to remember about who composed this turn once it is delivered (#1133):
                    // the words as typed, the attribution keys of its `user_message`, and when the
                    // send began. `None` when the turn merges messages from different authors,
                    // which one row cannot attribute.
                    Option<(String, String, String)>,
                ),
                /// A message just queued that asked to steer the running turn (#1443).
                Steer(Arc<dyn crate::adapter::AgentSession>, String),
            }
            // Read before the lock, because the bridge map is a different lock and the two are never
            // held together. See `crate::pty::bridge`'s header.
            let has_terminal = self.has_terminal(&session_id);
            // The level this message asked for, which travels with it — delivered now, or queued and
            // delivered with the turn it starts. A word that is not a level is dropped rather than
            // handed to the vendor: the wire type is a bare string in Rust, so its pattern is checked
            // here. Held messages (mentions) carry none: the turn they ride is somebody else's.
            let effort = command
                .effort
                .clone()
                .filter(|effort| is_effort_word(effort));
            // The level of the turn this send starts: its own, or — when it carries waiting messages
            // in front of it and chose none — the newest one they chose, as a flush would.
            let mut turn_effort = effort.clone();
            // The reply language this message pinned (#1383), defanged once here because it becomes
            // prompt text. Chosen like the effort: its own, or the newest one a carried queue chose.
            let reply_language = command
                .reply_language
                .as_deref()
                .and_then(crate::reply_language::sanitize);
            let mut turn_language = reply_language.clone();
            if let Some(refusal) = command
                .plugin_origin
                .as_ref()
                .and_then(plugin_origin_refusal)
            {
                self.inner.with_state(|state| {
                    state.reply_error(ctx, &session_id, refusal, Some(&msg_id));
                });
                return;
            }
            // Whether this send took the conversation back out of the archive, so the set can be
            // persisted once the state lock has dropped. See `State::unfile_on_write`.
            let mut unfiled = false;
            let mut input_receipts = Vec::new();
            let next = self.inner.with_state(|state| {
                if let Some((_, epoch)) = &reply_command {
                    if !state.sessions.get(&session_id).is_some_and(|s| s.epoch == *epoch && s.agent.pty().is_none()) {
                        state.reply_error(ctx, &session_id, "command result was not submitted: the session ended or its binding changed", Some(&msg_id));
                        return Next::Done;
                    }
                }
                // An id nobody has heard of is **unknown**, not dead — checked first so it keeps
                // answering with the `clientMsgId` echo that lets a client hand the typed message
                // back, rather than being routed into an awakening that has nothing to awaken.
                if !state.summaries.contains_key(&session_id) {
                    state.emit_error(
                        &session_id,
                        &format!("unknown session {session_id}"),
                        Some(&msg_id),
                    );
                    return Next::Done;
                }
                if let Some(seal) = &reviewed {
                    if state.state_of(&session_id) != SessionState::Alive || !state.sessions.get(&session_id).is_some_and(|s| seal.valid_for(&session_id, s.epoch)) {
                        state.reply_error(ctx, &session_id, "the reviewed native registration changed; input was not sent", Some(&msg_id));
                        return Next::Done;
                    }
                }
                // State next, and before the session lookup: a conversation nothing of ours executes
                // is unwritable whether or not its tailer has been materialised.
                if state.provider_suspended(&session_id) || state.stopping.contains(&session_id) {
                    state.reply_error(ctx, &session_id, "this session is suspended or being stopped; resume it explicitly before sending", Some(&msg_id));
                    return Next::Done;
                }
                match state.state_of(&session_id) {
                    SessionState::Occupied => {
                        let message = state.occupied_refusal(&session_id);
                        state.emit_error(&session_id, &message, Some(&msg_id));
                        return Next::Done;
                    }
                    SessionState::Dead if !awakened => return Next::Awaken,
                    SessionState::Dead => {
                        state.emit_error(
                            &session_id,
                            "the session was resumed but is no longer running, so your message was \
                             not delivered",
                            Some(&msg_id),
                        );
                        return Next::Done;
                    }
                    SessionState::Alive => {}
                }
                let Some(session) = state.sessions.get(&session_id) else {
                    state.emit_error(
                        &session_id,
                        &format!("unknown session {session_id}"),
                        Some(&msg_id),
                    );
                    return Next::Done;
                };
                // Queueable SDK input can wait safely without starting a turn while Stop
                // is pending. A simultaneous queue.flush must not discard that message.
                if session.interrupting && (!command.queue_when_busy || has_terminal) {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "interruption in progress; retry after it finishes",
                        Some(&msg_id),
                    );
                    return Next::Done;
                }
                let agent = Arc::clone(&session.agent);
                let who = identity_of(ctx, Some(&command.user_id));
                if peer_origin.is_none()
                    && state.effective_role(&session_id, &who.user_id) == Role::Observer
                {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "observer role is read-only",
                        Some(&msg_id),
                    );
                    return Next::Done;
                }
                // ------------------------------------------------------------ mentions
                //
                // **Before the `pty` branch, deliberately.** A held message must not reach the
                // agent at all, and in `pty` mode "reaching the agent" is a byte write to a live
                // terminal — so a check placed after that branch would have typed the message into
                // the CLI and then decided not to send it.
                //
                // Authorisation is by `may_be_mentioned` rather than `effective_role`: these ids
                // come off the wire, and a default of `Collaborator` for an id nobody has heard of
                // would let any string mint a badge. Unusable mentions are **dropped, never
                // refused** — see `mentions::usable_mentions`. If that empties the list the message
                // is no longer a mention and falls through to the ordinary paths below, which is the
                // failure direction that matters: a message held for a mention the daemon refused to
                // honour is one nobody ever receives.
                let usable =
                    crate::mentions::usable_mentions(&command.text, &command.mentions, |user_id| {
                        state.may_be_mentioned(&session_id, user_id)
                    });
                if crate::mentions::is_held(&usable) {
                    // Logged for the humans, and **`mentions` on the event is what tells every
                    // reader the agent never saw this turn.** In `pty` mode this is also the one
                    // place a `user_message` is emitted by the daemon rather than by the tail (§7.2
                    // R2): the message is never typed into the CLI, so the CLI never writes it to
                    // its transcript and the tail has nothing to normalize. R2 forbids echoing a
                    // turn the tail will also write; there is no such turn here.
                    //
                    // **And it carries the plugin attribution like every other turn this daemon
                    // writes** (#1114). This branch runs *before* the queue and delivery branches and
                    // builds its payload from scratch, which is exactly why it was the one emit that
                    // did not stamp -- the same shape as the image send #1111 fixed, one branch over.
                    // A held turn is still a turn a reader sees, and a plugin's held message drawn
                    // under the person's name is the misattribution this whole field exists to
                    // prevent: it is not a permission question, only who composed the words.
                    let mut data = crate::automation::user_message_author(
                        &who.user_id,
                        &who.name,
                        &command.text,
                        command.plugin_origin.as_ref(),
                        Some(&command.client_msg_id),
                        reply_command.as_ref().map(|(id, _)| id.as_str()),
                    );
                    data["mentions"] = json!(usable);
                    let seq = state.emit_session_event(&session_id, EventKind::UserMessage, data);
                    if let Some(session) = state.sessions.get_mut(&session_id) {
                        if let Some(seq) = seq {
                            session.hold(crate::mentions::HeldMessage {
                                seq,
                                from_name: who.name.clone(),
                                // Stripped: the recipients are named on the left of the carried
                                // line, so the `@...` runs would say them a second time -- and a
                                // second form of address inside the body works against the very
                                // thing the wrapper is establishing.
                                text: crate::mentions::strip_mentions(&command.text, &usable),
                                to_names: usable.iter().map(|m| m.name.clone()).collect(),
                            });
                        }
                        // Both halves of D4 in one place: the people named now owe an answer, and
                        // the sender no longer does, whether or not this message named anybody back.
                        let bumped = session
                            .bump_pending(usable.iter().map(|m| m.user_id.clone()), &who.user_id);
                        let cleared = session.clear_pending(&who.user_id);
                        if bumped || cleared {
                            state.emit_mention_state(&session_id);
                        }
                    }
                    // A held message is still somebody writing in the conversation, so it brings an
                    // archived one back exactly as a delivered one does.
                    unfiled = state.unfile_on_write(&session_id);
                    // No `agent.send`, and no `Operation::Send` fed to the lifecycle: nothing is
                    // executing, so a session that was idle stays idle rather than showing a turn
                    // that will never settle.
                    return Next::Done;
                }
                // ------------------------------------------------------------- the send queue
                //
                // **After the mention check and before everything else.** A message naming a
                // colleague was addressed to a human and must reach them now, so it takes the held
                // path above and never arrives here; and a message that is about to wait for a turn
                // boundary must not drain the held exchange, which belongs to whichever turn
                // actually reaches the agent.
                //
                // `sdk` bindings only. In `pty` mode the vendor's own TUI implements this feature —
                // typing at a busy `claude` or `codex` queues in the CLI — so a second queue here
                // would hold a message the terminal was ready to accept. See the design doc.
                if command.queue_when_busy && !has_terminal {
                    let busy = state.sessions.get(&session_id).is_some_and(|s| {
                        s.interrupting || *s.lifecycle.state() != SessionActivityState::Idle
                    });
                    if busy {
                        let now = state.now();
                        let queued = state.sessions.get_mut(&session_id).map(|s| {
                            s.enqueue(
                                &who.user_id,
                                &who.name,
                                &command.text,
                                &now,
                                command.plugin_origin.clone(),
                                Some(command.client_msg_id.clone()),
                                crate::session::TurnChoices {
                                    reply_command_run_id: reply_command.as_ref().map(|(id, _)| id.clone()),
                                    effort: effort.clone(),
                                    reply_language: reply_language.clone(),
                                    peer_origin: peer_origin.clone(),
                                },
                            )
                        });
                        match queued {
                            Some(Ok(queued_id)) => {
                                if reset_peer_hop
                                    && peer_origin.is_none()
                                    && command.plugin_origin.is_none()
                                {
                                    state.peer_hops.remove(&session_id);
                                }
                                if let Some(message) = state.sessions.get_mut(&session_id).and_then(|s| s.queued_message_mut(&queued_id)) {
                                    message.reviewed = reviewed.clone();
                                }
                                // **D4 applies to a queued message too.** The badge tracks whether
                                // its owner has spoken, and somebody who answers their colleague by
                                // queueing a turn has spoken — leaving it lit until the flush would
                                // badge them for a reply they already wrote.
                                let cleared = state
                                    .sessions
                                    .get_mut(&session_id)
                                    .is_some_and(|s| s.clear_pending(&who.user_id));
                                if cleared {
                                    state.emit_mention_state(&session_id);
                                }
                                // Nothing enters the numbered stream: this has not been said to the
                                // agent, and the archive records what the agent saw. The queue is
                                // out-of-band state instead, which is also why it is broadcast
                                // rather than replied — see `State::emit_queue_state`.
                                state.emit_queue_state(&session_id);
                                unfiled = state.unfile_on_write(&session_id);
                                // **A steer, when the agent can take one (#1443).** Queued first, so
                                // it is visible and withdrawable while the agent has not read it;
                                // an agent that cannot steer leaves it waiting, as before.
                                if command.steer && agent.can_steer() {
                                    return Next::Steer(Arc::clone(&agent), queued_id);
                                }
                                return Next::Done;
                            }
                            // Refused, never silently dropped. A cap that discarded the oldest
                            // would delete something a person is still waiting to say, which is the
                            // stranded-queue defect this whole feature is designed against. The
                            // `clientMsgId` echo is what hands the draft back to them.
                            Some(Err(refusal)) => {
                                state.reply_error(
                                    ctx,
                                    &session_id,
                                    &refusal.message(),
                                    Some(&msg_id),
                                );
                                return Next::Done;
                            }
                            // The session went between the lookup above and here. Fall through to
                            // the ordinary paths, which refuse it with their own words.
                            None => {}
                        }
                    }
                }
                /*
                  **A plugin's turn is refused on a `pty` binding before anything is consumed.**

                  This branch has nowhere to put the stamp, and the honest answer is to say so
                  instead of taking the turn and dropping the claim. In `pty` mode a send is a
                  **byte write into the vendor's terminal** (§7.2): the process reads it as
                  keystrokes, and what comes back is whatever the vendor's own TUI decided to do
                  with them — its own queueing, its own escape handling, its own slash commands.
                  There is no message boundary at which "this turn was composed by a plugin"
                  is true, because KAX never sees the turn. The tail-derived `user_message`
                  this path parks an author for (`Session::expect_user_message`) records only
                  *text*, matched exactly, and R2 makes the tail the sole writer precisely
                  because the turn is the CLI's rather than ours.

                  So the two outcomes are: carry the claim onto a turn whose shape the daemon
                  cannot vouch for, or refuse. Carrying it was tried — it means a
                  `PendingAuthor` field, and the stamp lands on whatever the tail next reports
                  with matching text, which for a byte write is not reliably the plugin's turn
                  at all. Refusing is the truthful one, and it is what the product already
                  assumes: `hostInstall.ts`'s `acceptsPluginInput` excludes a `pty` destination
                  when a plugin chooses one, so **no shipped caller chooses one** — which is a
                  statement about the choice, not about this line. That check is the *sending
                  client's own view* of the session and can be stale by the time the command
                  arrives, so a T1 rebind landing after it is exactly how a caller that chose a
                  chat reaches a mode that cannot express the stamp. This is the daemon agreeing with the host rather
                  than silently disagreeing with it (#1110).

                  **Above the drain, and that placement is not cosmetic (#1110 review).** The
                  two `drain_*` calls below take the session's pending state — a held @-mention
                  exchange and a stranded send queue — and hand it to *this* turn. Refusing after
                  them would consume both on behalf of a send that is then thrown away: the
                  transcript would survive (`drain_held` only takes the carry list, and the events
                  were numbered when they were held), but the next real message would no longer
                  carry that exchange to the agent, so a colleague's question would stop reaching
                  it with nothing on screen to say why. Returning here leaves every one of those
                  paths untouched for the next honest send.

                  **A held turn is not what this refuses.** An attributed command that names a
                  colleague is logged and held by the branch above, on a `pty` binding as much as
                  any other — it is never typed into the CLI, so there is no terminal turn for the
                  stamp to be missing from. What is refused is plugin input *delivered into the
                  terminal*, which is the only thing this branch would have turned into keystrokes.

                  And before the lease is taken, so a refused plugin send does not cost the person
                  their turn: nothing has been written, and the keyboard is still free for whoever
                  is actually typing. The refusal carries the `clientMsgId`, so whoever sent it can
                  tie the answer to the send it refused. The person is told either way — on this
                  build's client the answer is *reported* rather than handed back as a composer
                  draft, because the words were never theirs to resend; see `controller.ts`'s refusal
                  path.

                  **What the plugin itself learns is less, and the gap is worth naming rather than
                  implying.** `hostInstall.ts`'s `runtime.sendInput` calls a `void` sender and answers
                  the frame `true` once it has *dispatched* — before any daemon goes near the command
                  — so this refusal reaches the person's notice and not the plugin's call result. That
                  is true of every `session.input` refusal, not only this one, and it predates this
                  branch; closing it means giving the plugin API a way to correlate a daemon
                  `clientMsgId` answer back to the call that produced it, which is a change to the
                  host contract rather than to attribution. Named here so the next reader does not
                  infer a promise this line does not make.
                */
                if has_terminal && command.plugin_origin.is_some() {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "a plugin cannot send into a terminal session; its turn could not be attributed",
                        Some(&msg_id),
                    );
                    return Next::Done;
                }
                if has_terminal && peer_origin.is_some() {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "session-to-session write mode is not supported on a terminal session",
                        Some(&msg_id),
                    );
                    return Next::Done;
                }
                // Not held, so this message is the one that flushes. Drained under the same lock
                // that logged it, so two senders racing cannot both carry the same exchange.
                let (carried, omitted) = state
                    .sessions
                    .get_mut(&session_id)
                    .map(Session::drain_held)
                    .unwrap_or_default();
                // **The send queue drains ahead of whoever types next**, which is the same rule as
                // the line above and is what keeps a held queue from being stranded. It can only be
                // non-empty here after a settle this design does not flush on — `cancelled`,
                // `error`, `exited`, `stopped`, `rebound` — so this is the recovery path for
                // exactly those, and it needs no separate gesture: the next thing anybody says
                // carries them.
                let queued = state
                    .sessions
                    .get_mut(&session_id)
                    .map(Session::drain_queued)
                    .unwrap_or_default();
                input_receipts.extend(queued.iter().map(|message| message.reviewed.as_ref().filter(|seal| state.sessions.get(&session_id).is_some_and(|s| seal.valid_for(&session_id, s.epoch))).map(|seal| seal.receipt)));
                if !carried.is_empty() || omitted > 0 { input_receipts.push(None); }
                input_receipts.push(reviewed.as_ref().map(|seal| seal.receipt));
                if !queued.is_empty() {
                    state.emit_queue_state(&session_id);
                }
                if turn_effort.is_none() {
                    turn_effort = queued.iter().rev().find_map(|message| message.effort.clone());
                }
                if turn_language.is_none() {
                    turn_language = queued
                        .iter()
                        .rev()
                        .find_map(|message| message.reply_language.clone());
                }
                if let Some(session) = state.sessions.get_mut(&session_id) {
                    if session.clear_pending(&who.user_id) {
                        state.emit_mention_state(&session_id);
                    }
                }

                if has_terminal {
                    // In `pty` mode `send()` is a byte write to the terminal, so it goes through the
                    // same lease every keystroke does (§7.2 R3). Deliberately *not* extended to `sdk`
                    // mode, where the lease has always been advisory: R3 is about arbitrating a
                    // channel that has no message boundaries to attribute.
                    //
                    // **One identity, resolved once above** — issue #148's C7. The TypeScript
                    // role-checked `identity_of(ctx, Some(user_id))` and leased
                    // `identity_of(ctx, None)`, so on a socket that never sent `client.hello` the
                    // caller was authorised as `bob` and took the lease as `anon-<conn>`; the port
                    // transcribed it. Harmless over the relay, which stamps `ctx.identity` over
                    // both, and wrong on a local socket — which is exactly the inconsistency
                    // `identity_of`'s own docstring says it exists to prevent.
                    if let Some(denied) = state.claim_turn(&session_id, ctx, who.clone()) {
                        state.reply_error(ctx, &session_id, &denied, Some(&msg_id));
                        return Next::Done;
                    }
                    // The last refusal this path can meet before the write, so from here the send
                    // counts as somebody continuing the conversation. See the `sdk` path's copy.
                    unfiled = state.unfile_on_write(&session_id);
                    // §7.2 R2: **no optimistic rendering in PTY mode.** The PTY echoes the keystrokes
                    // to every terminal view and the CLI then writes the user turn to the transcript,
                    // which the tail normalizes — so emitting one here would put the same turn in the
                    // log twice, and `clientMsgId` cannot reconcile them because the transcript does
                    // not carry it. The tail is the sole writer (I4).
                    //
                    // **But who typed it is not the tail's to know.** The vendor transcript records
                    // no identity, so the `user_message` that comes back carries only text, and every
                    // reader — including the person who typed it — saw their own turn drawn as
                    // somebody else's. R2 forbids *emitting* a turn here; it does not forbid
                    // remembering who sent one, so the sender is parked and stamped onto the tail's
                    // own event when it arrives.
                    let now = state.now();
                    if let Some(session) = state.sessions.get_mut(&session_id) {
                        session.expect_user_message(
                            &who.user_id,
                            &who.name,
                            &command.text,
                            Some(&command.client_msg_id),
                            &now,
                        );
                    }
                    // **The carry goes in front of the keystrokes, on one line.** A PTY write is
                    // typing and a newline submits the prompt, so `carry_line` re-marks internal
                    // newlines as `¶` (see `mentions.rs`). What the human typed is parked *without*
                    // the carry on purpose: `Session::attributed` matches a parked author against
                    // the **post-strip** text, and `kax-adapter`'s mirror strips the wrapper back
                    // out — so the plain text is exactly what will come back to be matched.
                    let to_send = match crate::mentions::carry_line(&carried, omitted) {
                        Some(carry) => format!("{carry}{}", command.text),
                        None => command.text.clone(),
                    };
                    // **A terminal never *accepts* into the queue, but it can inherit one.** The
                    // enqueue arm above is gated on `!has_terminal`, so the only way a `pty` session
                    // holds queued messages is a T1 rebind out of `sdk` mode while some were
                    // waiting: that settles with `rebound`, which this design holds rather than
                    // flushes. Carrying them here is what stops them being stranded by a mode
                    // change nobody connected to them.
                    //
                    // Flattened for the same reason the carry above is — a newline submits the
                    // prompt — and **not** logged, because R2 makes the tail the sole writer of a
                    // turn that is really typed into the CLI, and this text is.
                    let to_send = match crate::queue::carry_line(&queued) {
                        Some(carry) => format!("{carry}{to_send}"),
                        None => to_send,
                    };
                    // **The reply-language reminder goes last, on the same line** (#1383): a newline
                    // would submit the prompt. Not parked with the author, like the carry above — the
                    // mirror strips it, so the plain text is what comes back to be matched.
                    let to_send = match turn_language
                        .as_deref()
                        .and_then(crate::reply_language::suffix_line)
                    {
                        Some(reminder) => format!("{to_send}{reminder}"),
                        None => to_send,
                    };
                    // No `user_message` was logged (R2, above), so a refusal has nothing on this
                    // session's stream to correct and must stay addressed to the sender — and the
                    // carried queue rides along so a refusal can put it back rather than lose it.
                    // Remembered for the tail's own `user_message` on a later rebuild, as the parked
                    // author is remembered for the live one — but only when an inherited queue riding
                    // the same line is this person's words too.
                    let remember = kax_daemon_support::turn_attribution::attribution_of(
                        &json!({ "userId": who.user_id, "name": who.name }),
                    )
                    .filter(|attribution| {
                        queued
                            .iter()
                            .all(|message| queued_attribution(message).as_ref() == Some(attribution))
                    })
                    .map(|attribution| (command.text.clone(), attribution, state.now()));
                    return Next::Deliver(agent, false, to_send, queued, None, remember);
                }
                // **Read before the `user_message`, because the `user_message` is what changes
                // it.** A refusal is only this session's news when *this* send is the turn the
                // lifecycle is reporting; if the machine was already `running` or
                // `requires_action`, another turn owns it, and settling on a refusal aimed at this
                // one would end somebody else's work — with no guarantee of a correction, since a
                // session blocked on a permission emits nothing until a human answers.
                let started_the_turn = state
                    .sessions
                    .get(&session_id)
                    .is_some_and(|s| *s.lifecycle.state() == SessionActivityState::Idle);
                // **`text` stays what the person typed; the carry rides in `fullText`.** That split
                // already exists on `UserMessageData` for the vendor CLIs' own injections, and it is
                // exactly the same claim here: the bubble shows the sentence, the disclosure shows
                // what the model actually received, and `injected` says what the difference was.
                // Putting the wrapper in `text` would attribute KAX's preamble to a person.
                let to_send = match crate::mentions::carry_block(&carried, omitted) {
                    Some(carry) => format!("{carry}{}", command.text),
                    None => command.text.clone(),
                };
                let mut spans: Vec<Value> = Vec::new();
                if to_send != command.text {
                    spans.push(json!({
                        "kind": InjectedSpanKind::HumanSideConversation.as_str(),
                        // Scalar values, matching what the mirror reports for every other span.
                        "chars": to_send.chars().count() - command.text.chars().count(),
                    }));
                }
                // **A branch's carried conversation** (#1027), in front of everything: it is the
                // history this turn continues, so it comes before anything said in it. Taken, not
                // read — it rides exactly one turn, the first one the branch sends itself.
                // Bound to the branch's own first message while it is on its way, so a message
                // somebody else sends in the gap neither takes it nor goes without it by accident.
                let claimable = state
                    .pending_branch_seeds
                    .get(&session_id)
                    .is_some_and(|seed| {
                        seed.for_msg
                            .as_deref()
                            .is_none_or(|id| id == command.client_msg_id)
                    });
                let taken = if claimable {
                    state
                        .pending_branch_seeds
                        .remove(&session_id)
                        .map(|seed| seed.text)
                } else {
                    None
                };
                let seed_taken = taken.clone();
                let to_send = match taken {
                    Some(seed) => {
                        let block = if to_send.trim().is_empty() {
                            format!("{seed}\n{}", crate::branch::NO_FOLLOW_UP)
                        } else {
                            format!("{seed}\n")
                        };
                        spans.insert(
                            0,
                            json!({
                                "kind": InjectedSpanKind::BranchContext.as_str(),
                                "chars": block.chars().count(),
                            }),
                        );
                        format!("{block}{to_send}")
                    }
                    None => to_send,
                };
                // **The reply-language reminder, last** (#1383): after the person's words and after
                // any carry, so it is the newest thing in context when the model starts writing.
                // Declared like every other injection, so the bubble still shows what was typed.
                let to_send = match turn_language
                    .as_deref()
                    .and_then(crate::reply_language::suffix)
                {
                    Some(reminder) => {
                        spans.push(json!({
                            "kind": InjectedSpanKind::ReplyLanguage.as_str(),
                            "chars": reminder.chars().count(),
                        }));
                        format!("{to_send}{reminder}")
                    }
                    None => to_send,
                };
                let mut data = crate::automation::user_message_author(
                    &who.user_id,
                    &who.name,
                    &command.text,
                    command.plugin_origin.as_ref(),
                    Some(&command.client_msg_id),
                    reply_command.as_ref().map(|(id, _)| id.as_str()),
                );
                if let Some(peer) = &peer_origin {
                    data["fromSessionId"] = json!(peer.from_session_id);
                    data["hop"] = json!(peer.hop);
                } else if reset_peer_hop && command.plugin_origin.is_none() {
                    state.peer_hops.remove(&session_id);
                }
                /*
                  **Where the attribution is true.** A plugin acts over the signed-in person's own
                  socket, so at this point the command is indistinguishable from that person typing:
                  the claim can only come from the client that dispatched it, and it is carried into
                  the event rather than kept client-side so it reaches *every* viewer. Our event
                  lives in the session's ring, so it survives a second viewer, a re-attach and a
                  rebind on its own; a conversation rebuilt from the vendor's transcript — a
                  restart's rediscovery, a history page past the ring — gets it back from the row
                  `remember_turn_attribution` writes once this turn is delivered (#1133, see
                  `kax_daemon_support::turn_attribution`). An archive still loses it — see
                  `docs/known-limitations.md`. That is the whole reason this is a protocol field
                  rather than a client-side decoration (see `SessionInput.plugin_origin`).

                  Copied rather than trusted: it is a claim about consent that already happened, not
                  an authorization, and the checks that mattered -- the client's own gesture, this
                  daemon's share role -- have both run before this line.

                  And written by `user_message_author` rather than spelled out here, so this site,
                  the queue flush and the held-mention branch are the same two keys by construction
                  (#1110, #1114).
                */
                if to_send != command.text {
                    data["fullText"] = json!(to_send);
                    data["injected"] = Value::Array(spans);
                }
                // **The queue's own turns are logged before this one and go in front of it.** Each
                // keeps its author and its own text, so the transcript reads as the three sentences
                // three people wrote rather than as one merged blob attributed to whoever typed
                // last — which is the same reason the multi-author case labels them for the model.
                // Emitted before this message's `user_message` so the log order is the send order.
                // `None`: this message, logged next, is the last thing in the turn and carries the
                // reply-language reminder itself.
                let queued_text = state.emit_queued(&session_id, &queued, None);
                // Every message this turn carries must say the same thing about who composed it,
                // or no row can: the vendor records the batch as one turn (#1133).
                let remember = kax_daemon_support::turn_attribution::attribution_of(&data)
                    .filter(|attribution| {
                        queued
                            .iter()
                            .all(|message| queued_attribution(message).as_ref() == Some(attribution))
                    })
                    .map(|attribution| (command.text.clone(), attribution, state.now()));
                state.emit_session_event(&session_id, EventKind::UserMessage, data);
                /*
                  **The held carry stays at the very front, ahead of the queued batch**, so the send
                  order is `held -> queued -> current` — which is the order the *log* is already in
                  (a held message was numbered when it was held, long before any of this) and the
                  order `flush_queue` uses. An earlier version put the queued text ahead of the
                  carry, so the two drain paths disagreed with each other and the ordinary one
                  disagreed with its own transcript. Found by an independent review.

                  The residual, stated rather than hidden: the carry is declared in *this* message's
                  `fullText`/`injected` while sitting physically ahead of the queued block. It is
                  attributed to the message that triggered it, which is the true statement about who
                  caused it; nothing else in the payload can express "material ahead of another
                  message's".
                */
                let to_send = if queued_text.is_empty() {
                    to_send
                } else {
                    match crate::mentions::carry_block(&carried, omitted) {
                        // `to_send` already begins with the carry, so it is split back off rather
                        // than recomputed — one construction, one place it can be got wrong.
                        Some(carry) => {
                            let body = to_send.strip_prefix(&carry).unwrap_or(&to_send);
                            format!("{carry}{queued_text}\n\n{body}")
                        }
                        None => format!("{queued_text}\n\n{to_send}"),
                    }
                };
                // The lease is advisory in `sdk` mode and is *not* claimed here — only re-armed for
                // the person who already holds it, so a turn does not lapse mid-conversation.
                let held = state
                    .turns
                    .get(&session_id)
                    .filter(|t| t.holder.user_id == who.user_id)
                    .map(|t| (t.holder.clone(), t.connection_id.clone()));
                if let Some((holder, connection_id)) = held {
                    state.arm_turn(&session_id, holder, &connection_id);
                    state.emit_turn(&session_id, None);
                }
                // No queue to restore on the `sdk` path: `emit_queued` above put every drained
                // message in the numbered stream, so a refusal leaves them readable rather than
                // lost, exactly as it leaves this message's own `user_message`.
                // **Every refusal this send can meet before delivery has now run**, so this is the
                // point at which it counts as somebody writing in the conversation: an archived one
                // comes back into the list as its message goes to the agent. A failure *after* here
                // (the agent refusing the turn) leaves it unarchived, which is the honest result --
                // the person did try to continue it, and their message is on screen.
                unfiled = state.unfile_on_write(&session_id);
                Next::Deliver(agent, started_the_turn, to_send, Vec::new(), seed_taken, remember)
            });
            if unfiled {
                self.persist_session_meta(&session_id).await;
            }
            match next {
                Next::Done => {}
                Next::Deliver(
                    agent,
                    started_the_turn,
                    to_send,
                    carried_queue,
                    seed_taken,
                    remember,
                ) => {
                    let marked = self.inner.with_state(|state| {
                        if seed_taken.is_none() {
                            return false;
                        }
                        mark_handover_attempt(
                            state,
                            &session_id,
                            Some(
                                agent
                                    .vendor_session_id()
                                    .unwrap_or_else(|| session_id.clone()),
                            ),
                        )
                    });
                    if marked && !self.persist_session_meta(&session_id).await {
                        self.inner.with_state(|state| {
                            mark_handover_attempt(state, &session_id, None);
                            if let Some(text) = seed_taken {
                                state.pending_branch_seeds.insert(session_id.clone(), crate::state::PendingSeed { text, for_msg: None });
                            }
                            state.reply_error(ctx, &session_id, "the message was not sent because recovery state could not be saved", Some(&msg_id));
                            if started_the_turn {
                                state.emit_session_event(&session_id, EventKind::Error,
                                    json!({"message": "the message was not sent because recovery state could not be saved"}));
                            }
                        });
                        return;
                    }
                    // **Issue #187 is the `let _` this replaces.** One `Result` stands between a
                    // keystroke and the agent, and discarding it made every refusal an adapter can
                    // raise into a message that simply evaporates: the session stays `running`, the
                    // process stays alive, replay keeps working, a sibling session is unaffected,
                    // and the person who typed it is told nothing. The PTY adapter's own type-ahead
                    // cap calls itself "refused loudly, which is the whole subject of the defect
                    // this split fixed" -- and it was not loud anywhere, because it was thrown away
                    // here.
                    //
                    // Answered to the sender carrying the `clientMsgId`, exactly as the observer
                    // and turn refusals above are: a refusal that cannot be tied to a message is
                    // one the client cannot hand the typed draft back for. **And, unlike those
                    // two, also logged** — see the `Err` arm: those refuse before anything is
                    // written, while this one refuses after a `user_message` is already in the
                    // numbered stream.
                    self.checkpoint_before(&session_id, started_the_turn, &to_send)
                        .await;
                    let effort_turn = self
                        .apply_effort(&session_id, &agent, turn_effort.clone())
                        .await;
                    let input_delivery = self.inner.with_state(|state| {
                        state.begin_input(&session_id, &agent, &input_receipts)
                    });
                    let delivered = if self
                        .inner
                        .with_state(|state| state.provider_suspended(&session_id))
                    {
                        Err(crate::adapter::AgentError(
                            "session suspended by provider switch".into(),
                            None,
                        ))
                    } else {
                        agent.send(&to_send).await
                    };
                    self.inner.with_state(|state| {
                        state.finish_input(input_delivery.as_ref(), delivered.is_ok())
                    });
                    drop(effort_turn);
                    match delivered {
                        // **The lifecycle's only input that is evidence without output**, and on a
                        // `pty` binding the only evidence a turn was submitted at all — the vendor
                        // transcript is the sole witness there and may never be written. Fed here
                        // rather than beside the `user_message` above because a refused send never
                        // happened; see `kax_protocol::lifecycle::Operation`.
                        //
                        // **This is not ordered against the pump**, and cannot be. The agent's
                        // events arrive on their own task, so a turn that settles before `send()`
                        // resolves is followed by this `Start` and the session reads `running` with
                        // nothing left to settle it. Raised by an independent review, and accepted
                        // rather than fixed: the window is the adapter's submit gap, the two
                        // available orderings are "feed before acceptance" (which reports a refused
                        // send as work, with nothing to correct it) and this one, and this one errs
                        // in the direction `lifecycle.rs` argues for throughout — visibly wrong and
                        // corrected by the next settle, rather than invisibly wrong for ever.
                        Ok(()) => {
                            let cleared = self.inner.with_state(|state| {
                                // After the send, not beside the `user_message`: a refused send
                                // never reached the transcript, and a Codex thread id the key needs
                                // is known only once the agent has accepted a turn.
                                if let Some((typed, attribution, sent_at)) = &remember {
                                    state.remember_turn_attribution(
                                        &session_id,
                                        typed,
                                        &to_send,
                                        attribution,
                                        sent_at,
                                    );
                                }
                                state.note_operation(&session_id, LifecycleOperation::Send);
                                let now = state.now();
                                seed_taken.is_some()
                                    && state.session_meta.set_pending_branch_seed(
                                        &session_id,
                                        None,
                                        &now,
                                    )
                            });
                            let recovery_saved =
                                !cleared || self.persist_session_meta(&session_id).await;
                            self.inner.with_state(|state| {
                                state.reply(
                                    ctx,
                                    kax_protocol::generated::DaemonEvent::SessionInputAccepted(
                                        kax_protocol::generated::SessionInputAccepted {
                                            r#type:
                                                kax_protocol::generated::SessionInputAccepted::TYPE
                                                    .into(),
                                            session_id: session_id.clone(),
                                            client_msg_id: msg_id.clone(),
                                            recovery_saved: Some(recovery_saved),
                                        },
                                    ),
                                )
                            });
                        }
                        // **The claim was numbered, so the correction has to be.** The
                        // `user_message` above went into the session's own stream — broadcast,
                        // replayed, archived — and the refusal used to be answered only to the
                        // sender, out of band. Everyone else saw a user turn and a session stuck
                        // on `running` for ever, and so did anyone replaying the ring or reading
                        // the archive, where an out-of-band reply does not exist at all. This is
                        // the rule `unrecord_decision` already follows: say so where the claim was
                        // made.
                        //
                        // **Not an optimistic echo, so §7.2 R2 is untouched.** R2 forbids
                        // rendering a turn *before* the fact, and in `pty` mode at that — a path
                        // that returned above. This is emitted after the failure is known and
                        // states only that failure, in the adapter's own words. The lifecycle
                        // already reads an `error` as a settle, so the session goes `idle` with
                        // `_error` and no new operation, event kind or reason is invented.
                        //
                        // The one thing not closed: the `user_message` stays in the log. Nothing
                        // retracts a numbered event, and inventing a retraction to hide a message
                        // the user really did type would be a worse record than one that says the
                        // agent never took it.
                        //
                        // **Two statements, and the sender gets both.** The addressed reply
                        // carries `clientMsgId` and is what hands the draft back (#187); the
                        // logged one is what every other viewer and the archive need. `requestId`
                        // cannot ride the numbered event — it is correlation metadata that
                        // `SessionEvent` documents as never reaching a replay or the archive — so
                        // one event cannot do both jobs.
                        //
                        // **`started_the_turn` is the whole correctness of this**, and it is two
                        // conditions rather than one. Both were found by independent review.
                        //
                        // *A `user_message` was logged.* In `pty` mode R2 forbids that echo, so
                        // there is no claim to correct — and logging one would be worse than
                        // redundant: the refusal a `pty` adapter raises is its type-ahead cap,
                        // which is recoverable and arrives *while the agent is working*, so the
                        // settle would report `idle` under a CLI still producing output.
                        // `pty.rs::a_refused_send_puts_nothing_in_the_log_of_a_terminal_session`
                        // is the fence.
                        //
                        // *And it is what started the lifecycle.* The `sdk` lease is advisory, so
                        // two people can send at once and this refusal may be aimed at the second
                        // while the first's turn is live. `Lifecycle` is one machine per *session*
                        // with no per-turn identity, so an `error` settles whatever it finds — and
                        // "the next event will correct it" is false in the case that matters: a
                        // session in `requires_action` emits nothing until a human answers, and a
                        // settle empties the pending set, so the block would vanish with it and
                        // nobody would see that a person is being waited on.
                        // `activity.rs::a_refused_send_does_not_settle_a_turn_it_did_not_start`
                        // is the fence.
                        Err(err) => {
                            let reset_attempt = self.inner.with_state(|state| {
                                let reset_attempt = seed_taken.is_some()
                                    && mark_handover_attempt(state, &session_id, None);
                                // A refused send never delivered a branch's carried conversation
                                // (#1027): it waits for the next message instead, from anyone the
                                // session admits, rather than being lost with this one.
                                if let Some(text) = seed_taken {
                                    state.pending_branch_seeds.insert(
                                        session_id.clone(),
                                        crate::state::PendingSeed {
                                            text,
                                            for_msg: None,
                                        },
                                    );
                                }
                                // **Put back what this delivery drained and never logged.** Only
                                // the `pty` path fills this; see `Next::Deliver`. Without it a
                                // refused terminal write silently deletes messages that belong to
                                // other people and have no record anywhere.
                                if !carried_queue.is_empty() {
                                    if let Some(session) = state.sessions.get_mut(&session_id) {
                                        session.restore_queued(carried_queue);
                                    }
                                    state.emit_queue_state(&session_id);
                                }
                                // **And un-park the author the `pty` path parked for it**, or the
                                // next identical turn would be stamped with this refused send's
                                // name and `clientMsgId`. A no-op on `sdk`, which parks nothing.
                                if let Some(session) = state.sessions.get_mut(&session_id) {
                                    session.forget_expected(&msg_id);
                                }
                                if started_the_turn {
                                    state.emit_session_event(
                                        &session_id,
                                        EventKind::Error,
                                        json!({
                                            "message": format!(
                                                "the message was not delivered to the agent, so \
                                                 no turn started: {err}"
                                            )
                                        }),
                                    );
                                }
                                state.reply_error(
                                    ctx,
                                    &session_id,
                                    &format!("the agent did not accept your message: {err}"),
                                    Some(&msg_id),
                                );
                                reset_attempt
                            });
                            if reset_attempt {
                                self.persist_session_meta(&session_id).await;
                            }
                        }
                    }
                }
                Next::Steer(agent, queued_id) => {
                    drop(admission);
                    self.steer_queued(&session_id, agent, &queued_id, ctx).await;
                }
                Next::Awaken => {
                    drop(admission);
                    // The model chosen while the conversation was resting, if one was. This is the
                    // moment it becomes honourable — there was no agent to tell until now, which is
                    // why `session.setModel` parked it instead of starting one. See
                    // `State::pending_rebind`.
                    let parked = self
                        .inner
                        .with_state(|state| state.pending_rebind.remove(&session_id));
                    self.awaken(&session_id, ctx, parked).await;
                    // Run the action the awakening was performed *for*, but only if it took. This
                    // guard is load-bearing, not defensive: the action that triggers an awakening is
                    // the same one that gets retried after it.
                    let alive = self
                        .inner
                        .with_state(|state| state.state_of(&session_id) == SessionState::Alive);
                    if alive {
                        self.input_with_review(command, ctx, true, reviewed, reply_command)
                            .await;
                    } else {
                        self.inner.with_state(|state| {
                            state.emit_error(
                                &session_id,
                                "the session could not be resumed, so your message was not delivered",
                                None,
                            );
                        });
                    }
                }
            }
        })
    }

    /// `session.interrupt` — stop the turn in flight, leaving the session usable.
    ///
    /// **The gap this closes.** Every adapter has implemented `interrupt()` since the contract was
    /// written, but the only caller was `rebind_t0` — which interrupts as a *precondition* for
    /// moving the binding, not because anyone asked. So a turn that had gone wrong could be waited
    /// out or the whole session stopped, and there was nothing in between; `rebind.rs`'s comment
    /// saying "there is no `session.interrupt` command" was the note this removes.
    ///
    /// # Refusals, and why every one of them is addressed rather than logged
    ///
    /// [`Self::input`] splits these — some `emit_error` into the session's stream, one
    /// `reply_error`s to the sender — because by the time it refuses it may already have put a
    /// `user_message` in the numbered log, and a claim made in the stream has to be corrected
    /// there. **Nothing here ever claims anything.** An interrupt writes nothing until it succeeds,
    /// so every refusal is news for the person who pressed the button and for nobody else, and
    /// broadcasting one would put an error in the transcript of a session that is working fine.
    ///
    /// The order matches [`Self::input`]'s, deliberately: unknown, then state, then role. It is
    /// **not** an anti-enumeration order and does not claim to be — a caller can still tell an
    /// unknown id from a known one by which refusal comes back. That is already true of every
    /// write command on this socket, and it is not a leak here: a client that has reached the
    /// daemon at all is served every session summary the machine holds, so existence is not the
    /// secret. What the shared order buys is that the *same* wrong state produces the *same*
    /// sentence whichever command asked, and diverging would make one op's refusals a puzzle.
    ///
    /// # Two things this does *not* do
    ///
    /// **No awakening.** `input` resurrects a `dead` conversation because the message is worth
    /// delivering once it is back; resurrecting a process in order to stop a turn it is not running
    /// is nonsense, so a dead session refuses.
    ///
    /// **No turn lease claim**, even on a `pty` binding where every keystroke takes one (§7.2 R3).
    /// The lease arbitrates a byte channel that has no message boundaries to attribute; stopping
    /// the turn writes no bytes. Someone who can write to the session can stop it — that is the
    /// same permission, and requiring the keyboard first would mean seizing it from the person
    /// whose runaway turn you are trying to stop.
    ///
    /// # Idle is not a refusal
    ///
    /// A session with no turn in flight interrupts successfully and moves nothing: the adapter's
    /// `interrupt` is a no-op where there is nothing to stop, and [`Lifecycle`] answers `None` for
    /// an operation that changes no state, so no `state_update` is published. Refusing instead
    /// would race — a turn that settled a millisecond before the click would turn a legitimate
    /// Stop into an error — and the client already hides the control when it knows the session is
    /// idle.
    ///
    /// [`Lifecycle`]: kax_protocol::lifecycle::Lifecycle
    pub(crate) async fn interrupt(&self, command: SessionInterrupt, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let agent = self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                state.reply_error(
                    ctx,
                    &session_id,
                    &format!("unknown session {session_id}"),
                    None,
                );
                return None;
            }
            match state.state_of(&session_id) {
                SessionState::Occupied => {
                    let message = state.occupied_refusal(&session_id);
                    state.reply_error(ctx, &session_id, &message, None);
                    return None;
                }
                SessionState::Dead => {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "the session is not running, so there is no turn to stop",
                        None,
                    );
                    return None;
                }
                SessionState::Alive => {}
            }
            let session = state.sessions.get(&session_id)?;
            let agent = Arc::clone(&session.agent);
            let who = identity_of(ctx, Some(&command.user_id));
            if state.effective_role(&session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &session_id, "observer role is read-only", None);
                return None;
            }
            Some(agent)
        });
        let Some(agent) = agent else { return };
        self.interrupt_agent_with(&session_id, agent, ctx, StopScope::Everything)
            .await;
    }

    /// `session.subagent.stop` — stop one subagent, leaving the session and its other agents
    /// running (#1034).
    ///
    /// **The same right as [`Self::interrupt`], through the same gate**: unknown, then state, then
    /// role, and an observer is refused. Stopping one agent is a strictly smaller act than stopping
    /// the session, so anyone who may do the larger may do this, and nobody who may not.
    ///
    /// Nothing is written until the vendor answers. Success is the agent's next `subagent` event
    /// saying `cancelled`, which reaches everyone watching; a refusal — the vendor has no such
    /// agent, or cannot stop one on its own — goes to the sender only, as `interrupt`'s do.
    pub(crate) async fn subagent_stop(&self, command: SessionSubagentStop, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let Some(agent) = self.stoppable_agent(
            &session_id,
            &command.user_id,
            ctx,
            "the session is not running, so it has no subagents to stop",
        ) else {
            return;
        };
        if let Err(err) = agent.stop_subagent(&command.subagent_id).await {
            self.reply_about_agent(
                &session_id,
                &agent,
                ctx,
                &format!("could not stop subagent {}: {err}", command.subagent_id),
            );
        }
    }

    /// `session.subagent.background` — move a foreground subagent to the background, so the turn
    /// that spawned it carries on (#1034). Gated as [`Self::subagent_stop`] is, for the same reason.
    pub(crate) async fn subagent_background(
        &self,
        command: SessionSubagentBackground,
        ctx: &ReplyContext,
    ) {
        let session_id = command.session_id.clone();
        let Some(agent) = self.stoppable_agent(
            &session_id,
            &command.user_id,
            ctx,
            "the session is not running, so it has no subagents to stop",
        ) else {
            return;
        };
        if let Err(err) = agent.background_subagent(&command.tool_call_id).await {
            self.reply_about_agent(
                &session_id,
                &agent,
                ctx,
                &format!("could not move that subagent to the background: {err}"),
            );
        }
    }

    /// `session.subagent.input` — send a direct user message to one subagent, addressed through
    /// its parent session (#999). Gated as [`Self::subagent_stop`] is: unknown, then state, then
    /// role, and an observer is refused. A refusal — empty text, unknown child, or a provider
    /// that cannot accept direct child input — reaches the sender only.
    pub(crate) async fn subagent_input(&self, command: SessionSubagentInput, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let Some(agent) = self.stoppable_agent(
            &session_id,
            &command.user_id,
            ctx,
            "the session is not running, so it has no subagents to message",
        ) else {
            return;
        };
        if command.subagent_id.trim().is_empty() {
            self.reply_about_agent(&session_id, &agent, ctx, "subagent id cannot be empty");
            return;
        }
        if command.text.trim().is_empty() {
            self.reply_about_agent(&session_id, &agent, ctx, "subagent message cannot be empty");
            return;
        }
        if let Err(err) = agent
            .send_subagent_input(&command.subagent_id, &command.text)
            .await
        {
            self.reply_about_agent(
                &session_id,
                &agent,
                ctx,
                &format!("could not message subagent {}: {err}", command.subagent_id),
            );
        }
    }

    /// The live agent a stop-class command may act on, or `None` after replying to the sender with
    /// why not. [`Self::interrupt`]'s gate, in its order: unknown, then state, then role.
    fn stoppable_agent(
        &self,
        session_id: &str,
        user_id: &str,
        ctx: &ReplyContext,
        dead_reason: &str,
    ) -> Option<Arc<dyn crate::adapter::AgentSession>> {
        self.inner.with_state(|state| {
            if !state.summaries.contains_key(session_id) {
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("unknown session {session_id}"),
                    None,
                );
                return None;
            }
            match state.state_of(session_id) {
                SessionState::Occupied => {
                    let message = state.occupied_refusal(session_id);
                    state.reply_error(ctx, session_id, &message, None);
                    return None;
                }
                SessionState::Dead => {
                    state.reply_error(ctx, session_id, dead_reason, None);
                    return None;
                }
                SessionState::Alive => {}
            }
            let agent = Arc::clone(&state.sessions.get(session_id)?.agent);
            let who = identity_of(ctx, Some(user_id));
            if state.effective_role(session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, session_id, "observer role is read-only", None);
                return None;
            }
            Some(agent)
        })
    }

    /// A vendor's refusal, to the sender — unless the binding was replaced while it was asked, in
    /// which case the refusal is about an agent that no longer runs this conversation.
    fn reply_about_agent(
        &self,
        session_id: &str,
        agent: &Arc<dyn crate::adapter::AgentSession>,
        ctx: &ReplyContext,
        message: &str,
    ) {
        self.inner.with_state(|state| {
            if state
                .sessions
                .get(session_id)
                .is_some_and(|s| Arc::ptr_eq(&s.agent, agent))
            {
                state.reply_error(ctx, session_id, message, None);
            }
        });
    }

    /// `session.mcp.refresh` — ask the vendor for the session's MCP roster again.
    ///
    /// The answer does not come back on this reply. It arrives where every roster arrives, as an
    /// `mcp_status` on the session's stream, so a refresh somebody asked for and one a server
    /// coming up produced are indistinguishable to every reader — which is what lets the panel
    /// stay a fold over the transcript rather than growing a second source of truth.
    ///
    /// # Refusals go to the sender, not to the stream
    ///
    /// [`Self::interrupt`]'s rule, for [`Self::interrupt`]'s reason: this writes nothing until it
    /// succeeds, so a refusal is news for the person who pressed the button and for nobody else.
    /// Putting "cannot re-query" in the transcript would mark a session that is working fine.
    ///
    /// The order matches the other write commands' — unknown, then state, then role — so the same
    /// wrong state produces the same sentence whichever command asked.
    ///
    /// # Why an observer is refused, when this changes nothing
    ///
    /// A re-query mutates no vendor state, so the line is not obvious, and it is drawn here on
    /// purpose: this makes KAX talk to somebody else's agent on your behalf, and the reply is
    /// broadcast to everyone watching. "Read-only" that can put a request on another person's
    /// process and republish their roster is not read-only. An observer keeps the roster they were
    /// already being sent, which is the same one anyone else's refresh will hand them.
    ///
    /// # A vendor that cannot be asked twice refuses here
    ///
    /// Claude reports its roster once, on the `init` frame, and has no control request that would
    /// ask for another — so [`crate::adapter::AgentSession::refresh_mcp`] refuses by default and
    /// this reports that refusal verbatim. Re-emitting the roster already held would be the
    /// alternative, and it would be a lie in the shape of a success: a fresh answer to a question
    /// the vendor was never asked. The client knows this before the click (`vendorCanRequeryMcp`)
    /// and offers a restart instead, which is what actually reconnects a server.
    pub(crate) async fn refresh_mcp(&self, command: SessionMcpRefresh, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let agent = self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                state.reply_error(ctx, &session_id, &format!("unknown session {session_id}"), None);
                return None;
            }
            match state.state_of(&session_id) {
                SessionState::Occupied => {
                    let message = state.occupied_refusal(&session_id);
                    state.reply_error(ctx, &session_id, &message, None);
                    return None;
                }
                SessionState::Dead => {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "the session is not running, so there is nothing to ask about its MCP servers",
                        None,
                    );
                    return None;
                }
                SessionState::Alive => {}
            }
            let session = state.sessions.get(&session_id)?;
            let agent = Arc::clone(&session.agent);
            let who = identity_of(ctx, Some(&command.user_id));
            if state.effective_role(&session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &session_id, "observer role is read-only", None);
                return None;
            }
            Some(agent)
        });
        let Some(agent) = agent else { return };
        if let Err(err) = agent.refresh_mcp().await {
            self.inner.with_state(|state| {
                // A rebind can replace the agent while the vendor is being asked, and the failure
                // of an agent that no longer executes this conversation is not news about the one
                // that does — it would read as "your live session cannot be refreshed" about a
                // session that can. The identity comparison is [`Self::interrupt_agent`]'s, for a
                // weaker reason: that one must not *apply* an operation to a replacement, this one
                // must not *report* one about it.
                if !state
                    .sessions
                    .get(&session_id)
                    .is_some_and(|s| Arc::ptr_eq(&s.agent, &agent))
                {
                    return;
                }
                state.reply_error(
                    ctx,
                    &session_id,
                    &format!("could not refresh the MCP servers: {err}"),
                    None,
                );
            });
        }
    }

    /// Keep the terminal notification and the command's settlement in one protected interval.
    /// A natural completion racing Stop must not dispatch a new turn in between (#646).
    pub(crate) async fn interrupt_agent(
        &self,
        session_id: &str,
        agent: Arc<dyn crate::adapter::AgentSession>,
        ctx: &ReplyContext,
    ) -> bool {
        self.interrupt_agent_with(session_id, agent, ctx, StopScope::Turn)
            .await
    }

    /// [`Self::interrupt_agent`], saying how much it stops. See [`StopScope`].
    async fn interrupt_agent_with(
        &self,
        session_id: &str,
        agent: Arc<dyn crate::adapter::AgentSession>,
        ctx: &ReplyContext,
        scope: StopScope,
    ) -> bool {
        let activity = self.inner.with_state(|state| {
            let session = state.sessions.get_mut(session_id)?;
            if !Arc::ptr_eq(&session.agent, &agent) {
                return None;
            }
            if session.interrupting {
                state.reply_error(
                    ctx,
                    session_id,
                    "an interruption is already in progress",
                    None,
                );
                return None;
            }
            session.interrupting = true;
            // A new interrupt starts afresh: until it is confirmed, its turn's `result` is still what
            // settles that turn. See `InterruptedTurn`.
            session.interrupted_turn = crate::session::InterruptedTurn::None;
            Some(session.activity.subscribe())
        });
        let Some(mut activity) = activity else {
            return false;
        };
        /*
          **Unread steers come back before the Stop (#1443).** The CLI keeps a message it has not read
          across an interrupt and runs it as the next turn, which would start work right after the
          person said stop. Withdrawn ones wait in the queue again, held like any queue after Stop;
          one the agent already read has steered and is delivered by its own echo.
        */
        self.take_back_steers(session_id, &agent).await;
        // **Subagents first, then the turn**, and the order is measured rather than chosen: a
        // `stop_task` wakes the parent for a turn about the agent it stopped (claude 2.1.280), and
        // the interrupt that follows is what cancels that turn. The other way round leaves the
        // session running a fresh turn after its Stop. A failure here does not skip the
        // interrupt — the turn is still the thing the person can see running.
        let swept = match scope {
            StopScope::Everything => agent.stop_all_subagents().await.err(),
            StopScope::Turn => None,
        };
        let mut result = agent.interrupt().await;
        // **And once more after it.** The turn a `stop_task` woke can spawn an agent between the
        // sweep and the interrupt, and the interrupt spares background agents — so anything the
        // second sweep finds was born in that window, and the turn it wakes is interrupted too.
        let swept = match scope {
            StopScope::Everything => match agent.stop_all_subagents().await {
                Ok(0) => swept,
                Ok(_) => {
                    let _ = agent.interrupt().await;
                    swept
                }
                Err(err) => swept.or(Some(err)),
            },
            StopScope::Turn => None,
        };
        if matches!(
            result,
            Ok(kax_protocol::lifecycle::InterruptOutcome::AlreadyIdle)
        ) {
            // The vendor may have queued its natural completion just before Stop arrived.
            // Keep sends blocked until the daemon has processed that completion, not merely
            // until the adapter has received it.
            let settled = tokio::time::timeout(
                std::time::Duration::from_secs(10),
                activity.wait_for(|state| *state == SessionActivityState::Idle),
            )
            .await;
            if !matches!(settled, Ok(Ok(_))) {
                result = Err(AgentError::new(
                    "the vendor is idle but its completion has not reached the session",
                ));
            }
        }

        self.inner.with_state(|state| {
            let Some(session) = state.sessions.get_mut(session_id) else {
                return false;
            };
            // A replaced binding must never inherit this operation's cancellation.
            if !Arc::ptr_eq(&session.agent, &agent) {
                return false;
            }
            session.interrupting = false;
            if let Err(err) = result {
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("could not interrupt the turn: {err}"),
                    None,
                );
                return false;
            }
            state.note_operation(session_id, LifecycleOperation::Interrupt);
            if let Some(session) = state.sessions.get_mut(session_id) {
                session.interrupted_turn = crate::session::InterruptedTurn::Stopped;
            }
            // The turn did stop, so this is not a failed interrupt — but a subagent that may still
            // be running is news for the person who pressed Stop, and only for them.
            if let Some(err) = &swept {
                state.reply_error(
                    ctx,
                    session_id,
                    &format!("the turn stopped, but not every subagent could be stopped: {err}"),
                    None,
                );
            }
            state.withdraw_pending(
                session_id,
                &PermissionWithdrawalCause::Cancelled,
                "the turn holding this call was interrupted",
            );
            true
        })
    }

    /// `session.queue.remove` — drop one of the caller's own queued messages.
    ///
    /// **Silent on every miss**, and that is the contract rather than laziness. A `remove` races the
    /// flush that would have delivered the message, and the loser of that race asked for something
    /// that has already happened; answering it with an error would put a failure on screen for a
    /// user whose message was in fact sent. An id belonging to somebody else misses for the same
    /// reason it is not authorised: see `Session::remove_queued`.
    pub(crate) async fn queue_remove(&self, command: SessionQueueRemove, ctx: &ReplyContext) {
        let _admission = self
            .rewind_delivery_gate(&command.session_id)
            .read_owned()
            .await;
        if self
            .inner
            .with_state(|state| state.stopping.contains(&command.session_id))
        {
            return;
        }
        // A steer the agent holds is withdrawn from it first; one it already read cannot be removed —
        // it has been said — and its own delivery takes it out of the queue (#1443).
        //
        // **Decided and done under one lock.** A Steer from another window can hand the message to
        // the agent between a first look and the removal, so the removal re-reads `steering` and,
        // if the message has become a steer, withdraws it and tries again rather than deleting an
        // entry the agent still holds (independent review).
        for _ in 0..3 {
            let next = self.inner.with_state(|state| {
                let who = identity_of(ctx, Some(&command.user_id));
                if state.effective_role(&command.session_id, &who.user_id) == Role::Observer {
                    state.reply_error(ctx, &command.session_id, "observer role is read-only", None);
                    return None;
                }
                let session = state.sessions.get_mut(&command.session_id)?;
                let message = session.queued_message(&command.queued_id, Some(&who.user_id))?;
                if message.steering {
                    return Some((Arc::clone(&session.agent), message.input_delivery.clone()));
                }
                if session.remove_queued(&command.queued_id, &who.user_id) {
                    state.emit_queue_state(&command.session_id);
                }
                None
            });
            let Some((agent, expected)) = next else {
                return;
            };
            if !agent.unsteer(&command.queued_id).await.unwrap_or(false) {
                // Read already: it has been said, and its delivery takes it out of the queue.
                return;
            }
            self.inner.with_state(|state| {
                if !state.withdraw_input(&command.session_id, &command.queued_id, expected.as_ref())
                {
                    return;
                }
                if let Some(s) = state.sessions.get_mut(&command.session_id) {
                    s.set_steering(&command.queued_id, false);
                }
            });
        }
    }

    /// `session.queue.clear` — drop everything the caller has queued on this session.
    ///
    /// A steer the agent holds is withdrawn first (#1443); one it has already read stays, because
    /// it has been said and its delivery logs it. Clearing it would leave the agent acting on an
    /// instruction the log never shows (independent review).
    pub(crate) async fn queue_clear(&self, command: SessionQueueClear, ctx: &ReplyContext) {
        let _admission = self
            .rewind_delivery_gate(&command.session_id)
            .read_owned()
            .await;
        if self
            .inner
            .with_state(|state| state.stopping.contains(&command.session_id))
        {
            return;
        }
        let steering = self.inner.with_state(|state| {
            let who = identity_of(ctx, Some(&command.user_id));
            if state.effective_role(&command.session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &command.session_id, "observer role is read-only", None);
                return None;
            }
            let session = state.sessions.get(&command.session_id)?;
            let ids: Vec<_> = session
                .queued()
                .iter()
                .filter(|m| m.steering && m.user_id == who.user_id)
                .map(|m| (m.id.clone(), m.input_delivery.clone()))
                .collect();
            Some((Arc::clone(&session.agent), ids, who.user_id))
        });
        let Some((agent, ids, user_id)) = steering else {
            return;
        };
        for (id, expected) in &ids {
            if agent.unsteer(id).await.unwrap_or(false) {
                self.inner.with_state(|state| {
                    if !state.withdraw_input(&command.session_id, id, expected.as_ref()) {
                        return;
                    }
                    if let Some(s) = state.sessions.get_mut(&command.session_id) {
                        s.set_steering(id, false);
                    }
                });
            }
        }
        self.inner.with_state(|state| {
            let cleared = state
                .sessions
                .get_mut(&command.session_id)
                .is_some_and(|s| s.clear_waiting(&user_id));
            if cleared {
                state.emit_queue_state(&command.session_id);
            }
        });
    }

    /// `session.queue.steer` — hand one of your own waiting messages to the running turn (#1443).
    pub(crate) async fn queue_steer(&self, command: SessionQueueSteer, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let agent = self.inner.with_state(|state| {
            let who = identity_of(ctx, Some(&command.user_id));
            if state.effective_role(&session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &session_id, "observer role is read-only", None);
                return None;
            }
            let session = state.sessions.get(&session_id)?;
            // Silent: the flush may have delivered it already.
            session.queued_message(&command.queued_id, Some(&who.user_id))?;
            if !session.agent.can_steer() {
                state.reply_error(
                    ctx,
                    &session_id,
                    "this agent cannot take a message mid-turn, so it waits for the turn to end",
                    None,
                );
                return None;
            }
            Some(Arc::clone(&session.agent))
        });
        if let Some(agent) = agent {
            self.steer_queued(&session_id, agent, &command.queued_id, ctx)
                .await;
        }
    }

    /// `session.queue.defer` — take a steer the agent has not read back, to wait for the turn's end.
    pub(crate) async fn queue_defer(&self, command: SessionQueueDefer, ctx: &ReplyContext) {
        let _admission = self
            .rewind_delivery_gate(&command.session_id)
            .read_owned()
            .await;
        if self
            .inner
            .with_state(|state| state.stopping.contains(&command.session_id))
        {
            return;
        }
        let session_id = command.session_id.clone();
        let agent = self.inner.with_state(|state| {
            let who = identity_of(ctx, Some(&command.user_id));
            if state.effective_role(&session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &session_id, "observer role is read-only", None);
                return None;
            }
            let session = state.sessions.get(&session_id)?;
            let message = session.queued_message(&command.queued_id, Some(&who.user_id))?;
            // Not steering: it is already waiting for the turn boundary.
            message
                .steering
                .then(|| (Arc::clone(&session.agent), message.input_delivery.clone()))
        });
        let Some((agent, expected)) = agent else {
            return;
        };
        if agent.unsteer(&command.queued_id).await.unwrap_or(false) {
            self.unmark_steer(&session_id, &command.queued_id, expected.as_ref(), true)
                .await;
        } else {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    &session_id,
                    "the agent had already read this message, so it steered the turn and cannot \
                     be sent again after it",
                    None,
                );
            });
        }
    }

    /// Hand one queued message to the running turn as a steer. The shared tail of a mid-turn send
    /// and of `session.queue.steer`.
    ///
    /// Marked `steering` **before** the adapter is asked, so a flush racing it leaves it alone, and
    /// unmarked when there turned out to be no turn: it then waits for the boundary like any queued
    /// message — the fallback that keeps a lost race from losing the message.
    pub(crate) async fn steer_queued(
        &self,
        session_id: &str,
        agent: Arc<dyn crate::adapter::AgentSession>,
        queued_id: &str,
        ctx: &ReplyContext,
    ) {
        let _admission = self.rewind_delivery_gate(session_id).read_owned().await;
        let delivery = self.inner.with_state(|state| {
            state
                .sessions
                .get(session_id)
                .map(|s| Arc::clone(&s.effort))
        });
        let delivery = match delivery {
            Some(lock) => Some(lock.lock_owned().await),
            None => None,
        };
        let text = self.inner.with_state(|state| {
            if state.provider_suspended(session_id) || state.stopping.contains(session_id) {
                return None;
            }
            let session = state.sessions.get_mut(session_id)?;
            if !Arc::ptr_eq(&session.agent, &agent)
                || session.interrupting
                || *session.lifecycle.state() == SessionActivityState::Idle
            {
                return None;
            }
            let message = session.queued_message(queued_id, None)?;
            if message.steering {
                return None;
            }
            let text = message.text.clone();
            let receipt = message
                .reviewed
                .as_ref()
                .filter(|seal| seal.valid_for(session_id, session.epoch))
                .map(|seal| seal.receipt);
            session.set_steering(queued_id, true);
            let attempt = state.begin_input(session_id, &agent, &[receipt]);
            if let Some(message) = state
                .sessions
                .get_mut(session_id)
                .and_then(|s| s.queued_message_mut(queued_id))
            {
                message.input_delivery = attempt.clone();
            }
            state.emit_queue_state(session_id);
            Some((text, attempt))
        });
        let Some((text, attempt)) = text else {
            return;
        };
        let outcome = agent.steer(queued_id, &text).await;
        drop(delivery);
        let flush = match outcome {
            Ok(kax_protocol::lifecycle::SteerOutcome::Pending) => false,
            Ok(kax_protocol::lifecycle::SteerOutcome::Delivered) => {
                self.inner.with_state(|state| {
                    if state.input_attempt_current(session_id, queued_id, attempt.as_ref()) {
                        state.deliver_steer(session_id, queued_id, false);
                    }
                });
                false
            }
            Ok(kax_protocol::lifecycle::SteerOutcome::NoTurn) => {
                self.unmark_steer(session_id, queued_id, attempt.as_ref(), true)
                    .await
            }
            Err(err) => {
                self.inner.with_state(|state| {
                    if state.input_attempt_current(session_id, queued_id, attempt.as_ref()) {
                        state.finish_input(attempt.as_ref(), false);
                    }
                });
                let reviewed = self.inner.with_state(|state| {
                    state
                        .sessions
                        .get(session_id)
                        .and_then(|s| s.queued_message(queued_id, None))
                        .is_some_and(|m| m.reviewed.is_some())
                });
                if !reviewed {
                    self.unmark_steer(session_id, queued_id, attempt.as_ref(), false)
                        .await;
                }
                self.inner.with_state(|state| {
                    state.reply_error(
                        ctx,
                        session_id,
                        &if reviewed {
                            format!("the message delivery is uncertain, so this reviewed message will not be resent automatically: {err}")
                        } else {
                            format!("the message could not steer the running turn, so it waits for the turn to end: {err}")
                        },
                        None,
                    );
                });
                false
            }
        };
        // A waiting rewind writer makes recursive delivery reads block. Complete the steer's
        // queue mutation under its admission, then let a possible flush acquire its own guard.
        drop(_admission);
        if flush {
            self.flush_queue(session_id).await;
        }
    }

    /// Put a steer the agent does not hold back to waiting, and release it if the turn it was meant
    /// for has already ended cleanly — that turn's settle found nothing waiting, so nothing else will.
    async fn unmark_steer(
        &self,
        session_id: &str,
        queued_id: &str,
        expected: Option<&crate::input_provenance::InputDelivery>,
        proven_withdrawn: bool,
    ) -> bool {
        let flush = self.inner.with_state(|state| {
            if !state.input_attempt_current(session_id, queued_id, expected) {
                return None;
            }
            if proven_withdrawn {
                state.withdraw_input(session_id, queued_id, expected);
            }
            let session = state.sessions.get_mut(session_id)?;
            if !session.set_steering(queued_id, false) {
                return None;
            }
            let flush = *session.lifecycle.state() == SessionActivityState::Idle
                && session.lifecycle.idle_reason()
                    == Some(&kax_protocol::generated::StopReason::EndTurn);
            state.emit_queue_state(session_id);
            Some(flush)
        });
        flush == Some(true)
    }

    /// Withdraw every steer `agent` holds unread, putting each back to waiting. See the interrupt.
    async fn take_back_steers(
        &self,
        session_id: &str,
        agent: &Arc<dyn crate::adapter::AgentSession>,
    ) {
        let ids = self.inner.with_state(|state| {
            state
                .sessions
                .get(session_id)
                .map(|session| {
                    session
                        .queued()
                        .iter()
                        .filter(|m| m.steering)
                        .map(|m| (m.id.clone(), m.input_delivery.clone()))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        });
        let mut changed = false;
        for (id, expected) in ids {
            match agent.unsteer(&id).await {
                Ok(true) => {
                    changed |= self.inner.with_state(|state| {
                        if !state.withdraw_input(session_id, &id, expected.as_ref()) { return false; }
                        state
                            .sessions
                            .get_mut(session_id)
                            .is_some_and(|s| s.set_steering(&id, false))
                    });
                }
                // Read already: it steered, and its delivery logs it.
                Ok(false) => {}
                // Unknown: the agent may still hold it and run it after this Stop. Said in the
                // stream, where everyone sees it, rather than assumed read (independent review).
                Err(err) => self.inner.with_state(|state| {
                    state.emit_session_event(
                        session_id,
                        EventKind::Error,
                        json!({ "message": format!(
                            "a message sent to steer the turn could not be taken back before                              stopping, so the agent may still act on it: {err}"
                        ) }),
                    );
                }),
            }
        }
        if changed {
            self.inner
                .with_state(|state| state.emit_queue_state(session_id));
        }
    }

    /// `session.queue.flush` — stop the turn in progress, then send everything queued.
    ///
    /// The gesture both vendor CLIs already have: Claude binds it to Enter on an empty composer
    /// (`input_send_queued_now`, which interrupts first), Codex to Esc ("press esc to interrupt and
    /// send immediately"). It is a command of its own rather than a flag on `session.interrupt`
    /// because an interrupt with nothing queued must keep meaning what it means today, and because
    /// in a shared session one person's Stop must not fire another person's queued message.
    ///
    /// **Interrupt then flush, and the order is the whole of it.** Sending into a running turn is
    /// exactly what the queue exists to avoid — `turn/start` would be refused by Codex's
    /// app-server, and an SDK frame would land in the CLI's own queue where KAX cannot see it.
    /// The interrupt settles the lifecycle to `idle` with `cancelled`, which this design does not
    /// auto-flush on; this call is the person saying they meant it.
    ///
    /// Idle is not a refusal, for the same reason [`Self::interrupt`] says so: the adapter's
    /// `interrupt` is a no-op with nothing to stop, and this is also how a queue held by an `error`
    /// or `cancelled` settle is released.
    ///
    /// # It flushes the whole queue, and is not restricted to the caller's own messages
    ///
    /// Unlike [`Self::queue_remove`] and [`Self::queue_clear`], which are own-only. The line is
    /// between **accelerating** and **cancelling**: this sends the same batch the next turn boundary
    /// would have sent anyway, a few seconds early, and the transcript records it identically —
    /// whereas removing somebody's queued message destroys something they are waiting to say and is
    /// invisible to them. So any writer may flush, and only an author may withdraw. An independent
    /// review read the docstring above as forbidding this; the rule is that one person's *Stop*
    /// must not fire another person's queue, which is why `session.interrupt` stays separate.
    pub(crate) async fn queue_flush(&self, command: SessionQueueFlush, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        let agent = self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                state.reply_error(
                    ctx,
                    &session_id,
                    &format!("unknown session {session_id}"),
                    None,
                );
                return None;
            }
            // The same order `input` and `interrupt` use: unknown, then state, then role.
            match state.state_of(&session_id) {
                SessionState::Occupied => {
                    let message = state.occupied_refusal(&session_id);
                    state.reply_error(ctx, &session_id, &message, None);
                    return None;
                }
                // No awakening, unlike `input`. Waking a process in order to hand it a queue is a
                // thing to ask for explicitly, and sending an ordinary message is how you ask —
                // that path awakens and drains the queue in front of itself.
                SessionState::Dead => {
                    state.reply_error(
                        ctx,
                        &session_id,
                        "the session is not running, so the queued messages were not sent",
                        None,
                    );
                    return None;
                }
                SessionState::Alive => {}
            }
            let who = identity_of(ctx, Some(&command.user_id));
            if state.effective_role(&session_id, &who.user_id) == Role::Observer {
                state.reply_error(ctx, &session_id, "observer role is read-only", None);
                return None;
            }
            let session = state.sessions.get(&session_id)?;
            if *session.lifecycle.state() == SessionActivityState::Idle {
                // Nothing to stop. Not a refusal — see the docstring, and `interrupt`'s own
                // "Idle is not a refusal". The flush below is the whole request in that case.
                return None;
            }
            Some(Arc::clone(&session.agent))
        });
        if let Some(agent) = agent {
            if !self.interrupt_agent(&session_id, agent, ctx).await {
                return;
            }
        }
        self.flush_queue(&session_id).await;
    }

    /// Run whatever `State::flush_due` has armed. Idempotent, and a no-op almost every time.
    ///
    /// **Called from every async path that can reach `publish_state`**, which today is the agent
    /// pump and the command dispatcher. Only an `end_turn` arms the list and only an adapter can
    /// produce one, so in practice the dispatcher never finds anything — but "the list is drained
    /// wherever it can be filled" is a property worth having outright rather than one that depends
    /// on remembering which paths those are. An arm nobody drained would fire late, into a session
    /// that had moved on.
    pub(crate) async fn run_due_flushes(&self) {
        // Models picked mid-turn first, so a queued follow-up is the first turn under the new one
        // rather than the last under the old (#1418). See `apply_due_models`.
        self.apply_due_models().await;
        let due = self.inner.with_state(crate::state::State::take_flush_due);
        for session_id in &due {
            self.flush_queue(session_id).await;
        }
    }

    /// Hand the agent the reasoning effort the message being delivered asked for, if it is not the
    /// one it already has, and return the session's delivery lock — which the caller holds until its
    /// send returns, so no other delivery's level or text can come between the two.
    ///
    /// **A refusal does not stop the message.** The level is a preference about how the turn runs,
    /// not part of what was said, so the turn goes ahead at the vendor's level and the session hears
    /// why in an `error` event — once per level, not per message. A refused level is not recorded as
    /// applied, so the next message asking for it tries again.
    pub(crate) async fn apply_effort(
        &self,
        session_id: &str,
        agent: &Arc<dyn crate::adapter::AgentSession>,
        effort: Option<String>,
    ) -> Option<tokio::sync::OwnedMutexGuard<crate::session::EffortApplied>> {
        let lock = self.inner.with_state(|state| {
            state
                .sessions
                .get(session_id)
                .map(|s| Arc::clone(&s.effort))
        })?;
        let mut turn = lock.lock_owned().await;
        let Some(effort) = effort else {
            return Some(turn);
        };
        if turn.applied.as_ref() == Some(&effort) {
            return Some(turn);
        }
        match agent.set_effort(&effort).await {
            Ok(()) => {
                turn.applied = Some(effort);
                turn.refused = None;
            }
            Err(err) => {
                if turn.refused.as_ref() != Some(&effort) {
                    self.inner.with_state(|state| {
                        state.emit_session_event(
                            session_id,
                            EventKind::Error,
                            json!({
                                "message": format!(
                                    "the reasoning effort was not changed to {effort}: {}",
                                    err.0
                                ),
                            }),
                        );
                    });
                }
                turn.refused = Some(effort);
            }
        }
        Some(turn)
    }

    /// Deliver everything queued as one turn. The shared tail of every release path.
    ///
    /// **Doing nothing is the ordinary outcome and must stay cheap**: this is called on every
    /// `end_turn` of every session, and it races an ordinary send that drains the same queue in
    /// front of itself. Both re-read under the state lock, so whichever arrives second finds it
    /// empty and returns.
    pub(crate) async fn flush_queue(&self, session_id: &str) {
        let _admission = self.rewind_delivery_gate(session_id).read_owned().await;
        let vendor = self
            .inner
            .with_state(|state| state.summaries.get(session_id).map(|s| s.vendor));
        if vendor.is_some_and(|vendor| self.provider_refusal(vendor).is_some()) {
            return;
        }
        if self.inner.with_state(|state| {
            state.provider_suspended(session_id) || state.stopping.contains(session_id)
        }) {
            return;
        }
        // The agent, what to send it, and whether a refusal is this session's news.
        let next = self.inner.with_state(|state| {
            if state.provider_suspended(session_id) || state.stopping.contains(session_id) {
                return None;
            }
            // The agent is resolved **before** anything is drained. Draining first and then finding
            // no session would delete messages nobody had been given, which is precisely the
            // stranding this feature exists to prevent.
            let agent = state
                .sessions
                .get(session_id)
                .map(|s| Arc::clone(&s.agent))?;
            if state
                .sessions
                .get(session_id)
                .is_none_or(|s| s.interrupting || !s.has_waiting())
            {
                return None;
            }
            /*
              **Not while a model picked mid-turn is still waiting to be applied (#1418).** The
              queue is the next turn, and the pick was made for the next turn. `run_due_flushes`
              applies due picks first, but two drains can overlap - a command's tail and the pump
              - and the one that did not take the pick could otherwise deliver the queue under the
              old model while the other waits on the rebind gate. `apply_due_models` re-arms the
              flush once the pick is spent.
            */
            if state.pending_models.contains_key(session_id) {
                return None;
            }
            /*
              **Re-checked here, not merely at the moment the flush was armed**, and this is the one
              guard that keeps the whole design honest under concurrency.

              `run_due_flushes` takes a *list* and awaits each `agent.send` in turn, so a session
              armed second can wait behind a session flushing first — and in that window it can be
              sent to, start a fresh turn, and accumulate a new queue. Delivering then would put a
              `turn/start` into a running Codex thread and an SDK frame into the CLI's own invisible
              queue, which is exactly the mid-turn send this feature exists to prevent. Found by an
              independent review.

              Refusing costs nothing: a session that is running will settle, and the settle arms the
              flush again. The queue is not drained, so nothing is lost by waiting.

              The explicit `session.queue.flush` passes this because it interrupts *first* and
              `note_operation(Interrupt)` settles the lifecycle synchronously under the same lock.
            */
            let started_the_turn = state
                .sessions
                .get(session_id)
                .is_some_and(|s| *s.lifecycle.state() == SessionActivityState::Idle);
            if !started_the_turn {
                return None;
            }
            let queued = state
                .sessions
                .get_mut(session_id)
                .map(Session::drain_queued)
                .unwrap_or_default();
            state.emit_queue_state(session_id);
            // The held exchange rides with the flush, because the flush *is* the next thing
            // addressed to the agent — the same claim `input` makes for an ordinary send.
            let (carried, omitted) = state
                .sessions
                .get_mut(session_id)
                .map(Session::drain_held)
                .unwrap_or_default();
            // The newest message that chose a level decides the turn's: they are delivered as one.
            let effort = queued
                .iter()
                .rev()
                .find_map(|message| message.effort.clone());
            // The newest message that pinned a reply language decides the turn's, as for the effort;
            // the reminder rides the last message, which is the end of the turn (#1383).
            let reminder = queued
                .iter()
                .rev()
                .find_map(|message| message.reply_language.as_deref())
                .and_then(crate::reply_language::suffix);
            let queued_text = state.emit_queued(session_id, &queued, reminder.as_deref());
            // The batch is one vendor turn, so it is remembered only when every message in it says
            // the same thing about who composed it (#1133).
            let remember = queued.split_first().and_then(|(first, rest)| {
                let attribution = queued_attribution(first)?;
                rest.iter()
                    .all(|message| queued_attribution(message).as_ref() == Some(&attribution))
                    .then(|| (queued_text.clone(), attribution, state.now()))
            });
            let to_send = match crate::mentions::carry_block(&carried, omitted) {
                Some(carry) => format!("{carry}{queued_text}"),
                None => queued_text,
            };
            let mut receipts: Vec<_> = queued
                .iter()
                .map(|message| {
                    message
                        .reviewed
                        .as_ref()
                        .filter(|seal| {
                            state
                                .sessions
                                .get(session_id)
                                .is_some_and(|s| seal.valid_for(session_id, s.epoch))
                        })
                        .map(|seal| seal.receipt)
                })
                .collect();
            if !carried.is_empty() || omitted > 0 {
                receipts.push(None);
            }
            Some((agent, to_send, started_the_turn, effort, remember, receipts))
        });
        let Some((agent, to_send, started_the_turn, effort, remember, receipts)) = next else {
            return;
        };
        self.checkpoint_before(session_id, started_the_turn, &to_send)
            .await;
        let effort_turn = self.apply_effort(session_id, &agent, effort).await;
        let input_delivery = self
            .inner
            .with_state(|state| state.begin_input(session_id, &agent, &receipts));
        let delivered = if self
            .inner
            .with_state(|state| state.provider_suspended(session_id))
        {
            Err(crate::adapter::AgentError(
                "session suspended by provider switch".into(),
                None,
            ))
        } else {
            agent.send(&to_send).await
        };
        self.inner
            .with_state(|state| state.finish_input(input_delivery.as_ref(), delivered.is_ok()));
        drop(effort_turn);
        match delivered {
            Ok(()) => self.inner.with_state(|state| {
                if let Some((typed, attribution, sent_at)) = &remember {
                    state.remember_turn_attribution(
                        session_id,
                        typed,
                        &to_send,
                        attribution,
                        sent_at,
                    );
                }
                state.note_operation(session_id, LifecycleOperation::Send);
            }),
            // Logged rather than replied, which is the one way this differs from `input`'s refusal
            // and follows from having no sender to reply to: a flush answers a turn boundary, not a
            // command. The `user_message`s are already in the numbered stream, so the correction
            // has to be too — the same rule, stated at `input`'s own `Err` arm.
            //
            // The text is not lost with the delivery: it is in the log, where every viewer and the
            // archive can read it.
            Err(err) => self.inner.with_state(|state| {
                if started_the_turn {
                    state.emit_session_event(
                        session_id,
                        EventKind::Error,
                        json!({
                            "message": format!(
                                "the queued messages were not delivered to the agent, so no turn \
                                 started: {err}"
                            )
                        }),
                    );
                }
            }),
        }
    }

    /// Bring a conversation nothing is executing under a binding of this daemon's — **in place**.
    ///
    /// The single most important property is what it is not: a resume at the *same* id, never a
    /// fork. The old take-over minted a new session id and forked the transcript, which left two
    /// roster entries and split one conversation's history across two files. One entry, one history.
    ///
    /// `to` is the binding the caller asked to be woken *into*, or `None` for "whatever the default
    /// is" — which is how a take-over and a first keystroke arrive. It is what makes "switch this
    /// discovered conversation to the terminal view" a real operation rather than a refusal: that
    /// click arrives as a `session.rebind` against something with no binding to rebind, and the
    /// honest answer is to start one as asked.
    ///
    /// # Why the whole target, and not just the mode (#149 C6)
    ///
    /// It used to take `Option<SessionMode>`, so `do_rebind`'s discovered branch passed `to.mode` and
    /// dropped every other field on the floor. The visible consequence was a wrong-model session
    /// reported as a success: `session.setModel` against a discovered conversation is a
    /// `session.rebind` carrying only `model`, it reaches this function as `mode: None`, and the
    /// conversation then woke under the vendor default with no refusal and no warning anywhere. The
    /// same held for `endpoint` (so the awakened agent talked to the wrong gateway) and for
    /// `mcpServers`. A field this cannot honour is refused where the plan is built, so the set of
    /// things silently discarded here is now empty.
    pub(crate) async fn awaken(
        &self,
        session_id: &str,
        ctx: &ReplyContext,
        to: Option<RebindTarget>,
    ) {
        enum Plan {
            Refused,
            Run(Box<AwakenPlan>),
        }
        struct AwakenPlan {
            summary: SessionSummary,
            resume_id: String,
            adapter: Arc<dyn AgentAdapter>,
            binding_id: Option<String>,
            owner_user_id: String,
            owner_name: String,
            owner_local: bool,
            /// The durable conversation this session already belonged to, if any.
            ///
            /// Read **before** the `stop` below, which is the whole point: `stop` removes the
            /// conversation row, so `start_managed`'s own fallback would then mint a fresh id and
            /// the awakened conversation would lose its lineage — a new `conversationId` on the
            /// roster, and a binding row opened against a conversation the store has never heard
            /// of. `None` here is a genuinely untracked discovered conversation, which is the one
            /// case that *should* get a new id.
            ///
            /// The in-memory half. [`SessionManager::enrol`] supplies the durable half — a
            /// conversation the store already knows for this native id, or a fresh row — and wins
            /// over this when it can answer, which is the case where the conversation predates this
            /// daemon's life.
            conversation_id: Option<String>,
            fresh_branch: bool,
        }
        let requested_mode = to.as_ref().and_then(|to| to.mode);
        let mode = requested_mode.unwrap_or(SessionMode::Sdk);
        // Read before the state lock below, which `relay_machine_role` would otherwise re-enter.
        let relay_role = self.relay_machine_role(ctx);
        let registry = Arc::clone(&self.inner.deps.registry);
        // I1 at the one entry that is triggered *implicitly*: two messages typed into a dead
        // conversation in quick succession must not start two agents against one transcript. The
        // second waits here and then finds the conversation already alive, which the re-check below
        // turns into a no-op rather than a second resume.
        let gate = self.inner.with_state(|state| {
            Arc::clone(
                state
                    .awakening
                    .entry(session_id.to_string())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        });
        let _awakening = gate.lock().await;
        let plan = self.inner.with_state(|state| {
            if state.provider_suspended(session_id) {
                state.reply_error(ctx, session_id, "this session is suspended; resume it explicitly", None);
                return Plan::Refused;
            }
            // Re-read *after* the gate: whoever held it may have just awakened this conversation,
            // and resuming an already-running one is the corruption I1 exists to prevent.
            if state.state_of(session_id) == SessionState::Alive {
                return Plan::Refused;
            }
            let Some(summary) = state.summaries.get(session_id).cloned() else {
                state.emit_error(session_id, &format!("unknown session {session_id}"), None);
                return Plan::Refused;
            };
            // **Not while its CLI is being replaced (#1371).** See `State::vendors_updating`.
            if state.vendors_updating.contains(&summary.vendor) {
                let label = kax_protocol::providers::descriptor(summary.vendor).label;
                state.reply_error(
                    ctx,
                    session_id,
                    &format!(
                        "{label} is being updated on this machine; send your message again once the update has finished"
                    ),
                    None,
                );
                return Plan::Refused;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, session_id, &who.user_id, None) {
                return Plan::Refused;
            }
            /*
              **Awakening starts a process, so it takes the spawn rule's first half** (issue #867):
              a relay principal needs `owner` or `collaborator` on the *machine*. The session-scoped
              check above is not enough on its own, because a per-session grant can raise a machine
              observer on one conversation, and resuming a conversation nothing is running is
              starting an agent, not typing into one. The fields an awakening can carry that shape
              the launch (`endpoint`, `mcpServers`) were already refused for a non-owner by
              `enqueue_rebind`, the only caller that passes a target.
            */
            if let Some(message) = spawn_role_refusal(relay_role, &bare_spawn_args()) {
                state.reply_error(ctx, session_id, &message, None);
                return Plan::Refused;
            }
            // **D12: take-over is native-only.** Refused here, by name, rather than left to fail
            // further down as "cannot resume: its native thread id is not known" — which would be
            // true and useless, since the cause is not the id.
            //
            // The gate is on `Discovered` alone. An ACP conversation *this daemon spawned* and
            // then lost is a different question with a different answer (there is no `session/load`
            // for it either, but the refusal that fires is the resume one, which says so); what
            // D12 scopes out is **adopting a conversation KAX did not start**, and that is
            // exactly what an origin of `Discovered` means.
            if state.origins.get(session_id) == Some(&Origin::Discovered) {
                // A **subagent's** transcript, for any vendor: the child is the agent's own, and no
                // vendor lets anything outside the agent send to a running one or resume one by its
                // own id. Every route into a dead or occupied conversation ends here - `takeover`'s
                // `Awaken` and `StopAndAwaken`, and a `session.input` on a dead session - so this is
                // the one line that keeps a child read-only (spec 2026-09-03 §2.1). Before the
                // vendor gate, because a Claude child would otherwise pass it and reach a resume that
                // `claude --resume` cannot honour, failing with the wrong sentence.
                if summary.parent_session_id.is_some() {
                    state.reply_refusal(ctx, session_id, &kax_protocol::binding::subagent_refusal(summary.vendor));
                    return Plan::Refused;
                }
                if let Some(refusal) = kax_protocol::binding::takeover_refusal(summary.vendor) {
                    state.reply_refusal(ctx, session_id, &refusal);
                    return Plan::Refused;
                }
            }
            // The id the vendor will resume, which is **not always the KAX session id**. For Claude
            // the transcript's stem *is* the session id; Codex and Antigravity name their threads
            // after a runtime id, so resuming a dead spawned conversation on a synthetic KAX id
            // would resume nothing.
            //
            // Check whether a native id was actually recorded rather than comparing `resume_id ==
            // session_id`: a discovered Codex or Antigravity session uses its native id as its
            // KAX session id, so after one awakening (`origin` becomes `Spawned`) its known
            // native id legitimately equals `session_id` and must still be resumable again.
            let known_native_id = state
                .mirror_resume_ids
                .get(session_id)
                .cloned()
                .or_else(|| {
                    state
                        .conversation_of
                        .get(session_id)
                        .and_then(|c| c.native_session_id.clone())
                })
                .or_else(|| state.sessions.get(session_id).and_then(Session::vendor_session_id));
            let fresh_branch = state.pending_branch_seeds.contains_key(session_id)
                && !state.mirror_resume_ids.contains_key(session_id);
            if !fresh_branch
                && summary.vendor != Vendor::Claude
                && known_native_id.is_none()
                && state.origins.get(session_id) == Some(&Origin::Spawned)
            {
                // Better a refusal that says why than a resume of the wrong thread, or of none.
                let vendor = crate::state::vendor_name(summary.vendor);
                state.reply_error(
                    ctx,
                    session_id,
                    &format!(
                        "cannot resume this {vendor} conversation: its native thread id is not known"
                    ),
                    None,
                );
                return Plan::Refused;
            }
            let resume_id = known_native_id.unwrap_or_else(|| session_id.to_string());
            // **The refusal is built in the protocol, not here**, so that this and the rebind path —
            // the two routes one "Terminal" click can take, depending only on whether anything is
            // currently executing the conversation — cannot answer the same question two different
            // ways. It is also what separates "no adapter loaded on this machine" from "KAX has
            // none for this vendor at all", which used to be one hand-written sentence covering
            // both: a Codex conversation was told `no adapter can execute mode sdk`, which reads as
            // a broken install and sends the reader to retry on another machine.
            let Some(adapter) = (match requested_mode {
                Some(explicit) => registry.resolve_for_mode(summary.vendor, explicit, None),
                None => registry
                    .resolve_for_mode(summary.vendor, SessionMode::Sdk, None)
                    .or_else(|| registry.resolve(summary.vendor, None)),
            }) else {
                let refusal = kax_protocol::binding::mode_refusal(
                    summary.vendor,
                    mode,
                    &registry.modes_for(summary.vendor),
                );
                state.reply_refusal(ctx, session_id, &refusal);
                return Plan::Refused;
            };
            Plan::Run(Box::new(AwakenPlan {
                binding_id: ctx.binding_id.clone().or_else(|| state.session_bindings.get(session_id).cloned()),
                owner_user_id: who.user_id,
                owner_name: who.name,
                owner_local: ctx.local,
                conversation_id: state
                    .conversation_of
                    .get(session_id)
                    .map(|live| live.conversation_id.clone())
                    .or_else(|| summary.conversation_id.clone()),
                summary,
                fresh_branch,
                resume_id,
                adapter,
            }))
        });
        let plan = match plan {
            Plan::Refused => return,
            Plan::Run(plan) => plan,
        };

        // Claim before stopping: discovery must not re-adopt the transcript in the window between
        // the tailer going away and the new binding registering.
        self.inner.with_state(|state| {
            state.taken_over.insert(plan.resume_id.clone());
        });
        // Before the `stop`, exactly as the TypeScript does it: `stop` deletes the conversation row,
        // and the store's answer is what keeps an awakened conversation's lineage. A `None` here is
        // a genuinely untracked conversation, which is the one case that should get a fresh id.
        // The folder it ran in may have been deleted - most often a removed git worktree. The
        // conversation is resumed in the nearest folder that remains, and says so. See
        // [`resume_folder`].
        let relocated = resume_folder(&plan.summary.cwd).filter(|to| {
            // Never into a folder this daemon refuses to run in (its own state directory), nor one
            // too broad to grant (`/`, the home directory): there the person is better served by
            // the launch's own "no longer exists" than by an agent loose in their whole home.
            refused_cwd(
                &self.inner.deps.refuse_cwd_under,
                &self.inner.deps.refuse_cwd_except,
                to,
            )
            .is_none()
                && crate::state::fs_write_root_refusal(to, &self.inner.deps.vendor_home).is_none()
        });
        let cwd = relocated
            .clone()
            .unwrap_or_else(|| plan.summary.cwd.clone());
        let enrolled = self
            .enrol(
                session_id,
                &cwd,
                &plan.summary.name,
                &plan.resume_id,
                plan.conversation_id.clone(),
            )
            .await;
        if let Err(error) = self.stop_checked(session_id).await {
            self.inner
                .with_state(|state| state.reply_error(ctx, session_id, &error, None));
            return;
        }
        let mut args = bare_spawn_args();
        // Carry only an explicitly requested mode; otherwise let `binding_from` record the
        // resolved adapter's own mode (e.g. `acp` for Antigravity/Gemini, `sdk` for Claude/Codex).
        args.mode = requested_mode;
        // #149 C6. The rest of what was asked for, carried rather than dropped. `binding_from` is
        // what turns these into the recorded `BindingSpec` and materialises `endpoint` into the
        // child's env, so setting them here is the whole of honouring them — the awakened
        // conversation's binding then says what the caller asked for because it *is* what the caller
        // asked for.
        if let Some(to) = &to {
            args.model = to.model.clone();
            args.profile_id = to.profile_id.clone();
            args.endpoint = to.endpoint.clone();
            args.mcp_servers = to.mcp_servers.clone();
            args.cols = to.cols;
            args.rows = to.rows;
        }
        if plan.fresh_branch {
            args.model = to
                .as_ref()
                .and_then(|to| to.model.clone())
                .or_else(|| plan.summary.model.clone());
            if plan.summary.vendor == Vendor::Claude {
                args.extra
                    .insert("sessionId".into(), Value::String(session_id.to_owned()));
            }
        } else if plan.summary.vendor == Vendor::Claude {
            // No `forkSession`, and no fresh `sessionId`: both are what made the old take-over a fork.
            args.extra
                .insert("resume".to_string(), Value::String(plan.resume_id.clone()));
        } else {
            args.extra.insert(
                "resumeThreadId".to_string(),
                Value::String(plan.resume_id.clone()),
            );
            // Antigravity IDE stores conversations under `~/.gemini/antigravity` instead of CLI's
            // default `antigravity-cli`, so pass `appDataDir` when resuming an IDE conversation.
            if plan.summary.vendor == Vendor::Gemini
                && plan.summary.spawn_source
                    == Some(kax_protocol::generated::SessionSpawnSource::GeminiDesktop)
            {
                let app_data_dir = plan
                    .summary
                    .spawn_source_detail
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("antigravity");
                args.extra.insert(
                    "appDataDir".to_string(),
                    Value::String(app_data_dir.to_string()),
                );
            }
        }
        let kept = self.inner.with_state(|state| {
            state
                .origins
                .insert(session_id.to_string(), Origin::Spawned);
            state.set_role(session_id, &plan.owner_user_id, Role::Owner);
            // Remembered, so a restart does not file an agent's run somebody took over back under
            // "hidden" (#977). Before the resume, like the claim above: what matters is that a person
            // chose it, not whether the resume then took.
            let now = state.now();
            let changed = state.session_meta.set_kept(session_id, &now);
            if changed {
                state.reconcile_kept_descendants();
            }
            changed
        });
        if kept {
            self.persist_session_meta(session_id).await;
        }
        self.start_managed(
            session_id,
            plan.adapter.as_ref(),
            StartParams {
                machine_id: plan.summary.machine_id.clone(),
                vendor: plan.summary.vendor,
                cwd: cwd.clone(),
                args,
                name: Some(plan.summary.name.clone()),
                binding_id: plan.binding_id.clone(),
                conversation_id: enrolled.or_else(|| plan.conversation_id.clone()),
                project_id: plan.summary.project_id.clone(),
                // A relocated conversation no longer runs in the worktree it was filed under, which
                // is usually the folder that was deleted. Left set, review and diff would keep
                // addressing a worktree that is gone.
                worktree_id: if relocated.is_some() {
                    None
                } else {
                    plan.summary.worktree_id.clone()
                },
                owner_user_id: Some(plan.owner_user_id.clone()),
                owner_name: Some(plan.owner_name.clone()),
                owner_local: plan.owner_local,
                native_account_authorized: self.native_account_permit(ctx),
                parent_session_id: None,
                attribution: SpawnAttribution::Resumed(plan.summary.spawn_source.clone().map(
                    |source| MirrorSpawnOrigin {
                        source,
                        detail: plan.summary.spawn_source_detail.clone(),
                    },
                )),
                branched_from: None,
                launch_args: BTreeMap::new(),
            },
        )
        .await;
        if let Some(to) = &relocated {
            self.inner.with_state(|state| {
                if state.summaries.contains_key(session_id) {
                    state.emit_session_event(
                        session_id,
                        EventKind::Status,
                        json!({
                            "phase": CWD_RELOCATED_PHASE,
                            "from": plan.summary.cwd,
                            "to": to,
                            "message": format!(
                                "The folder this conversation ran in, {}, no longer exists, so it \
                                 continues in {to}.",
                                plan.summary.cwd
                            ),
                        }),
                    );
                }
            });
        }
        self.inner.with_state(|state| {
            // **Release the claim if the awakening did not take.** `stop()` retired the row before
            // the resume was known to work, so a failure leaves the conversation with no summary —
            // and a `taken_over` entry, never cleared by design, would then stop discovery ever
            // listing it again. The conversation would disappear from the roster permanently, for a
            // resume that failed once.
            if !state.summaries.contains_key(session_id) {
                state.taken_over.remove(&plan.resume_id);
                state.origins.remove(session_id);
            }
        });
    }

    // ----------------------------------------------------------------- turns

    /// `turn.acquire` — subject to the same two gates every other write path enforces.
    ///
    /// Both gates were missing while `session.input` and the decision path had them, which made this
    /// the one unarbitrated entry to the write path. That the token is advisory in `sdk` mode is not
    /// a defence: §7.2 R3 makes holding it a *precondition* for writing to a PTY, so an observer or a
    /// mirror viewer who can acquire it can block the people who are allowed to write — and nothing
    /// would refuse them, because every later check asks whether they hold the turn, not whether they
    /// should have been given it.
    pub(crate) fn acquire_turn(&self, session_id: &str, ctx: &ReplyContext) {
        self.inner.with_state(|state| {
            // State first, matching `input`, and before the session lookup. Only `occupied` is
            // refused: a `dead` conversation has nothing to arbitrate, and taking its lease before
            // typing into it is how a client reserves the keyboard for the awakening it is about to
            // trigger.
            if state.state_of(session_id) == SessionState::Occupied {
                let message = state.occupied_refusal(session_id);
                state.reply_error(ctx, session_id, &message, None);
                return;
            }
            if !state.sessions.contains_key(session_id) {
                return;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, session_id, &who.user_id, None) {
                return;
            }
            if state
                .turns
                .get(session_id)
                .is_some_and(|t| t.holder.user_id != who.user_id)
            {
                // Contested: no stealing. Re-emit so the requester learns who holds it.
                state.emit_turn(session_id, None);
                return;
            }
            state.arm_turn(session_id, who, &ctx.connection_id);
            state.emit_turn(session_id, None);
        });
    }

    // ------------------------------------------------------------ done flags

    /// `session.setDone` — file a finished conversation away, or bring it back.
    ///
    /// Spec `docs/superpowers/specs/2026-08-22-session-done-design.md` §3.2. The ordering is
    /// [`Self::acquire_turn`]'s, and it is the ordering rather than the checks that matters: every
    /// refusal is decided, and the whole mutation performed, inside **one** `with_state`, so nothing
    /// can change between "may this caller write" and the write. The four steps are
    ///
    /// 1. **the liveness precondition** — `done: true` is refused unless the conversation's *derived*
    ///    state is `dead` (design D4). Filing something a process is executing hides work in
    ///    progress, and refusing keeps the gesture from having to decide whether to interrupt an
    ///    agent mid-turn. **`done: false` is always allowed**, because that is the recovery path: a
    ///    filed session somebody has since awakened must be un-filable.
    ///
    ///    **The axis is `state`, not `status`**, and the difference is the whole feature. `status`
    ///    says whether the *conversation* is ongoing and stays `running` for a long time whether or
    ///    not anything is executing it, so gating on it refuses Done for almost every session a
    ///    person would want to file. `state` is exactly the "what is executing this right now"
    ///    question, and `dead` is the resting state of a perfectly healthy conversation.
    /// 2. **existence** — an unknown session is answered by name, as `session.rename` answers it,
    ///    never dropped silently. It comes second, exactly as in `acquire_turn`: `state_of` answers
    ///    `dead` for a session it has never heard of, so the precondition cannot swallow the refusal.
    /// 3. **`refuse_observer`** — the write gate every other write in this daemon shares (design D3).
    ///    An observer must not re-file somebody else's work. This is the whole reason the flag is
    ///    daemon-side state rather than a client-side filter: a filter would need no permission.
    /// 4. **mutate, then emit.** [`crate::state::State::emit_lifecycle`] broadcasts the whole
    ///    `SessionSummary`, so no new event type is needed and every viewer — plus every later
    ///    `session.list.result` — sees the flag.
    ///
    /// The store write happens **after** the guard drops, and its failure is reported into the
    /// session's own stream rather than refusing the gesture: the flag is already applied in memory,
    /// so a disk that will not take it costs durability, exactly as a failed `open_binding` costs the
    /// binding row and not the running agent.
    pub(crate) async fn set_done(
        &self,
        cmd: &kax_protocol::generated::SessionSetDone,
        ctx: &ReplyContext,
    ) {
        let session_id = cmd.session_id.clone();
        // `true` means the set changed and is worth persisting; `false` means refused *or* idempotent.
        // A retried `setDone` that changes nothing still gets its lifecycle answer (design D5 makes
        // the command retry-safe, and a caller waiting on a reply must get one) but must not rewrite
        // the file.
        let changed = self.inner.with_state(|state| {
            // **State first, matching `acquire_turn`, and before the session lookup** -- read from
            // `state_of`, the *derived* axis, never from `summary.state`. The stored field is a
            // placeholder that `publishable` overwrites on every emit (`discovered_summary` puts
            // `occupied` in it deliberately, as the cautious value should one ever escape underived),
            // so gating on it would refuse every discovered mirror while showing the reader a `dead`
            // row -- the gate and the UI disagreeing about one session.
            //
            // An unknown session answers `dead` here, which is what leaves the existence check below
            // free to produce the refusal a caller can act on.
            let derived = state.state_of(&session_id);
            if cmd.done && derived != SessionState::Dead {
                let message = if derived == SessionState::Occupied {
                    // The occupant, named. `occupied_refusal`'s sentence ends in what take-over would
                    // do about it, which is the actual remedy here too.
                    state.occupied_refusal(&session_id)
                } else {
                    "an agent is running this conversation right now -- stop it or let it finish \
                     before marking it done"
                        .to_string()
                };
                state.reply_error(ctx, &session_id, &message, cmd.request_id.as_deref());
                return false;
            }
            if !state.summaries.contains_key(&session_id) {
                state.reply_error(
                    ctx,
                    &session_id,
                    &format!("unknown session {session_id}"),
                    cmd.request_id.as_deref(),
                );
                return false;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, &session_id, &who.user_id, cmd.request_id.as_deref()) {
                return false;
            }
            let now = state.now();
            let changed = state.session_meta.set_done(&session_id, cmd.done, &now);
            // The summary is the wire's copy and `publishable` clones it, so the flag has to land
            // here as well as in the set. `None` for `false`, because the protocol omits the field
            // rather than sending it as `false` (spec 3.1).
            if let Some(summary) = state.summaries.get_mut(&session_id) {
                summary.done = if cmd.done { Some(true) } else { None };
            }
            state.emit_lifecycle(
                &session_id,
                SessionLifecycleChange::Created,
                cmd.request_id.clone(),
            );
            changed
        });
        if changed {
            self.persist_session_meta(&session_id).await;
        }
    }

    /// `session.keepCopy` — capture a dead session's vendor transcript into the local transcript
    /// vault (durability layers 2–3) so the vendor's cleanup sweep cannot delete it (#998 §3 / #373).
    pub(crate) async fn keep_copy(
        &self,
        cmd: &kax_protocol::generated::SessionKeepCopy,
        ctx: &ReplyContext,
    ) {
        let session_id = cmd.session_id.clone();
        let plan = self.inner.with_state(|state| {
            let Some((vendor, cwd)) = state
                .summaries
                .get(&session_id)
                .map(|summary| (summary.vendor, summary.cwd.clone()))
            else {
                state.reply_error(
                    ctx,
                    &session_id,
                    &format!("unknown session {session_id}"),
                    cmd.request_id.as_deref(),
                );
                return None;
            };
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, &session_id, &who.user_id, cmd.request_id.as_deref()) {
                return None;
            }
            let native_id = state.native_id_of(&session_id);
            Some((vendor, cwd, native_id))
        });
        let Some((vendor, cwd, native_id)) = plan else {
            return;
        };
        let Some(vault) = self.vault_for_cwd(&cwd) else {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    &session_id,
                    "transcript vault is unavailable on this machine",
                    cmd.request_id.as_deref(),
                );
            });
            return;
        };
        if vault.has_copy(vendor, &native_id) {
            self.inner.with_state(|state| {
                state.emit_lifecycle(
                    &session_id,
                    SessionLifecycleChange::Created,
                    cmd.request_id.clone(),
                );
            });
            return;
        }
        let source_path = if let Some(locate) = self.inner.deps.locate_transcript.as_ref() {
            locate
                .locate(vendor, &session_id, Some(&native_id))
                .await
                .or_else(|| {
                    self.inner
                        .deps
                        .vendor_transcript_path
                        .as_ref()
                        .and_then(|p| p.path_for(vendor, &native_id, &cwd))
                })
        } else {
            self.inner
                .deps
                .vendor_transcript_path
                .as_ref()
                .and_then(|p| p.path_for(vendor, &native_id, &cwd))
        };
        let Some(source_path) = source_path.filter(|p| p.is_file()) else {
            self.inner.with_state(|state| {
                state.reply_error(
                    ctx,
                    &session_id,
                    "could not locate the vendor transcript to copy",
                    cmd.request_id.as_deref(),
                );
            });
            return;
        };
        match vault.capture(vendor, &native_id, &source_path).await {
            Ok(_) => {
                self.inner.with_state(|state| {
                    state.emit_lifecycle(
                        &session_id,
                        SessionLifecycleChange::Created,
                        cmd.request_id.clone(),
                    );
                });
            }
            Err(err) => {
                self.inner.with_state(|state| {
                    state.reply_error(
                        ctx,
                        &session_id,
                        &format!("failed to copy transcript to vault: {err}"),
                        cmd.request_id.as_deref(),
                    );
                });
            }
        }
    }

    // -------------------------------------------------------- session metadata

    /// `session.rename` — the name a person typed, remembered.
    ///
    /// **This used to be three lines under `with_state` with no gate and no store**, and both
    /// omissions were survivable only because the write was forgotten on the next restart:
    /// `discovered_summary` rebuilt the name from `basename(cwd)` and `spawned_summary` from the
    /// spawn's own, so nothing a viewer typed outlived the process. Persisting it makes an observer's
    /// rename stick for everybody, so the gate follows from the change rather than being tidied in
    /// beside it.
    ///
    /// The ordering is [`Self::acquire_turn`]'s, minus the liveness step: **existence, identity,
    /// `refuse_observer`, then mutate**, all inside one `with_state` so nothing can change between
    /// "may this caller write" and the write. There is no liveness precondition on purpose —
    /// `session.setDone` refuses a running conversation because filing one hides work in progress
    /// (design D4), while naming one describes it, which is if anything most useful while it runs.
    ///
    /// **Every refusal is attributed**, through the optional `requestId` `SessionRename` now
    /// carries alongside `SessionSetDone`'s. That matters precisely because of the gate above: an
    /// observer's rename is refused, and the name they typed exists nowhere but their own client —
    /// which can only hand it back if it can tell *which* rename the daemon turned down. Both the
    /// existence refusal and `refuse_observer` forward it, as does the lifecycle emit on success.
    pub(crate) async fn rename(
        &self,
        cmd: &kax_protocol::generated::SessionRename,
        ctx: &ReplyContext,
    ) {
        let session_id = cmd.session_id.clone();
        let changed = self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                state.reply_error(
                    ctx,
                    &session_id,
                    &format!("unknown session {session_id}"),
                    cmd.request_id.as_deref(),
                );
                return false;
            }
            let who = identity_of(ctx, None);
            if state.refuse_observer(ctx, &session_id, &who.user_id, cmd.request_id.as_deref()) {
                return false;
            }
            let now = state.now();
            let changed = state.session_meta.set_name(&session_id, &cmd.name, &now);
            // The summary is the wire's copy, so the name lands there as well as in the set — and
            // unconditionally, because a re-send that the set calls a no-op must still leave the
            // roster saying what the caller asked for.
            if let Some(summary) = state.summaries.get_mut(&session_id) {
                // **A blank name falls back down the chain rather than blanking the row** (issue
                // #436). `set_name` has already cleared the stored name, so the honest answer here is
                // the tier beneath it: what the conversation is about, else its folder. The spawn's
                // own name is deliberately not a candidate — nothing persists it, so it does not
                // survive a restart either and pretending otherwise would make clearing a name
                // behave differently before and after one.
                summary.name = if cmd.name.trim().is_empty() {
                    summary
                        .title
                        .clone()
                        .unwrap_or_else(|| basename(&summary.cwd))
                } else {
                    cmd.name.clone()
                };
            }
            state.emit_lifecycle(
                &session_id,
                SessionLifecycleChange::Created,
                cmd.request_id.clone(),
            );
            changed
        });
        if changed {
            self.persist_session_meta(&session_id).await;
        }
    }

    /// Publish the whole metadata set, **after the state guard has dropped**.
    ///
    /// Shared by `session.rename` and `session.setDone` because they persist one thing. The failure
    /// is reported into the session's own stream rather than refusing the gesture: the change is
    /// already applied in memory, so a disk that will not take it costs durability, exactly as a
    /// failed `open_binding` costs the binding row and not the running agent.
    ///
    /// **Ordered, and re-read.** The state mutex ordered the mutation; it cannot order the writes,
    /// which run on whatever task delivered each command. So writers queue on a fair gate and each
    /// publishes the set *as it stands now* rather than the snapshot its own mutation produced —
    /// without which two viewers filing and un-filing one session inside a single write could leave
    /// the earlier of the two answers in the table. (Raised by an independent review.)
    ///
    /// **Suppressed entirely if the boot read failed.** `save` replaces the whole table, so publishing
    /// a set that a failed `load` left empty would delete every row the daemon could not read — a
    /// transient lock becoming permanent loss on the next rename. See
    /// [`crate::state::State::session_meta_writable`].
    pub(crate) async fn persist_session_meta(&self, session_id: &str) -> bool {
        let Some(store) = self.inner.deps.session_meta_store.clone() else {
            return true;
        };
        let gate = self
            .inner
            .with_state(|state| Arc::clone(&state.meta_save_gate));
        let _held = gate.lock().await;
        let records = self.inner.with_state(|state| {
            state
                .session_meta_writable
                .then(|| state.session_meta.records().to_vec())
        });
        let Some(records) = records else { return false };
        if let Err(err) = store.save(&records).await {
            self.inner.with_state(|state| {
                state.emit_error(
                    session_id,
                    &format!("the change was applied but could not be saved: {err}"),
                    None,
                );
            });
            return false;
        }
        true
    }

    /// Read the persisted session metadata into memory. **Called once, at boot.**
    ///
    /// The whole reason [`crate::state::State::session_meta`] is a set rather than a store handle: a
    /// summary is built under the state lock, where nothing may await, so the table has to have been
    /// read before the first one is built. Call this before mirror discovery starts, or the sessions
    /// it registers in the first sweep come back un-named and un-filed.
    ///
    /// A store that cannot be read leaves the set empty, says so, **and turns writing off** for the
    /// rest of this daemon's life — see [`crate::state::State::session_meta_writable`], because every
    /// write replaces the whole table and an empty set would otherwise delete the rows the read could
    /// not see. Names and flags are list-tidying conveniences either way, and refusing to boot over
    /// them would be a daemon nobody can log in to in order to fix the database.
    pub async fn hydrate_session_meta(&self) {
        let Some(store) = self.inner.deps.session_meta_store.clone() else {
            return;
        };
        let cap = self.inner.deps.session_meta_cap;
        match store.load().await {
            Ok(records) => self.inner.with_state(|state| {
                state.session_meta = kax_daemon_support::session_meta::SessionMetaSet::from_records(
                    records.clone(),
                    cap,
                );
                for record in &records {
                    if let Some(source) = record
                        .suspension
                        .as_deref()
                        .and_then(|text| serde_json::from_str::<Value>(text).ok())
                        .and_then(|value| value.get("source").cloned())
                    {
                        if let (Some(summary), Some(native)) = (
                            source.get("summary"),
                            source.get("nativeId").and_then(Value::as_str),
                        ) {
                            if let Ok(mut summary) =
                                serde_json::from_value::<SessionSummary>(summary.clone())
                            {
                                summary.state = SessionState::Dead;
                                summary.status = SessionStatus::Ended;
                                state.apply_session_meta(&mut summary);
                                state
                                    .mirror_resume_ids
                                    .insert(record.session_id.clone(), native.to_owned());
                                state.taken_over.insert(native.to_owned());
                                state
                                    .origins
                                    .insert(record.session_id.clone(), Origin::Spawned);
                                if let Some(roles) = source
                                    .get("roles")
                                    .and_then(|roles| serde_json::from_value(roles.clone()).ok())
                                {
                                    state.roles.insert(record.session_id.clone(), roles);
                                }
                                state.summaries.insert(record.session_id.clone(), summary);
                            }
                        }
                    }
                    if let Some(text) = &record.pending_branch_seed {
                        let carried = match serde_json::from_str::<DeferredHandover>(text) {
                            Ok(mut saved) => {
                                saved.summary.state = SessionState::Dead;
                                saved.summary.status = SessionStatus::Ended;
                                state.apply_session_meta(&mut saved.summary);
                                if let Some(native_id) = saved.attempted_native_id {
                                    state
                                        .mirror_resume_ids
                                        .insert(record.session_id.clone(), native_id);
                                }
                                state
                                    .origins
                                    .insert(record.session_id.clone(), Origin::Spawned);
                                state.set_role(
                                    &record.session_id,
                                    &saved.owner_user_id,
                                    Role::Owner,
                                );
                                if let Some(binding_id) = saved.binding_id {
                                    state
                                        .session_bindings
                                        .insert(record.session_id.clone(), binding_id);
                                }
                                state
                                    .summaries
                                    .insert(record.session_id.clone(), saved.summary);
                                saved.text
                            }
                            Err(_) => text.clone(),
                        };
                        state.pending_branch_seeds.insert(
                            record.session_id.clone(),
                            crate::state::PendingSeed {
                                text: carried,
                                for_msg: None,
                            },
                        );
                    }
                }
                state.session_meta_writable = true;
            }),
            Err(err) => {
                eprintln!(
                    "[kax] the session metadata could not be read ({err}) -- starting with none, \
                     and no change will be saved until a restart reads it"
                );
                self.inner
                    .with_state(|state| state.session_meta_writable = false);
            }
        }
    }

    /// Read the remembered transcript titles into [`crate::state::State::mirror_titles`].
    ///
    /// Same contract as [`Self::hydrate_session_meta`] and for the same reason — the set is consulted
    /// under the state lock, so the table has to have been read before the first summary is built —
    /// with one difference: there is **no writable flag**. Writes here are per-row upserts rather
    /// than a whole-table replace, so a read that failed cannot cause a later write to delete the
    /// rows it could not see. The cost of a failed read is one cold derive, which is what every boot
    /// did before this table existed.
    pub async fn hydrate_mirror_titles(&self) {
        let Some(store) = self.inner.deps.mirror_title_store.clone() else {
            return;
        };
        let cap = self.inner.deps.mirror_title_cap;
        match store.load().await {
            Ok(records) => self.inner.with_state(|state| {
                state.mirror_titles =
                    kax_daemon_support::mirror_title::MirrorTitleSet::from_records(records, cap);
            }),
            Err(err) => eprintln!(
                "[kax] the remembered conversation titles could not be read ({err}) -- they will \
                 be derived again from the transcripts"
            ),
        }
    }

    /// Read the remembered turn attributions into [`crate::state::State::turn_attributions`]. Once,
    /// at boot, before discovery registers anything a tail could rebuild (#1133).
    ///
    /// A failed read is logged and survivable: an empty set rebuilds turns exactly as they were
    /// rebuilt before the table existed, and writes are appends, so nothing it could not see is lost.
    pub async fn hydrate_turn_attributions(&self) {
        let Some(store) = self.inner.deps.turn_attribution_store.clone() else {
            return;
        };
        let cap = self.inner.deps.turn_attribution_cap;
        match store.load().await {
            Ok(records) => self.inner.with_state(|state| {
                state.turn_attributions =
                    kax_daemon_support::turn_attribution::TurnAttributionSet::from_records(
                        records, cap,
                    );
            }),
            Err(err) => eprintln!(
                "[kax] the remembered turn attributions could not be read ({err}) -- turns read \
                 back from a transcript will not say who composed them"
            ),
        }
    }

    /// Wait until every remembered attribution handed to the writer has been written. A no-op when
    /// nothing has been remembered, or there is nowhere to keep it.
    pub async fn drain_turn_attributions(&self) {
        let writer = self
            .inner
            .with_state(|state| state.attribution_writes.clone());
        let Some(writer) = writer else {
            return;
        };
        let (done, drained) = tokio::sync::oneshot::channel();
        if writer
            .send(crate::state::AttributionWrite::Drained(done))
            .is_ok()
        {
            let _ = drained.await;
        }
    }

    /// One session's remembered attributions, detached from the lock, for a reader that rebuilds
    /// turns from the vendor's transcript on its own thread — a history page (#1133).
    ///
    /// `vendor` is the transcript's, which the reader already knows: a transcript discovery tracks
    /// can be paged before its session is on the roster, and a mirror's session id is its native id,
    /// so that pair is the key whenever the roster has nothing better.
    #[must_use]
    pub fn turn_attributions_for(
        &self,
        session_id: &str,
        vendor: Vendor,
    ) -> kax_daemon_support::turn_attribution::SessionAttributions {
        self.inner.with_state(|state| {
            let (vendor, native) = state.attribution_key(session_id).unwrap_or_else(|| {
                (
                    kax_daemon_support::mirror_entry::vendor_key(vendor).to_string(),
                    state.native_id_of(session_id),
                )
            });
            state.turn_attributions.for_session(&vendor, &native)
        })
    }

    /// Read the remembered `locate` results into memory. Once, at boot.
    ///
    /// Before discovery starts, for [`Self::hydrate_mirror_titles`]'s reason and more strictly: the
    /// set is consulted by the very first sweep to decide which transcripts have to be opened, so a
    /// hydrate that landed after it would let that sweep re-read the whole corpus — which is the
    /// cost the table exists to remove.
    ///
    /// A failed read is logged and survivable: an empty set costs one cold walk, which is exactly
    /// the behaviour that predates the table.
    pub async fn hydrate_mirror_entries(&self) {
        let Some(store) = self.inner.deps.mirror_entry_store.clone() else {
            return;
        };
        let cap = self.inner.deps.mirror_entry_cap;
        match store.load().await {
            Ok(records) => self.inner.with_state(|state| {
                state.mirror_entries =
                    kax_daemon_support::mirror_entry::MirrorEntrySet::from_records(records, cap);
            }),
            Err(err) => eprintln!(
                "[kax] the remembered transcript locations could not be read ({err}) -- every                  transcript will be read again"
            ),
        }
    }

    /// Remember what `locate` said about one transcript, in memory and on disk.
    ///
    /// `located` is `None` for a refusal, and storing that is the point rather than a special case:
    /// most files under a vendor root are subagent transcripts and non-interactive rollouts, and
    /// without a remembered refusal every one of them is re-opened on every boot.
    ///
    /// A failed write is logged and dropped, like a title's: the answer is in the set for this
    /// daemon's life, and the only thing lost is the shortcut on the next boot.
    pub async fn remember_mirror_entry(
        &self,
        path: &str,
        vendor: kax_protocol::generated::Vendor,
        size: u64,
        modified_ms: i64,
        located: Option<&kax_daemon_support::mirror::MirrorLocation>,
    ) {
        let record = kax_daemon_support::mirror_entry::MirrorEntryRecord {
            path: path.to_string(),
            vendor: kax_daemon_support::mirror_entry::vendor_key(vendor).to_string(),
            session_id: located.map(|loc| loc.session_id.clone()),
            resume_id: located.map(|loc| loc.resume_id.clone()),
            cwd: located.map(|loc| loc.cwd.clone()),
            size,
            modified_ms,
            updated_at: self.inner.with_state(|state| state.now()),
            parent_session_id: located.and_then(|loc| loc.parent_session_id.clone()),
            parent_tool_call_id: located.and_then(|loc| loc.parent_tool_call_id.clone()),
            subagent_path: located.and_then(|loc| loc.subagent_path.clone()),
            // Stamped with the rules that produced it, so a later build with different rules can
            // tell this verdict is not its own. See `LOCATE_RULES`.
            rules: Some(kax_daemon_support::mirror_entry::LOCATE_RULES),
            spawn_source: located
                .and_then(|loc| loc.spawn_source.as_ref())
                .map(|source| source.as_str().to_owned()),
            spawn_source_detail: located.and_then(|loc| loc.spawn_source_detail.clone()),
        };
        self.inner
            .with_state(|state| state.mirror_entries.insert(record.clone()));
        let Some(store) = self.inner.deps.mirror_entry_store.clone() else {
            return;
        };
        let cap = self.inner.deps.mirror_entry_cap;
        if let Err(err) = store.put(&record, cap).await {
            eprintln!("[kax] a transcript location could not be remembered ({err})");
        }
    }

    /// Forget the remembered answers for transcripts that are gone.
    ///
    /// Memory first, disk second, so a failed delete still stops the row being consulted by this
    /// daemon and leaves it for the next boot to retry — the same order and the same reasoning the
    /// title purge used when it existed.
    pub async fn forget_mirror_entries(&self, paths: &[String]) {
        if paths.is_empty() {
            return;
        }
        self.inner
            .with_state(|state| state.mirror_entries.forget(paths));
        let Some(store) = self.inner.deps.mirror_entry_store.clone() else {
            return;
        };
        if let Err(err) = store.delete(paths).await {
            eprintln!(
                "[kax] {} remembered transcript location(s) for deleted files could not be                  dropped ({err}) -- the next start will try again",
                paths.len()
            );
        }
    }

    /// Remember a freshly derived title, in memory and on disk.
    ///
    /// Split from [`crate::SessionManager::mark_title`] because that one is synchronous — it runs
    /// under the state lock to mutate the summary and broadcast — and this has to await the store.
    /// The in-memory set is updated here too, so a session re-registered later in this same run
    /// (an awakening, a take-over) reads the fresh answer rather than the one boot loaded.
    ///
    /// A failed write is logged and dropped: the title is already on the roster and in the set, so
    /// the only thing lost is the shortcut on the *next* boot.
    pub async fn remember_mirror_title(&self, session_id: &str, title: &str, size: u64, cwd: &str) {
        let record = kax_daemon_support::mirror_title::MirrorTitleRecord {
            session_id: session_id.to_string(),
            title: title.to_string(),
            size,
            updated_at: self.inner.with_state(|state| state.now()),
            // Folded to `None` when empty, matching what `load` does on the way back: an empty
            // directory is not a directory, and storing `""` would produce a row that reads as
            // answerable and is not.
            cwd: Some(cwd.to_string()).filter(|cwd| !cwd.is_empty()),
        };
        self.inner
            .with_state(|state| state.mirror_titles.insert(record.clone()));
        let Some(store) = self.inner.deps.mirror_title_store.clone() else {
            return;
        };
        let cap = self.inner.deps.mirror_title_cap;
        if let Err(err) = store.put(&record, cap).await {
            eprintln!("[kax] remembering the title of {session_id} failed ({err})");
        }
    }

    // ------------------------------------------------------------- take-over

    /// How a session that is not writable becomes writable — **two different operations**.
    ///
    /// - **`occupied`** — a process KAX does not manage is executing it. Stop that process, then
    ///   awaken the conversation here. It ends a process.
    /// - **`alive`, lease held by somebody else** — nothing is stopped and nothing restarts: the
    ///   **right to write** transfers, which the turn lease already models. It interrupts a person.
    /// - **`dead`** — nothing to take over. Awaken it, which is what typing into it would have done.
    pub(crate) async fn takeover(&self, command: &SessionTakeover, ctx: &ReplyContext) {
        let session_id = command.session_id.clone();
        enum Route {
            Done,
            Lease,
            Awaken,
            StopAndAwaken,
        }
        let route = self.inner.with_state(|state| {
            if !state.summaries.contains_key(&session_id) {
                state.emit_error(&session_id, &format!("unknown session {session_id}"), None);
                return Route::Done;
            }
            // **The same identity `take_lease` records** — issue #148's S4. The TypeScript
            // role-checked `identity_of(ctx)` and leased `identity_of(ctx, command.userId)`, so on a
            // socket that never sent `client.hello` the caller was authorised as `anon-<conn>` and
            // the lease was then recorded under whatever `userId` they typed into the payload —
            // authorising one person and recording another. `input` and `decision` already pass the
            // asserted id to both, and that is the convention `identity_of` documents: the asserted
            // field is the fallback for a connection with no `client.hello`, and it never applies
            // over the relay, which stamps `ctx.identity` over anything the sender claimed.
            let who = identity_of(ctx, Some(&command.user_id));
            if state.refuse_observer(ctx, &session_id, &who.user_id, None) {
                return Route::Done;
            }
            if state.provider_suspended(&session_id) {
                state.reply_error(
                    ctx,
                    &session_id,
                    "this session is suspended; use session.resume",
                    Some(&command.client_msg_id),
                );
                return Route::Done;
            }
            match state.state_of(&session_id) {
                SessionState::Alive => Route::Lease,
                SessionState::Dead => Route::Awaken,
                SessionState::Occupied => Route::StopAndAwaken,
            }
        });
        match route {
            Route::Done => {}
            Route::Lease => self.take_lease(command, ctx),
            Route::Awaken => self.awaken(&session_id, ctx, None).await,
            Route::StopAndAwaken => {
                // One stop per session at a time, claimed under the state lock and held through
                // the awaken that follows, so "one at a time" covers the whole take-over. Released
                // by `Drop`, so a panic in a probe or a cancelled handler cannot leave the session
                // refusing every later take-over as `stopInProgress`.
                let Some(_claim) = StopClaim::take(&self.inner, &session_id) else {
                    self.inner.with_state(|state| {
                        state.reply_takeover_refusal(
                            ctx,
                            &session_id,
                            "take-over refused: this session's process is already being stopped",
                            Some("stopInProgress"),
                            &command.client_msg_id,
                        );
                    });
                    return;
                };
                if self.stop_occupant(command, ctx).await {
                    self.awaken(&session_id, ctx, None).await;
                }
            }
        }
    }
}

/// A session's claim on `State::stopping`, released when dropped. See `takeover`.
pub(crate) struct StopClaim {
    inner: Arc<crate::manager::Inner>,
    session_id: String,
}

impl StopClaim {
    /// The claim, or `None` when another take-over of this session already holds it.
    pub(crate) fn take(inner: &Arc<crate::manager::Inner>, session_id: &str) -> Option<Self> {
        inner
            .with_state(|state| {
                let taken = state.stopping.insert(session_id.to_string());
                if taken {
                    state.invalidate_input(session_id);
                }
                taken
            })
            .then(|| Self {
                inner: Arc::clone(inner),
                session_id: session_id.to_string(),
            })
    }
}

impl Drop for StopClaim {
    fn drop(&mut self) {
        self.inner
            .with_state(|state| state.stopping.remove(&self.session_id));
    }
}

impl SessionManager {
    /// §5(a): take the write lease from whoever holds it. Nothing is stopped.
    ///
    /// `acquire_turn` refuses to steal, and that refusal is right for an ordinary acquire — the whole
    /// value of an advisory lease is that it is not silently reassignable. Take-over is the
    /// deliberate override, and it stays deliberate in three ways: an **unexpired** lease is refused
    /// without `force`, the refusal **names the holder** so a client can ask about a person rather
    /// than about a session, and the resulting `turn` carries `takenFrom` so the person who lost it
    /// is told at the moment it happens instead of noticing a name change in a status line.
    fn take_lease(&self, command: &SessionTakeover, ctx: &ReplyContext) {
        self.inner.with_state(|state| {
            let who = identity_of(ctx, Some(&command.user_id));
            let existing = state
                .turns
                .get(&command.session_id)
                .map(|t| (t.holder.clone(), t.expires_at.clone()));
            let Some((holder, expires_at)) = existing else {
                state.arm_turn(&command.session_id, who, &ctx.connection_id);
                state.emit_turn(&command.session_id, None);
                return;
            };
            if holder.user_id == who.user_id {
                // Already this caller's. Arm it and say so; there is nothing to take.
                state.arm_turn(&command.session_id, who, &ctx.connection_id);
                state.emit_turn(&command.session_id, None);
                return;
            }
            let now = crate::session::parse_ms(&state.now());
            let expired = match (crate::session::parse_ms(&expires_at), now) {
                (Some(expiry), Some(now)) => expiry <= now,
                // An unparseable stamp is not evidence the lease lapsed; treat it as live, which
                // keeps `force` required rather than accidentally optional.
                _ => false,
            };
            if !expired && !command.force {
                let message = format!(
                    "{} is writing to this session and their turn has not expired; taking it will \
                     interrupt them mid-message",
                    holder.name
                );
                state.reply_error(ctx, &command.session_id, &message, None);
                return;
            }
            state.arm_turn(&command.session_id, who, &ctx.connection_id);
            state.emit_turn(&command.session_id, Some(holder));
        });
    }

    /// §5(b): stop the process occupying this conversation. `true` when it stopped.
    ///
    /// The stop is not a kill. It asks, it **waits** — a CLI mid-write has to finish its line or the
    /// transcript is truncated — and **if the process will not stop it refuses**, saying
    /// `stopFailed` when a forced stop could end it. `force` does not override this: it exists for
    /// interrupting a person. `kill` does - it is the second, separately confirmed request a client
    /// sends after that refusal, once the person has been warned the process ends mid-write.
    async fn stop_occupant(&self, command: &SessionTakeover, ctx: &ReplyContext) -> bool {
        let session_id = command.session_id.as_str();
        let target = self.inner.with_state(|state| {
            let vendor = state.summaries.get(session_id).map(|s| s.vendor);
            let occupant = state.occupant_of(session_id);
            // The vendor's own id for this conversation - what the probe was asked with, and what
            // it needs back to confirm the pid still holds *this* thread before signalling it.
            let native_id = state.native_id_of(session_id);
            match (vendor, occupant) {
                (Some(vendor), Some(occupant)) => Some((vendor, native_id, occupant)),
                _ => None,
            }
        });
        // Reaching here means a signal was *found* — `occupied` is only ever derived from one.
        let Some((vendor, native_id, occupant)) = target else {
            return true;
        };
        let Some(probe) = self.inner.deps.liveness.clone() else {
            self.inner.with_state(|state| {
                state.reply_takeover_refusal(
                    ctx,
                    session_id,
                    "this daemon cannot stop the process running this session",
                    None,
                    &command.client_msg_id,
                );
            });
            return false;
        };
        if let Some(refusal) = probe.stop(vendor, &native_id, occupant, command.kill).await {
            self.inner.with_state(|state| {
                state.reply_takeover_refusal(
                    ctx,
                    session_id,
                    &format!("take-over refused: {}", refusal.message),
                    refusal.forceable.then_some("stopFailed"),
                    &command.client_msg_id,
                );
            });
            return false;
        }
        true
    }

    // --------------------------------------------- the gate on the gate

    /// `session.setPermissionMode` — the only command in this daemon that **widens what an agent
    /// may do without being asked**, which is why it is four refusals before it is a rebind.
    ///
    /// The rebind itself is ordinary: a T0 target carrying nothing but the mode, through the same
    /// machinery `session.setModel` uses, so the binding, the summary and `binding_changed` all
    /// move together and every window learns the gate moved. What is specific to this command is
    /// what happens *before* that:
    ///
    /// 1. **An occupied conversation is refused**, for `decision`'s reason: a conversation
    ///    something outside KAX is executing has no gate of ours to configure.
    /// 2. **An observer is refused.** Somebody who may not answer a permission prompt may not
    ///    switch the prompt off either — that would be the read-only role's one route to a write.
    /// 3. **`bypass` is the owner's alone.** A collaborator can already answer every prompt one at
    ///    a time, so this is not about capability; it is that "stop asking anybody, including after
    ///    I close this window" is a decision about the session rather than about one tool call, and
    ///    the session has exactly one owner (`ops.rs` sets the spawner). Narrowing (`plan`) and
    ///    restoring (`ask`) are not gated this way: a mode that asks *more* needs no privilege.
    /// 4. **A mode this vendor cannot be put in is refused with the reason**, rather than recorded
    ///    and quietly ignored. `permission_mode_supported` is the same predicate the client
    ///    disables the row with, so a refusal here means a client got it wrong — not a user.
    pub(crate) async fn set_permission_mode(
        &self,
        command: SessionSetPermissionMode,
        ctx: &ReplyContext,
    ) {
        let who = identity_of(ctx, Some(&command.user_id));
        let refused = self.inner.with_state(|state| {
            /*
              Occupied is **broadcast** while the refusals below **reply**, which is `decision`'s
              split and is deliberate rather than inherited: "something outside KAX is running
              this conversation" is a fact about the session that every viewer's controls depend on,
              and the four below are answers to the one person who asked. Nothing is left waiting
              either way -- this command carries no `requestId` and has no correlated reply, so the
              client's own send-failure notice is what covers a message that never landed. (Raised
              by an independent review, which read the pair as an inconsistency.)
            */
            if state.state_of(&command.session_id) == SessionState::Occupied {
                let message = state.occupied_refusal(&command.session_id);
                state.emit_error(&command.session_id, &message, None);
                return true;
            }
            let Some(summary) = state.summaries.get(&command.session_id) else {
                state.reply_error(
                    ctx,
                    &command.session_id,
                    &format!("unknown session {}", command.session_id),
                    None,
                );
                return true;
            };
            let vendor = summary.vendor;
            if state.refuse_observer(ctx, &command.session_id, &who.user_id, None) {
                return true;
            }
            // `Auto` as well as `Bypass`: both take a person out of approvals (the vendor's reviewer
            // decides first), and only the owner may make that choice for everybody.
            if permission_mode_owner_only(&command.mode)
                && state.effective_role(&command.session_id, &who.user_id) != Role::Owner
            {
                state.reply_error(
                    ctx,
                    &command.session_id,
                    "only this conversation's owner may switch approvals off for everybody. You                      can still answer each request as it arrives.",
                    None,
                );
                return true;
            }
            if let Some(refusal) = permission_mode_refusal(vendor, &command.mode) {
                state.reply_error(ctx, &command.session_id, &refusal, None);
                return true;
            }
            /*
              **Whose decision this is is not written here**, and an independent review is why.

              It used to be, before the rebind was enqueued, on the argument that the name alone
              grants nothing. True, and not enough: the *removal* half ran early too, so a
              transition away from `bypass` that the rebind then refused left the binding permissive
              and the gate asking. It is now committed with the binding —
              `State::note_permission_mode_actor`, called from the three places a binding moves — so
              the mode and its owner cannot disagree.
            */
            false
        });
        if refused {
            return;
        }
        let to = RebindTarget {
            permission_mode: Some(command.mode.clone()),
            vendor: None,
            mode: None,
            profile_id: None,
            model: None,
            endpoint: None,
            mcp_servers: None,
            cols: None,
            rows: None,
            // A gate change is T0 by construction — see `rebind_tier`. Nothing here restarts.
            restart: None,
        };
        self.enqueue_rebind(&command.session_id, to, RebindTier::T0, false, ctx)
            .await;
    }

    // ------------------------------------------------------------- decisions

    pub(crate) fn decision(&self, command: &PermissionDecision, ctx: &ReplyContext) {
        self.inner.with_state(|state| {
            // State first: a conversation somebody else is executing cannot have its prompts answered
            // here, whether or not its tailer is materialised. A `dead` one has no pending request,
            // so it falls through to the `unknown session` path rather than being special-cased.
            if state.state_of(&command.session_id) == SessionState::Occupied {
                let message = state.occupied_refusal(&command.session_id);
                state.emit_error(&command.session_id, &message, None);
                return;
            }
            let Some(session) = state.sessions.get(&command.session_id) else {
                state.emit_error(
                    &command.session_id,
                    &format!("unknown session {}", command.session_id),
                    None,
                );
                return;
            };
            let can_scope = session.can_scope_approvals(&command.request_id);
            let who = identity_of(ctx, Some(&command.user_id));
            if state.refuse_observer(ctx, &command.session_id, &who.user_id, None) {
                return;
            }
            // "Don't ask again for this session", from an agent that will ask again.
            //
            // **Refused, not downgraded.** Silently recording `once` would answer the tool call while
            // discarding half of what the caller asked for, and the caller would find out by being
            // asked again; refusing costs them one resend and tells them exactly why.
            //
            // **Only for a request that is actually open**, and that condition is not a detail. Told
            // to resend, a caller whose id was withdrawn, expired or already decided would resend and
            // be refused again for the real reason — so this message would have sent them somewhere
            // that does not exist.
            if command.scope == PermissionDecisionScope::Session
                && state.is_pending(&command.session_id, &command.request_id)
                && !can_scope
            {
                state.reply_error(
                    ctx,
                    &command.session_id,
                    "this session's agent cannot persist an approval rule, so scope \"session\" \
                     would be recorded as a standing decision it will not honour — it would ask \
                     again on the next tool call. Resend with scope \"once\".",
                    None,
                );
                return;
            }
            let resolved = state.resolve_decision(
                &command.session_id,
                &command.request_id,
                command.decision,
                command.scope,
                who,
                ctx.local,
            );
            if resolved {
                return;
            }
            // It was refused. A repeat of an already-decided id stays silent — that is the idempotent
            // double-click, and the caller already saw the `approval_resolved` it is repeating. An id
            // that was *never* outstanding is a different thing entirely and has to say so, or a
            // client with a stale `requestId` watches its decision vanish with no explanation.
            if !state.is_resolved(&command.session_id, &command.request_id) {
                let message = format!(
                    "no permission request {} is awaiting a decision",
                    command.request_id
                );
                state.reply_error(ctx, &command.session_id, &message, None);
            }
        });
    }

    /// Answer — or deliberately skip — a pending `agent_question`.
    ///
    /// # Why this is not `decision` with a payload
    ///
    /// **The turn lease is not required, and that is a deliberate second authorization rule.** An
    /// approval decides what *runs*, so it needs the lease that says who is driving. A question
    /// decides what the agent *chooses*, and in a shared session a writable colleague watching a
    /// question sit unanswered is a worse outcome than a bystander answering one. Written as its
    /// own check rather than a flag on a shared helper: a shared helper with a mode parameter is
    /// how two rules end up looking like one rule with a bug.
    ///
    /// An observer is still refused — `refuse_observer` is the same gate approvals use, because
    /// "may not write to this session" means the same thing for both.
    pub(crate) async fn answer_question(
        &self,
        command: &kax_protocol::generated::QuestionAnswer,
        ctx: &ReplyContext,
    ) {
        self.inner.with_state(|state| {
            // Same order as `decision`: a conversation somebody else is executing cannot have its
            // questions answered here, and an unknown session says so rather than failing silently.
            if state.state_of(&command.session_id) == SessionState::Occupied {
                let message = state.occupied_refusal(&command.session_id);
                state.emit_error(&command.session_id, &message, None);
                return;
            }
            if !state.sessions.contains_key(&command.session_id) {
                state.emit_error(
                    &command.session_id,
                    &format!("unknown session {}", command.session_id),
                    None,
                );
                return;
            }
            let who = identity_of(ctx, Some(&command.user_id));
            if state.refuse_observer(ctx, &command.session_id, &who.user_id, None) {
                return;
            }
            let answered =
                command.outcome == kax_protocol::generated::QuestionAnswerOutcome::Answered;
            let answers: Vec<AnswerItem> = command
                .answers
                .iter()
                .map(|item| AnswerItem {
                    question_id: item.question_id.clone(),
                    option_ids: item.option_ids.clone(),
                    other: item.other.clone(),
                })
                .collect();
            let notes = command.notes.clone();

            // Validated against what the ask actually offered, **before** the claim: a refusal must
            // leave the question answerable, and claiming it first would retire an id on an answer
            // that was never delivered.
            let shape = state
                .asked_questions
                .get(&command.session_id)
                .and_then(|asked| asked.get(&command.request_id))
                .cloned();
            match shape {
                Some(shape) => {
                    if let Some(why) = shape.refuse(answered, &answers, notes.as_deref()) {
                        state.reply_error(
                            ctx,
                            &command.session_id,
                            &format!("this answer does not fit the question asked: {why}"),
                            None,
                        );
                        return;
                    }
                }
                // **No shape, so no answer.** Either the id is not a question at all — a
                // `permission_request`, which `permission.decision` answers — or it has already
                // been retired. Guessing would send an unvalidated answer to a vendor.
                None => {
                    state.reply_error(
                        ctx,
                        &command.session_id,
                        &format!(
                            "no question {} is awaiting an answer (a permission request is \
                             answered with permission.decision)",
                            command.request_id
                        ),
                        None,
                    );
                    return;
                }
            }

            if state.resolve_question(
                &command.session_id,
                &command.request_id,
                answered,
                answers,
                notes,
                who,
                ctx.local,
            ) {
                return;
            }
            // Refused by the claim. A repeat of an already-answered id stays silent — that is the
            // idempotent double-click, and the caller already saw the `question_answered` it is
            // repeating. Anything else has to say so, or a second answerer watches theirs vanish.
            if !state.is_resolved(&command.session_id, &command.request_id) {
                let message = format!("no question {} is awaiting an answer", command.request_id);
                state.reply_error(ctx, &command.session_id, &message, None);
            }
        });
    }

    // -------------------------------------------------------------- teardown

    /// Retire a session: stop its agent, then drop everything derived from it.
    pub async fn stop(&self, session_id: &str) {
        let _ = self.stop_checked(session_id).await;
    }

    /// Retire only after the adapter confirms shutdown. On failure custody remains in `closing`
    /// and repeated calls refuse settlement; a missing roster row is never shutdown evidence.
    ///
    /// # Errors
    /// A failed native stop or another stop whose settlement is still uncertain.
    pub async fn stop_checked(&self, session_id: &str) -> Result<(), String> {
        if self.inner.with_state(|state| {
            state.closing.contains_key(session_id) || state.uncertain_stops.contains(session_id)
        }) {
            return Err("Native stop is already pending or its completion is uncertain.".into());
        }
        // A rebind in flight owns this session's agent; retiring it underneath would leave the
        // replacement running with no summary. It aborts itself once this returns — the generation
        // check in `rebind_t1` is what notices. Skipped when *this* call came from inside the
        // rebind's own failure path, which `settle_rebind` decides.
        self.settle_rebind(session_id).await;
        // Read while the `Session` still exists — a vendor whose native id arrives late (Codex)
        // learns it only from the live agent, and the final capture pass runs after that agent is
        // gone. The *use* of it is below, after the process has stopped.
        let native_id = self.inner.with_state(|state| {
            let late = state
                .sessions
                .get(session_id)
                .and_then(Session::vendor_session_id);
            let live = state.conversation_of.get_mut(session_id)?;
            if live.native_session_id.is_none() {
                live.native_session_id = late;
            }
            live.native_session_id.clone()
        });
        let taken = self.inner.with_state(|state| {
            let deferred = match state.deferred_mirrors.remove(session_id) {
                Some(mirror) => {
                    state.raise_seq_floor(session_id, mirror.start_seq);
                    true
                }
                None => false,
            };
            // A conversation that has neither a session nor a deferred mirror still has a summary
            // that must be retired. Returning early there left it unreachable forever.
            if !state.sessions.contains_key(session_id)
                && !deferred
                && !state.summaries.contains_key(session_id)
            {
                return None;
            }
            state.live_mirrors.remove(session_id);
            state.invalidate_input(session_id);
            let session = state.sessions.remove(session_id);
            if let Some(session) = session {
                let handle = (Arc::clone(&session.agent), session.epoch);
                // Parked, not dropped: `finish_session` runs on the pump task and emits the
                // withdrawals and the ended lifecycle against this object.
                state.closing.insert(session_id.to_string(), session);
                // Settled here, while the object that owns the stream is the one just parked, and
                // **before** the withdrawals `finish_session` will add: a client learns the work
                // stopped and then that the questions it was holding went with it. The reducer
                // empties the pending set on a settle, so those withdrawals classify as `Ignore`
                // and add no second edge.
                state.note_operation(session_id, LifecycleOperation::Stop);
                return Some(Some(handle));
            }
            Some(None)
        });
        let Some(handle) = taken else {
            return self
                .unconfirmed_native_writer(session_id)
                .map_or(Ok(()), Err);
        };
        if let Some((agent, epoch)) = handle {
            self.inner.with_state(|state| {
                state.uncertain_stops.insert(session_id.into());
            });
            agent
                .stop()
                .await
                .map_err(|error| format!("Native stop failed; custody was retained: {error}"))?;
            self.confirm_native_exit(&agent).await?;
            self.inner.await_pump(session_id, epoch).await;
            self.inner.with_state(|state| {
                state.uncertain_stops.remove(session_id);
            });
        } else {
            // A never-materialised mirror has no agent to stop, but its summary must still be
            // retired — otherwise the roster keeps a phantom.
            self.inner.with_state(|state| {
                if let Some(summary) = state.summaries.get_mut(session_id) {
                    summary.status = SessionStatus::Ended;
                    state.emit_lifecycle(session_id, SessionLifecycleChange::Ended, None);
                }
            });
        }
        // **After** the process has stopped, which is a divergence from the TypeScript: it retires
        // the PTY first, because there `retirePty` also disposes the terminal *bridge* and that has
        // to happen before the lifecycle broadcast. There is no bridge here, so the only thing left
        // in it is the durable row — and deleting that while the process is still running opens a
        // window in which a daemon that dies has surrendered invariant I1 for a CLI that is still
        // writing. The row's whole purpose is to survive exactly that.
        // The bridge goes with the row. `finish_session` already disposed it if the pump ended on
        // its own; this covers the paths with no pump — a never-materialised mirror, and a session
        // whose agent had already exited.
        //
        // **Usually a no-op since issue #248, and still required.** Where there was a pump, it has
        // retired the terminal itself (before signalling `pump_finished`, which `await_pump` above
        // waited on), so `pty_sessions` is already empty here and `retire_pty` returns immediately.
        // The two paths with no pump are why this stays: nothing else would ever clear their row.
        self.inner.dispose_pty_bridge(session_id);
        self.retire_pty(session_id, native_id.as_deref()).await;
        // Also after the agent is gone, so the final pass copies whatever it flushed on the way out
        // — and *before* the conversation row is deleted, because that row is what the pass reads to
        // know which conversation and which native id it is copying.
        self.stop_capture(session_id).await;
        let conversation_id = self.inner.with_state(|state| {
            state
                .conversation_of
                .get(session_id)
                .map(|c| c.conversation_id.clone())
        });
        if let Some(conversation_id) = conversation_id {
            self.close_binding_for(&conversation_id, session_id).await;
        }
        self.finalize_archiver(session_id).await;
        self.inner.with_state(|state| {
            state.remember_seq(session_id);
            state.closing.remove(session_id);
            state.summaries.remove(session_id);
            state.conversation_of.remove(session_id);
            state.session_bindings.remove(session_id);
            state.mirror_resume_ids.remove(session_id);
            // The derived axes go with the summary they described. `origins` in particular: leaving
            // "spawned" behind would make a later rediscovery of the same transcript read `alive` on
            // the strength of a session that has ended.
            state.origins.remove(session_id);
            state.tracked_sessions.remove(session_id);
            state.last_broadcast_state.remove(session_id);
            state.resolved.remove(session_id);
            state.pending_requests.remove(session_id);
            // The name behind an automatic answer goes with the session it answered for. It grants
            // nothing on its own, but a map keyed by session id that nothing ever removes from is a
            // leak -- and an id can be reused (a fork, an awakening), which is the case where a
            // leftover name would be a person credited with a decision in a conversation they had
            // no part in.
            state.permission_mode_by.remove(session_id);
            let keys: Vec<String> = state
                .escalations
                .iter()
                .filter(|(_, pending)| pending.session_id == session_id)
                .map(|(key, _)| key.clone())
                .collect();
            for key in keys {
                if let Some(pending) = state.escalations.remove(&key) {
                    (pending.cancel_timer)();
                }
            }
            state.roles.remove(session_id);
            state.clear_peer_state(session_id);
            if let Some(lease) = state.turns.remove(session_id) {
                (lease.cancel)();
            }
        });
        Ok(())
    }

    /// The sessions this daemon is **executing** for `vendor` right now: running, and a binding of
    /// ours rather than a discovered conversation whose process belongs to a terminal. The set
    /// [`Self::stop_vendor`] stops, counted for the confirmation that precedes it.
    #[must_use]
    pub fn executing_for(&self, vendor: Vendor) -> Vec<String> {
        self.inner.with_state(|state| {
            state
                .summaries
                .values()
                .filter(|s| {
                    s.vendor == vendor
                        && s.status == SessionStatus::Running
                        && state.executes(&s.session_id)
                })
                .map(|s| s.session_id.clone())
                .collect()
        })
    }

    /// Mark `vendor`'s CLI as being updated, so no conversation of it is awakened until
    /// [`Self::end_vendor_update`]. Taken by the update **before** [`Self::stop_sessions`] and
    /// released after the update command has exited, which is the whole window in which a resumed
    /// chat would start the old binary. See `State::vendors_updating`.
    pub fn begin_vendor_update(&self, vendor: Vendor) {
        self.inner.with_state(|state| {
            state.vendors_updating.insert(vendor);
        });
    }

    /// Release [`Self::begin_vendor_update`].
    pub fn end_vendor_update(&self, vendor: Vendor) {
        self.inner.with_state(|state| {
            state.vendors_updating.remove(&vendor);
        });
    }

    /// End the agent of those of `ids` this daemon is still executing for `vendor`, and leave each
    /// conversation **resting** rather than retired. A session started since `ids` was read is not
    /// among them and keeps running. Returns how many were ended.
    ///
    /// # Why not [`Self::stop`] (#1371)
    ///
    /// This is what a CLI update calls, and the update's whole point is that the conversation
    /// carries on under the new build. `stop` retires a session: it drops the summary, the
    /// conversation row and the binding, so the id the reader's open pane still holds stops meaning
    /// anything to this daemon. Every message typed into that pane afterwards was refused with
    /// `unknown session <id>` -- forever, because nothing would ever make the id known again (a
    /// Codex rollout is rediscovered under its thread id, not under KAX's). The reader's only way
    /// out was a new conversation.
    ///
    /// Ending only the agent leaves the conversation exactly where a CLI that exited on its own
    /// leaves it: on the roster, `dead`, its native id recorded. The next message awakens it -- a
    /// resume at the same id, so one entry and one history -- and that resume starts the CLI the
    /// update has just installed.
    pub async fn stop_sessions(&self, vendor: Vendor, ids: &[String]) -> Result<usize, String> {
        let current = self.executing_for(vendor);
        let mut stopped = 0;
        for id in current.iter().filter(|id| ids.contains(id)) {
            self.end_agent(id).await?;
            stopped += 1;
        }
        Ok(stopped)
    }

    /// Stop a session's agent and wait for its pump to record the end, **keeping** the
    /// conversation: summary, conversation row and binding all stay, so it reads `dead` and the
    /// next message awakens it. The teardown a CLI exiting on its own gets, caused deliberately.
    /// See [`Self::stop_sessions`] for why that, and not [`Self::stop`], is what an update needs.
    pub(crate) async fn end_agent(&self, session_id: &str) -> Result<(), String> {
        // A rebind in flight owns this session's agent, exactly as in `stop`.
        self.settle_rebind(session_id).await;
        let handle = self.inner.with_state(|state| {
            let session = state.sessions.get(session_id)?;
            let handle = (Arc::clone(&session.agent), session.epoch);
            // The turn in flight is settled by the operation that ended it, as a person's Stop
            // settles it, so a client sees the work stop before it sees the session end.
            state.note_operation(session_id, LifecycleOperation::Stop);
            Some(handle)
        });
        let Some((agent, epoch)) = handle else {
            return Ok(());
        };
        if let Err(error) = agent.stop().await {
            self.inner.with_state(|state| {
                state.uncertain_stops.insert(session_id.into());
            });
            return Err(format!("Native stop failed; custody was retained: {error}"));
        }
        if let Err(error) = self.confirm_native_exit(&agent).await {
            self.inner.with_state(|state| {
                state.uncertain_stops.insert(session_id.into());
            });
            return Err(format!(
                "Native exit could not be confirmed; custody was retained: {error}"
            ));
        }
        // The pump's `finish_session` marks the summary ended, withdraws the questions the agent
        // held, records a late native id (Codex) and retires the terminal row. Awaited, so the
        // caller's next step -- the update command replacing the binary -- finds the process gone.
        self.inner.await_pump(session_id, epoch).await;
        Ok(())
    }

    /// A rewind reads final recovery only after the vendor and its pump have both stopped.
    /// A failed or stuck stop leaves the durable source barrier in place.
    pub(crate) async fn end_agent_checked(&self, session_id: &str) -> Result<(), String> {
        self.settle_rebind(session_id).await;
        let handle = self.inner.with_state(|state| {
            state.sessions.get(session_id).map(|session| {
                let ended = state.summaries.get(session_id).is_some_and(|summary| {
                    summary.status != kax_protocol::generated::SessionStatus::Running
                });
                (Arc::clone(&session.agent), session.epoch, ended)
            })
        });
        let Some((agent, epoch, ended)) = handle else {
            return Ok(());
        };
        let bound = std::time::Duration::from_secs(20);
        // A Reserved retry after a failed final read still finds the ended agent object. Its
        // terminal pump already recorded the end; do not invoke vendor stop a second time.
        if !ended {
            let stopped = tokio::time::timeout(bound, agent.stop())
                .await
                .map_err(|_| {
                    "the agent did not stop in time; the source remains suspended".to_owned()
                })
                .and_then(|result| {
                    result.map_err(|error| {
                        format!(
                            "the agent could not be stopped: {error}; the source remains suspended"
                        )
                    })
                });
            if let Err(error) = stopped {
                // The agent can exit naturally while stop is in flight. Its terminal event is
                // stronger evidence than a closed transport's refusal, for this same epoch only.
                let ended_during_stop = self.inner.with_state(|state| {
                    state
                        .sessions
                        .get(session_id)
                        .is_some_and(|session| session.epoch == epoch)
                        && state.summaries.get(session_id).is_some_and(|summary| {
                            summary.status != kax_protocol::generated::SessionStatus::Running
                        })
                });
                if !ended_during_stop {
                    return Err(error);
                }
            }
            self.inner
                .with_state(|state| state.note_operation(session_id, LifecycleOperation::Stop));
        }
        tokio::time::timeout(bound, self.inner.await_pump(session_id, epoch))
            .await
            .map_err(|_| {
                "the agent's final transcript did not settle in time; the source remains suspended"
                    .to_owned()
            })?;
        Ok(())
    }

    /// Tear down every session. Sets `stopping_all` **before** awaiting anything, so work queued
    /// behind this sees it and declines to start an agent that would outlive the daemon.
    pub async fn stop_all(&self) {
        let (ids, rebinding) = self.inner.with_state(|state| {
            state.stopping_all = true;
            let mut ids = state.sessions.keys();
            for id in state.summaries.keys() {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            let rebinding: Vec<String> = state.rebind_gates.keys().cloned().collect();
            (ids, rebinding)
        });
        // `stopping_all` is set above, *before* awaiting anything, so a rebind queued behind one of
        // these gates sees it and declines to start an agent that would outlive the daemon. A gate
        // can name a session with no summary left, so this is a separate list rather than a subset.
        for id in rebinding {
            self.settle_rebind_all(&id).await;
        }
        // Timers off and keys forgotten *before* the per-session teardown: a daemon going down does
        // not get to wait for the relay, and `stop` below would otherwise round-trip a `finalize`
        // per session. The keys go with them, because a key that outlives its daemon is a key a
        // resumed session could reuse an epoch under.
        self.stop_archivers_for_shutdown();
        for id in ids {
            self.stop(&id).await;
        }
        // Every attribution remembered before shutdown reaches the table before the daemon lets go,
        // or the next boot's one read misses it (#1133).
        self.drain_turn_attributions().await;
        self.inner.with_state(|state| {
            state.summaries.clear();
            state.deferred_mirrors.clear();
            state.live_mirrors.clear();
            state.session_bindings.clear();
            for (_, lease) in state.turns.drain() {
                (lease.cancel)();
            }
            for (_, pending) in state.escalations.drain() {
                (pending.cancel_timer)();
            }
            state.resolved.clear();
            state.spawn_requests.clear();
            state.pending_requests.clear();
            state.roles.clear();
            state.connections.clear();
            state.conversation_of.clear();
            state.rebind_gates.clear();
            state.rebind_waiters.clear();
            state.rebind_active.clear();
        });
    }
}

use crate::session::{QueuedMessage, Session};

/// The id a spawn naming no adapter would have resolved to, for the refusal that says so.
///
/// The registry's own table, not a copy of it. A hint naming an id the registry would never have
/// picked sends the reader to install the wrong thing — and with `gemini`'s default being an ACP
/// driver rather than an `sdk` one, the two tables no longer even agree by coincidence.
fn default_id_hint(vendor: Vendor) -> &'static str {
    crate::registry::default_adapter_id(vendor)
}

/// Why a turn's `pluginOrigin` is refused, or `None` when it is what the schema says it is (#1117).
///
/// The generated type carries every field as a bare `String`, because the codegen deliberately
/// drops `pattern` and `maxLength`; so a multi-megabyte `pluginId` decodes, is copied into the
/// `user_message`, and is charged against the session's replay ring — one such turn evicts every
/// other event a late attacher would have been replayed. Held to the Zod schema here, before
/// anything is logged. The message never repeats the value: it is the attacker's choice of size.
/// The attribution keys a queued message's `user_message` carries — the same payload
/// `State::emit_queued` writes for it — as [`kax_daemon_support::turn_attribution::attribution_of`]
/// renders them.
fn queued_attribution(message: &QueuedMessage) -> Option<String> {
    kax_daemon_support::turn_attribution::attribution_of(&crate::automation::user_message_author(
        &message.user_id,
        &message.name,
        &message.text,
        message.plugin_origin.as_ref(),
        None,
        message.reply_command_run_id.as_deref(),
    ))
}

fn plugin_origin_refusal(
    origin: &kax_protocol::generated::PluginTurnOrigin,
) -> Option<&'static str> {
    if !kax_protocol::plugin_roster::is_plugin_id(&origin.plugin_id) {
        return Some("this message names a plugin whose id is not a plugin id, so it was not sent");
    }
    // `PluginContributionId` is `min(1).max(128)` and `name` is `min(1).max(200)`, counted the way
    // zod counts a string's length: in UTF-16 code units. No unit takes more than three UTF-8 bytes,
    // so a longer string is refused without walking the megabytes this guard exists for.
    let within = |text: &str, max: usize| {
        text.len() <= 3 * max && (1..=max).contains(&text.encode_utf16().count())
    };
    if origin
        .contribution_id
        .as_deref()
        .is_some_and(|id| !within(id, 128))
    {
        return Some(
            "this message names a plugin contribution that is too long, so it was not sent",
        );
    }
    if origin
        .name
        .as_deref()
        .is_some_and(|name| !within(name, 200))
    {
        return Some("this message names a plugin whose name is too long, so it was not sent");
    }
    None
}

fn mode_name(mode: SessionMode) -> &'static str {
    match mode {
        SessionMode::Sdk => "sdk",
        SessionMode::Pty => "pty",
        SessionMode::Acp => "acp",
    }
}

/// How much an interrupt stops.
///
/// A Claude session declares `perTaskStopAffordance` (recorded in `kax-claude-sdk/src/tasks.rs`,
/// deleted in #1182), so its interrupt aborts the turn and **spares background subagents**. That is
/// what a queue flush and a model rebind want — neither is a person asking for the agents to die —
/// and it is not what the Stop button means, so the one command a person sends to stop the session
/// says so explicitly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StopScope {
    /// The turn in flight only: `session.queue.flush`, the T0 rebind.
    Turn,
    /// The turn and every subagent and workflow: `session.interrupt`.
    Everything,
}

/// `ModelEffort`'s pattern, `^[a-z][a-z0-9_-]{0,31}$`: the generated Rust type is a bare `String`,
/// so the daemon checks the shape before a level is handed to a vendor.
fn is_effort_word(word: &str) -> bool {
    let mut chars = word.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && word.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

#[cfg(test)]
mod plugin_origin_refusal_tests {
    use super::plugin_origin_refusal;
    use kax_protocol::generated::PluginTurnOrigin;

    fn origin(contribution_id: Option<String>, name: Option<String>) -> PluginTurnOrigin {
        PluginTurnOrigin {
            plugin_id: "kax.example".to_string(),
            contribution_id,
            name,
        }
    }

    /// **The limits are zod's, to the unit** (#1117): `min(1)`, `max(n)`, counted in UTF-16 code
    /// units. Each field at empty, at its maximum and one past it, spelled three ways — ASCII (one
    /// unit, one byte), `€` (one unit, three bytes) and `𝄞` (two units, four bytes) — so neither a
    /// byte count nor a `char` count can pass in place of the real one.
    #[test]
    fn each_optional_field_is_held_to_its_exact_schema_bound() {
        for (max, field) in [(128, "contributionId"), (200, "name")] {
            let check = |value: String| {
                let origin = if field == "name" {
                    origin(None, Some(value))
                } else {
                    origin(Some(value), None)
                };
                plugin_origin_refusal(&origin).is_none()
            };
            assert!(!check(String::new()), "{field}: empty is below min(1)");
            assert!(
                check("a".repeat(max)),
                "{field}: {max} ASCII is the maximum"
            );
            assert!(!check("a".repeat(max + 1)), "{field}: one ASCII past it");
            assert!(
                check("€".repeat(max)),
                "{field}: {max} units in three times the bytes"
            );
            assert!(!check("€".repeat(max + 1)), "{field}: one `€` past it");
            assert!(
                check("𝄞".repeat(max / 2)),
                "{field}: a surrogate pair counts twice"
            );
            assert!(
                !check(format!("{}a", "𝄞".repeat(max / 2))),
                "{field}: surrogate pairs at the limit leave no room for one more unit"
            );
        }
        assert!(plugin_origin_refusal(&origin(None, None)).is_none());
    }
}
