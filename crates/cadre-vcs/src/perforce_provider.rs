//! The Perforce provider — `packages/daemon/src/vcs/perforce-provider.ts`.
//!
//! # Pinning: this half of the directory got it right
//!
//! Every parsed command is `p4 -ztag`, which is Perforce's machine-readable form: one
//! `... key value` line per field, records separated by a blank line, keys ASCII and stable
//! across versions and locales. That is the `--porcelain` of `p4`, and the TypeScript uses it
//! consistently. The exception is [`ztag_or_line_count`] and it is a real defect — see below.
//!
//! # This is a faithful port, and deliberately so
//!
//! The defects listed here are **reported, not fixed**, with three exceptions: 1 and 4, both
//! fixed below (see [`LocalChanges`]), and the one noted at [`client_spec`]. There is no depot on
//! this machine (`p4 -ztag info` here times out against an unreachable `P4PORT`), so for the rest
//! a fix could be neither measured nor regression-tested — and every remaining item is a wrong
//! *number*, which a blind fix turns into a wrong *command*. The numbering is kept stable because
//! issues and tests cite it by number. The list, so that whoever has a depot can act on it:
//!
//! 1. ~~**`status` counts only the default changelist.**~~ **Fixed.** `p4 -ztag opened -c default`
//!    ignored files opened in numbered changelists, so a workspace with everything staged in a
//!    numbered CL reported `state: "clean", changedFiles: 0` while `fileStatuses`, which uses
//!    plain `p4 opened`, saw them. Both now read the same rows — see [`LocalChanges`].
//! 2. **`ahead` counts every shelved change on the server, and adds files to changelists.**
//!    `p4 -ztag changes -s shelved` is unfiltered: no `-c <client>`, no `-u <user>`. On a shared
//!    depot `ahead` becomes "how many shelves exist in the company", which is not a per-worktree
//!    number by any reading. The addition is also unit-mismatched — `opened` counts *files* and
//!    `changes -s shelved` counts *changelists*, so three files in one pending CL contribute
//!    three while a shelf of thirty contributes one, and a shelved CL whose files are still open
//!    contributes to both operands. Which unit `ahead` should be in is the decision a depot is
//!    needed to make: "changelists to submit" and "files to send" are both defensible and they
//!    are different numbers.
//! 3. **`behind` counts prose when `p4 sync -n` has nothing to say.**
//!    [`ztag_or_line_count`] falls back to counting non-blank lines when the ztag parse yields
//!    no records, and an up-to-date `p4 sync -n` prints `File(s) up-to-date.` — one non-blank
//!    line — so a fully synced workspace reports `behind: 1`. This is the one place the module
//!    parses unpinned human output, and it is precisely where it is wrong.
//! 4. ~~**`status` misses local edits made outside `p4`.**~~ **Fixed.** `p4 opened` lists files
//!    opened *for* edit; a file changed on disk without `p4 edit` (normal on an `allwrite`
//!    client) appears only in `p4 status`, which `fileStatuses` read and `status` did not. The
//!    provider conformance case "reports clean then dirty status" failed on exactly this — see
//!    `tests/perforce_conformance.rs`, which is the first time that suite had been run against
//!    this provider at all (`perforce-provider.conformance.test.ts` supplied a fixture factory
//!    that throws, behind a `CADRE_LIVE_P4=1` gate that nothing set). [`LocalChanges`] is the fix
//!    and explains what `state` now claims.
//! 5. **Client names collide.** [`client_name`] slugs `//depot/task/foo` and `//depot/task-foo`
//!    to the same `cadre-depot-task-foo`. Two worktrees then share one client spec, and removing
//!    either deletes the other's.
//! 6. **`merge` assumes a client that nothing created.** It runs as `clientName(p.into)` — e.g.
//!    `cadre-depot-dev` for a merge into `//depot/dev` — but a client with that name only exists
//!    if `addWorktree` created a worktree for the *target* stream. Merging a task stream into
//!    the mainline, the ordinary case, names a client that does not exist.
//! 7. **`removeWorktree` reverts `//...`**, which is every file open in that client across the
//!    whole depot, not merely the ones under the worktree being removed.
//! 8. **`fileStatuses` never reports `conflicted`.** `status` takes `WorktreeState::Conflict` from
//!    `p4 -ztag resolve -n`, but [`LocalChanges::entries`] classifies from `action` alone, and no
//!    `p4` action spells "unresolved" — so a conflicted workspace answers `state: "conflict"`
//!    beside a file list that says `modified`. That is the same *shape* as the defect this module
//!    just fixed, and it is left because the fix cannot be verified from here: the two lists would
//!    have to be joined on a path, and the only recorded `p4 -ztag resolve -n` transcript
//!    (`tests/perforce_scripted.rs`) carries `depotFile` while `p4 opened` carries `clientFile`,
//!    so whether a join key even exists is exactly the kind of guess the rest of this list
//!    refuses. It is also the *safe* direction — `state` overstates rather than understates, so
//!    no caller is invited to destroy work — which is why it is defect 8 and not a blocker on the
//!    fix to 1 and 4. Found by review of that fix; it predates it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::{
    FileEntryStatus, FileStatusEntry, VcsCapabilities, VcsHealth, VcsIsolation, WorktreeState,
    WorktreeStatus,
};
use serde_json::Value;

use crate::error::{Result, VcsError};
use crate::p4_run::{in_dir, P4RunOptions, P4Runner, RealP4Runner};
use crate::provider::{
    CreateWorktreeParams, DetectResult, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, VcsProvider,
};
use crate::run::RunResult;

static PERFORCE_CAPABILITIES: VcsCapabilities = VcsCapabilities {
    isolation: VcsIsolation::Workspace,
    branches: true,
    ahead_behind: true,
    merge: true,
    file_status: true,
    stage: true,
    needs_connection: true,
};

/// One `-ztag` record: field name to value, in field order.
///
/// `BTreeMap` rather than a `HashMap` so a failing assertion prints the same field order every
/// time; nothing here depends on the ordering being sorted.
pub type ZtagRecord = BTreeMap<String, String>;

/// Drives `p4`.
#[derive(Clone, Debug)]
pub struct PerforceProvider {
    runner: Arc<dyn P4Runner>,
    /// Overrides the client root used to relativise `p4` paths. The TypeScript takes this in the
    /// constructor and falls back to the worktree path; both are kept.
    client_root: Option<PathBuf>,
}

impl Default for PerforceProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl PerforceProvider {
    #[must_use]
    pub fn new() -> Self {
        Self {
            runner: Arc::new(RealP4Runner),
            client_root: None,
        }
    }

    #[must_use]
    pub fn with_runner(runner: Arc<dyn P4Runner>) -> Self {
        Self {
            runner,
            client_root: None,
        }
    }

    #[must_use]
    pub fn client_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.client_root = Some(root.into());
        self
    }

    async fn p4(&self, args: &[&str], options: &P4RunOptions) -> Result<RunResult> {
        self.runner.run(args, options).await
    }

    /// `p4 -ztag info`'s first record, or `None` when the command failed.
    async fn info(&self, cwd: &Path) -> Result<Option<ZtagRecord>> {
        let result = self.p4(&["-ztag", "info"], &in_dir(cwd)).await?;
        if !result.succeeded() {
            return Ok(None);
        }
        Ok(parse_ztag(&result.stdout).into_iter().next())
    }

    /// Rows from a command whose failure is treated as "no rows" — the TypeScript's
    /// `code === 0 ? parseZtag(...) : []`.
    ///
    /// That conflation is load-bearing rather than sloppy: `p4 resolve -n` exits non-zero with
    /// "no file(s) to resolve", which genuinely means zero rows. It also swallows a real error
    /// from the same command, which is the cost.
    async fn rows_or_empty(&self, args: &[&str], cwd: &Path) -> Result<Vec<ZtagRecord>> {
        let result = self.p4(args, &in_dir(cwd)).await?;
        Ok(if result.succeeded() {
            parse_ztag(&result.stdout)
        } else {
            Vec::new()
        })
    }

    /// Everything locally changed in this client, from the one query pair both `status` and
    /// `file_statuses` are built on.
    async fn local_changes(&self, worktree_path: &Path) -> Result<LocalChanges> {
        Ok(LocalChanges {
            opened: self
                .rows_or_empty(&["-ztag", "opened"], worktree_path)
                .await?,
            reconcile: self
                .rows_or_empty(&["-ztag", "status"], worktree_path)
                .await?,
        })
    }
}

/// The two row sets that together are "what has changed in this workspace".
///
/// # Why this type exists
///
/// Defects 1 and 4 were one defect wearing two hats: `status` asked `p4` a *narrower* question
/// than `file_statuses` did, so the summary could say `clean` about a workspace whose own file
/// list showed a modification. `-c default` hid files opened in a numbered changelist (1) and
/// omitting `p4 status` hid files edited on disk without `p4 edit` (4) — normal on an `allwrite`
/// client, which is most of them. Two views of one workspace disagreeing is bad in general and
/// worse in this direction: `status` is what callers use to decide whether a workspace is safe to
/// act on, and a false `clean` invites an operation that assumes nothing would be lost.
///
/// So the fix is structural rather than arithmetical, and it is the same fix `UNMERGED` is in
/// `git_provider`: **one query pair, read by both**. `changed_files` is exactly the number of
/// entries `file_statuses` would return from the same rows, and `state` is `dirty` exactly when
/// that list is non-empty.
///
/// What that does *not* buy is a shared snapshot. `status` and `file_statuses` are separate trait
/// methods, so each builds its own `LocalChanges` from its own pair of `p4` calls at its own
/// moment — as the git provider runs `git status` twice for the same reason. Two things follow,
/// neither of them the defect above and neither fixable at this layer:
///
/// * a workspace edited *between* the two calls answers about two different moments, which is
///   what "the workspace changed" means and not a contradiction;
/// * the two calls inside one `local_changes` are not atomic either, so a `p4 edit` landing
///   between `opened` and `status` can hide a file from both (reconcile ignores what is open).
///   There is no single `p4` command that reports both sets, so the window cannot be closed here.
///
/// `rows_or_empty`'s treatment of a non-zero exit as "no rows" also survives: a `p4`
/// that fails transiently degrades *towards* clean. That is inherited rather than introduced —
/// `file_statuses` has always read `p4 status` through it — and it degrades both methods
/// identically, so they agree about the wrong answer rather than disagreeing.
///
/// # What `state` claims, and what it costs
///
/// `p4 status` is reconcile's *preview*: it walks the client's files and compares them with the
/// depot, so on a very large workspace it is the slowest thing here. It is called on every
/// `status` anyway, and deliberately:
///
/// * the alternative is a weaker `state` — "clean as far as opened files go, not reconciled" —
///   which the protocol's three-value [`WorktreeState`] cannot express, so it would have to be
///   smuggled into `summary` and would read as `clean` to every caller that switches on `state`;
/// * `WorktreeWatcher::refresh` already calls `file_statuses` beside `status` on every refresh
///   (Perforce advertises `file_status`), so the reconcile walk is *already* on that path. The
///   cost of honesty here is one extra `p4` invocation per refresh, not a new class of work.
///
/// A file changed on disk without `p4 edit` and one properly opened for edit both read as
/// `dirty`, because both mean "acting on this workspace can lose work" and that is the question
/// `state` answers. They are *not* conflated away: `summary` names the two counts separately, and
/// `file_statuses` already distinguishes them by action (an `add` row from `p4 status` is
/// `untracked`, from `p4 opened` it is `added`).
#[derive(Debug)]
struct LocalChanges {
    /// `p4 -ztag opened` — every file open in this client, in **any** changelist.
    opened: Vec<ZtagRecord>,
    /// `p4 -ztag status` — reconcile's preview: changed on disk without `p4`'s knowledge.
    ///
    /// Disjoint from `opened` in practice, since reconcile ignores files that are already open.
    /// Nothing here depends on that: an overlap would inflate both `changed_files` and
    /// `file_statuses` by the same row, which is wrong but not *contradictory*, and the
    /// contradiction is the defect being fixed.
    reconcile: Vec<ZtagRecord>,
}

impl LocalChanges {
    fn is_empty(&self) -> bool {
        self.opened.is_empty() && self.reconcile.is_empty()
    }

    fn len(&self) -> usize {
        self.opened.len() + self.reconcile.len()
    }

    fn entries(&self, root: &Path) -> Vec<FileStatusEntry> {
        let opened = self.opened.iter().map(|row| FileStatusEntry {
            path: relative_client_path(row_path(row), root),
            status: action_status(row.get("action").map(String::as_str)),
        });
        let reconcile = self.reconcile.iter().map(|row| FileStatusEntry {
            path: relative_client_path(row_path(row), root),
            // `p4 status` is reconcile's preview: an `add` row there is a file on disk that the
            // depot has never seen, i.e. untracked, whereas an `add` row from `p4 opened` is a
            // file deliberately opened for add.
            status: if row.get("action").map(String::as_str) == Some("add") {
                FileEntryStatus::Untracked
            } else {
                action_status(row.get("action").map(String::as_str))
            },
        });
        opened.chain(reconcile).collect()
    }

    /// A one-line note distinguishing work `p4` knows about from work it does not.
    ///
    /// `state` cannot carry that distinction — the protocol has three values and none of them is
    /// "changed behind p4's back" — so it goes here rather than being lost. `None` when there is
    /// nothing to say, so a clean workspace does not carry a summary saying so.
    fn summary(&self) -> Option<String> {
        match (self.opened.len(), self.reconcile.len()) {
            (0, 0) => None,
            (opened, 0) => Some(format!("{opened} open in a pending changelist")),
            (0, unopened) => Some(format!("{unopened} changed on disk but not opened")),
            (opened, unopened) => Some(format!(
                "{opened} open in a pending changelist, {unopened} changed on disk but not opened"
            )),
        }
    }
}

#[async_trait::async_trait]
impl VcsProvider for PerforceProvider {
    fn kind(&self) -> &'static str {
        "perforce"
    }

    fn ref_kind(&self) -> &'static str {
        "stream"
    }

    fn capabilities(&self) -> &'static VcsCapabilities {
        &PERFORCE_CAPABILITIES
    }

    async fn detect_root(&self, path: &Path) -> Result<Option<DetectResult>> {
        let Some(info) = self.info(path).await? else {
            return Ok(None);
        };
        let Some(root) = info.get("clientRoot") else {
            return Ok(None);
        };
        if root.is_empty() || !is_inside(path, Path::new(root)) {
            return Ok(None);
        }
        Ok(Some(DetectResult {
            root: PathBuf::from(root),
            config: Some(config_from_info(&info)),
            default_ref: None,
        }))
    }

    async fn default_ref(&self, project_path: &Path, config: Option<&Value>) -> Result<String> {
        if let Some(stream) = config_stream(config) {
            return Ok(stream);
        }
        if let Some(stream) = self
            .info(project_path)
            .await?
            .as_ref()
            .and_then(|info| info.get("clientStream"))
        {
            return Ok(stream.clone());
        }
        Err(VcsError::Message(
            "perforce client stream is unknown".to_string(),
        ))
    }

    async fn health(&self, project_path: &Path, _config: Option<&Value>) -> Result<VcsHealth> {
        let info = self.p4(&["info"], &in_dir(project_path)).await?;
        if !info.succeeded() {
            return Ok(VcsHealth::Unreachable);
        }
        let login = self.p4(&["login", "-s"], &in_dir(project_path)).await?;
        Ok(if login.succeeded() {
            VcsHealth::Ok
        } else {
            VcsHealth::Unauthenticated
        })
    }

    async fn list_worktrees(
        &self,
        project_path: &Path,
        _config: Option<&Value>,
    ) -> Result<Vec<ProviderWorktree>> {
        let Some(info) = self.info(project_path).await? else {
            return Ok(Vec::new());
        };
        let (Some(root), Some(stream)) = (info.get("clientRoot"), info.get("clientStream")) else {
            return Ok(Vec::new());
        };
        if root.is_empty() || stream.is_empty() {
            return Ok(Vec::new());
        }
        Ok(vec![ProviderWorktree {
            git_ref: stream.clone(),
            path: PathBuf::from(root),
            is_primary: true,
            missing: false,
        }])
    }

    async fn add_worktree(&self, params: &CreateWorktreeParams) -> Result<ProviderWorktree> {
        validate_stream_ref(&params.git_ref)?;
        let root = params.dest.to_string_lossy();
        if root.contains(['\r', '\n', '\0']) {
            return Err(VcsError::Rejected {
                program: "p4",
                what: "client root",
                value: root.into_owned(),
                reason: "a client spec field cannot contain a line break or NUL",
            });
        }
        let base = match params
            .base
            .clone()
            .or_else(|| config_stream(params.config.as_ref()))
        {
            Some(base) => base,
            None => {
                self.default_ref(&params.project_path, params.config.as_ref())
                    .await?
            }
        };
        validate_stream_ref(&base)?;
        let client = client_name(&params.git_ref);
        let cwd = in_dir(&params.project_path);

        self.p4(
            &["stream", "-t", "task", "-P", &base, &params.git_ref],
            &cwd,
        )
        .await?
        .assert_ok("p4 stream")?;

        let spec = self
            .p4(&["client", "-S", &params.git_ref, "-o"], &cwd)
            .await?;
        spec.assert_ok("p4 client -o")?;
        let updated = client_spec(&spec.stdout, &client, &root, &params.git_ref);
        self.p4(
            &["client", "-i"],
            &P4RunOptions::in_dir(&params.project_path).with_input(updated),
        )
        .await?
        .assert_ok("p4 client -i")?;

        self.p4(&["-c", &client, "sync"], &in_dir(&params.dest))
            .await?
            .assert_ok("p4 sync")?;

        Ok(ProviderWorktree {
            git_ref: params.git_ref.clone(),
            path: params.dest.clone(),
            is_primary: false,
            missing: false,
        })
    }

    async fn remove_worktree(&self, params: &RemoveWorktreeParams) -> Result<()> {
        if params.delete_ref {
            validate_stream_ref(&params.git_ref)?;
        }
        let client = client_name(&params.git_ref);
        self.p4(
            &["-c", &client, "revert", "//..."],
            &in_dir(&params.worktree_path),
        )
        .await?
        .assert_ok("p4 revert")?;
        self.p4(&["client", "-d", &client], &in_dir(&params.project_path))
            .await?
            .assert_ok("p4 client -d")?;
        if params.delete_ref {
            self.p4(
                &["stream", "-d", &params.git_ref],
                &in_dir(&params.project_path),
            )
            .await?
            .assert_ok("p4 stream -d")?;
        }
        Ok(())
    }

    async fn status(
        &self,
        worktree_path: &Path,
        _base: Option<&str>,
        _config: Option<&Value>,
    ) -> Result<WorktreeStatus> {
        let changes = self.local_changes(worktree_path).await?;
        let unresolved = self
            .rows_or_empty(&["-ztag", "resolve", "-n"], worktree_path)
            .await?;
        let shelved = self
            .rows_or_empty(&["-ztag", "changes", "-s", "shelved"], worktree_path)
            .await?;
        let sync = self
            .p4(&["-ztag", "sync", "-n"], &in_dir(worktree_path))
            .await?;

        Ok(WorktreeStatus {
            state: if !unresolved.is_empty() {
                WorktreeState::Conflict
            } else if changes.is_empty() {
                WorktreeState::Clean
            } else {
                WorktreeState::Dirty
            },
            changed_files: changes.len() as i64,
            // Only *opened* files count as ahead: a file changed on disk without `p4 edit` is in
            // no changelist, so nothing would send it to the server. It is `dirty` (work is at
            // risk) without being `ahead` (work is queued). Defect 2 — the unfiltered shelved
            // count — is untouched and still wrong.
            ahead: Some((changes.opened.len() + shelved.len()) as i64),
            behind: sync
                .succeeded()
                .then(|| ztag_or_line_count(&sync.stdout) as i64),
            summary: changes.summary(),
        })
    }

    async fn file_statuses(
        &self,
        worktree_path: &Path,
        _config: Option<&Value>,
    ) -> Result<Vec<FileStatusEntry>> {
        let root = self
            .client_root
            .clone()
            .unwrap_or_else(|| worktree_path.to_path_buf());
        Ok(self.local_changes(worktree_path).await?.entries(&root))
    }

    async fn merge(&self, params: &MergeParams) -> Result<MergeResult> {
        validate_stream_ref(&params.git_ref)?;
        validate_stream_ref(&params.into)?;
        let client = client_name(&params.into);
        let cwd = in_dir(&params.worktree_path);
        self.p4(
            &[
                "-c",
                &client,
                "merge",
                "-S",
                &params.git_ref,
                "-P",
                &params.into,
            ],
            &cwd,
        )
        .await?
        .assert_ok("p4 merge")?;
        self.p4(&["-c", &client, "resolve", "-am"], &cwd)
            .await?
            .assert_ok("p4 resolve")?;

        let unresolved = self
            .rows_or_empty(
                &["-c", &client, "-ztag", "resolve", "-n"],
                &params.worktree_path,
            )
            .await?;
        if !unresolved.is_empty() {
            let _ = self.p4(&["-c", &client, "revert", "//..."], &cwd).await;
            return Ok(MergeResult::conflicted(None));
        }

        let description = format!("merge {}", params.git_ref);
        let submit = self
            .p4(&["-c", &client, "submit", "-d", &description], &cwd)
            .await?;
        Ok(if submit.succeeded() {
            MergeResult::merged()
        } else {
            MergeResult::failed(submit.message())
        })
    }

    async fn current_ref(&self, worktree_path: &Path, config: Option<&Value>) -> Result<String> {
        self.default_ref(worktree_path, config).await
    }
}

/// Parse `p4 -ztag` output into records.
///
/// A line is `... key value` (the value may be empty); a blank line ends a record. Ported from
/// the TypeScript's `/^\.\.\. ([^ ]+) ?(.*)$/` by hand rather than with `regex` — the pattern is
/// two `split`s and carrying `regex-automata` for it is not a trade worth making.
///
/// Nested `-ztag` fields (`... ... otherOpen0 alice`) keep the TypeScript's behaviour: the key
/// becomes `...` and successive ones overwrite each other. Nothing in this provider reads them.
#[must_use]
pub fn parse_ztag(stdout: &str) -> Vec<ZtagRecord> {
    let mut records = Vec::new();
    let mut current = ZtagRecord::new();

    for line in stdout.split('\n') {
        // `split('\n')` leaves a trailing `\r` on CRLF output; the TypeScript splits on
        // /\r?\n/, which is the same thing done earlier.
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            if !current.is_empty() {
                records.push(std::mem::take(&mut current));
            }
            continue;
        }
        let Some(rest) = line.strip_prefix("... ") else {
            continue;
        };
        let (key, value) = match rest.split_once(' ') {
            Some((key, value)) => (key, value),
            None => (rest, ""),
        };
        if key.is_empty() {
            continue;
        }
        current.insert(key.to_string(), value.to_string());
    }

    if !current.is_empty() {
        records.push(current);
    }
    records
}

fn config_from_info(info: &ZtagRecord) -> Value {
    let mut config = serde_json::Map::new();
    // Field names are the TypeScript's `PerforceConfig`, and the daemon round-trips the object
    // as-is, so they are wire-visible and cannot be renamed to Rust convention here.
    for (key, field) in [
        ("port", "serverAddress"),
        ("user", "userName"),
        ("client", "clientName"),
        ("stream", "clientStream"),
    ] {
        if let Some(value) = info.get(field) {
            config.insert(key.to_string(), Value::String(value.clone()));
        }
    }
    Value::Object(config)
}

fn config_stream(config: Option<&Value>) -> Option<String> {
    config?.get("stream")?.as_str().map(str::to_string)
}

/// Is `path` at or below `root`? Separator- and trailing-slash-insensitive, as the TypeScript's
/// `normalizeLocal` is. Case-sensitive, which on Windows means a client root spelled `C:\WS` and
/// a project path spelled `c:\ws` do not match — inherited, and worth knowing.
fn is_inside(path: &Path, root: &Path) -> bool {
    let path = normalize_local(path);
    let root = normalize_local(root);
    path == root || path.starts_with(&format!("{root}/"))
}

fn normalize_local(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    text.trim_end_matches('/').to_string()
}

/// Records from ztag output, or — failing that — the number of non-blank lines.
///
/// Defect 3 in the module docs lives here. Ported unchanged so the behaviour is visible and
/// tested rather than quietly different from the daemon in production.
fn ztag_or_line_count(stdout: &str) -> usize {
    let rows = parse_ztag(stdout);
    if !rows.is_empty() {
        return rows.len();
    }
    stdout
        .split('\n')
        .filter(|line| !line.trim().is_empty())
        .count()
}

fn action_status(action: Option<&str>) -> FileEntryStatus {
    match action.unwrap_or("") {
        "edit" => FileEntryStatus::Modified,
        "add" => FileEntryStatus::Added,
        "delete" | "move/delete" => FileEntryStatus::Deleted,
        "move/add" => FileEntryStatus::Renamed,
        // Including `integrate`, `branch`, `purge` and an absent action. The TypeScript's
        // default, kept: "modified" is the least wrong answer for an action this layer has no
        // opinion about, and `FileEntryStatus` has no "other".
        _ => FileEntryStatus::Modified,
    }
}

fn row_path(row: &ZtagRecord) -> &str {
    row.get("clientFile")
        .or_else(|| row.get("depotFile"))
        .map_or("", String::as_str)
}

/// Strip the client root from a local path, leaving a worktree-relative one.
fn relative_client_path(path: &str, root: &Path) -> String {
    let path = normalize_local(Path::new(path));
    let root = normalize_local(root);
    if path == root {
        return String::new();
    }
    match path.strip_prefix(&format!("{root}/")) {
        Some(relative) => relative.to_string(),
        // A depot path (`//depot/x`) or a path outside the root passes through whole. The
        // daemon then shows an absolute-looking path in a file list, which is ugly and honest.
        None => path,
    }
}

/// The client a stream's worktree uses. See defect 5: this is not injective.
fn client_name(git_ref: &str) -> String {
    format!("cadre-{}", slug(git_ref))
}

/// Stream refs are supplied as positional p4 arguments and copied into a client spec. Require the
/// Perforce depot form and reject controls so neither boundary can reinterpret caller input.
fn validate_stream_ref(value: &str) -> Result<()> {
    if !value.starts_with("//") || value.chars().any(char::is_control) {
        return Err(VcsError::Rejected {
            program: "p4",
            what: "stream",
            value: value.to_owned(),
            reason: "a stream must start with // and contain no control characters",
        });
    }
    Ok(())
}

fn slug(git_ref: &str) -> String {
    let trimmed = git_ref.trim_start_matches('/');
    let mut out = String::with_capacity(trimmed.len());
    let mut in_run = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            in_run = false;
        } else if !in_run {
            // Collapse runs, as the TypeScript's `[^A-Za-z0-9._-]+` does.
            out.push('-');
            in_run = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "stream".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Rewrite a client spec's `Client`, `Root` and `Stream` fields.
///
/// The one place this port does **not** copy the TypeScript exactly. There,
/// `spec.replace(pattern, line)` is `String.prototype.replace` with a string replacement, which
/// interprets `$&`, `` $` ``, `$'` and `$$` inside the *replacement*. The replacement here
/// contains a filesystem path (`Root: <dest>`), so a worktree destination containing `$&` — legal
/// on every platform — silently expands to the matched text and writes a corrupt client root.
/// Rust has no such substitution, so the port is correct by construction; recorded because the
/// TypeScript is not, and because "the port fixed it by not being JavaScript" is exactly the kind
/// of thing that is invisible in a diff.
fn client_spec(spec: &str, client: &str, root: &str, stream: &str) -> String {
    let mut next = spec.trim_end().to_string();
    for (field, value) in [("Client", client), ("Root", root), ("Stream", stream)] {
        next = set_spec_field(&next, field, value);
    }
    format!("{next}\n")
}

fn set_spec_field(spec: &str, field: &str, value: &str) -> String {
    let prefix = format!("{field}:");
    let replacement = format!("{field}: {value}");
    if let Some(index) = spec
        .lines()
        .position(|line| line.trim_end_matches('\r').starts_with(&prefix))
    {
        return spec
            .lines()
            .enumerate()
            .map(|(i, line)| {
                if i == index {
                    replacement.clone()
                } else {
                    line.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
    }
    format!("{replacement}\n{spec}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_records_separated_by_blank_lines() {
        let stdout = "... clientFile /ws/a.txt\n... action edit\n\n... clientFile /ws/b.txt\n... action add\n";
        let rows = parse_ztag(stdout);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("action").map(String::as_str), Some("edit"));
        assert_eq!(
            rows[1].get("clientFile").map(String::as_str),
            Some("/ws/b.txt")
        );
    }

    #[test]
    fn a_field_with_no_value_parses_as_empty() {
        let rows = parse_ztag("... change default\n... desc\n");
        assert_eq!(rows[0].get("desc").map(String::as_str), Some(""));
    }

    #[test]
    fn crlf_output_does_not_leave_carriage_returns_in_values() {
        // p4 on Windows writes CRLF; a `\r` left on the end of `clientStream` would make every
        // stream comparison in the provider fail.
        let rows = parse_ztag("... clientStream //depot/dev\r\n\r\n");
        assert_eq!(
            rows[0].get("clientStream").map(String::as_str),
            Some("//depot/dev")
        );
    }

    #[test]
    fn lines_that_are_not_ztag_fields_are_ignored() {
        // `p4` prefixes errors with untagged prose even under `-ztag`; measured on this machine
        // against an unreachable P4PORT, `p4 -ztag info` printed "Perforce client error:" and an
        // indented explanation, with no `... ` prefix anywhere.
        let rows = parse_ztag("Perforce client error:\n\tConnect to server failed\n");
        assert!(rows.is_empty());
    }

    #[test]
    fn up_to_date_sync_output_is_counted_as_one_pending_file() {
        // Defect 3, pinned so a future fix has to break a test that says what it is fixing.
        assert_eq!(ztag_or_line_count("File(s) up-to-date.\n"), 1);
    }

    #[test]
    fn slug_collapses_runs_and_collides() {
        assert_eq!(client_name("//depot/task/foo"), "cadre-depot-task-foo");
        // Defect 5, in one line.
        assert_eq!(
            client_name("//depot/task-foo"),
            client_name("//depot/task/foo")
        );
        assert_eq!(client_name("///"), "cadre-stream");
    }

    #[test]
    fn spec_fields_are_replaced_in_place_and_added_when_missing() {
        let spec = "Client: old\nRoot: /old\nStream: //old\nOptions: noallwrite\n";
        let updated = client_spec(spec, "cadre-x", "/tmp/wt", "//depot/task/x");
        assert!(updated.contains("Client: cadre-x\n"));
        assert!(updated.contains("Root: /tmp/wt\n"));
        assert!(updated.contains("Stream: //depot/task/x\n"));
        assert!(updated.contains("Options: noallwrite"));
        assert!(!updated.contains("Root: /old"));

        let sparse = client_spec("Options: noallwrite\n", "c", "/r", "//s");
        assert!(sparse.starts_with("Stream: //s\n"), "got {sparse:?}");
    }

    #[test]
    fn a_dollar_ampersand_in_a_path_survives_the_rewrite() {
        // The JavaScript this replaces would expand `$&` to the matched line.
        let updated = client_spec("Root: /old\n", "c", "/tmp/a$&b", "//s");
        assert!(updated.contains("Root: /tmp/a$&b"), "got {updated:?}");
    }

    #[test]
    fn client_paths_are_relativised_and_depot_paths_are_not() {
        assert_eq!(relative_client_path("/ws/a.txt", Path::new("/ws")), "a.txt");
        assert_eq!(
            relative_client_path(r"C:\ws\sub\a.txt", Path::new(r"C:\ws")),
            "sub/a.txt"
        );
        assert_eq!(
            relative_client_path("//depot/dev/a.txt", Path::new("/ws")),
            "//depot/dev/a.txt"
        );
    }

    #[test]
    fn actions_map_to_protocol_statuses() {
        assert_eq!(action_status(Some("edit")), FileEntryStatus::Modified);
        assert_eq!(action_status(Some("add")), FileEntryStatus::Added);
        assert_eq!(action_status(Some("move/delete")), FileEntryStatus::Deleted);
        assert_eq!(action_status(Some("move/add")), FileEntryStatus::Renamed);
        assert_eq!(action_status(None), FileEntryStatus::Modified);
    }

    #[test]
    fn is_inside_accepts_the_root_itself_and_rejects_a_sibling() {
        assert!(is_inside(Path::new("/ws"), Path::new("/ws")));
        assert!(is_inside(Path::new("/ws/sub/dir"), Path::new("/ws/")));
        assert!(!is_inside(Path::new("/wsx"), Path::new("/ws")));
    }
}
