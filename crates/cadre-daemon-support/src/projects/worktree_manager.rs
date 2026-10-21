//! `projects/worktree-manager.ts` — creating, listing, removing and merging isolated checkouts.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{ProjectInfo, WorktreeInfo, WorktreeState, WorktreeStatus};
use cadre_vcs::{
    CreateWorktreeParams, DiscardVerdict, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, VcsProvider,
};

use super::{IdFactory, ProjectError, SessionActivity, SessionActivitySource, ShellCwdSource};

pub struct WorktreeManager {
    provider: Arc<dyn VcsProvider>,
    worktree_root: PathBuf,
    new_id: IdFactory,
    /// The session roster, for `lastActivityAt`. See [`last_activity_of`].
    sessions: SessionActivitySource,
    /// Where live terminal panels are running, for the removal guard. See [`ShellCwdSource`].
    shell_cwds: ShellCwdSource,
    /// Worktree ids are minted here and remembered by path, so a `list` after a `create` reports
    /// the same id the create did. Keyed by the *normalised* path, because git reports
    /// `C:/repo/wt` where the create asked for `C:\repo\wt`.
    ids_by_path: Mutex<HashMap<String, String>>,
}

impl WorktreeManager {
    #[must_use]
    pub fn new(
        provider: Arc<dyn VcsProvider>,
        worktree_root: Option<PathBuf>,
        new_id: IdFactory,
        sessions: SessionActivitySource,
        shell_cwds: ShellCwdSource,
    ) -> Self {
        Self {
            provider,
            worktree_root: worktree_root
                .unwrap_or_else(|| crate::home::home_dir().join(".cadre").join("worktrees")),
            new_id,
            sessions,
            shell_cwds,
            ids_by_path: Mutex::new(HashMap::new()),
        }
    }

    /// # Errors
    /// When the provider cannot list checkouts or report status for one.
    pub async fn list(&self, project: &ProjectInfo) -> Result<Vec<WorktreeInfo>, ProjectError> {
        let worktrees = self
            .provider
            .list_worktrees(Path::new(&project.path), project.vcs.config.as_ref())
            .await?;
        // **One roster read for the whole listing**, not one per worktree: the answer has to be the
        // same for every row of a single `list` or the longest-prefix attribution below could
        // assign one session to two worktrees across a spawn that lands mid-loop.
        let sessions = self.sessions.query();
        // `Promise.all` over the per-worktree `status()` calls. Each one is a subprocess, so
        // running them concurrently is the difference between one `git status` and N of them
        // serialised — the same argument `cadre-fs` records for its pipelined `stat`s.
        let statuses = futures::future::join_all(
            worktrees
                .iter()
                .map(|worktree| self.to_worktree_info(project, worktree, &worktrees, &sessions)),
        )
        .await;
        statuses.into_iter().collect()
    }

    /// [`Self::list`], with each row judged **idle** and, when `sizes`, each idle row measured
    /// (#1385). What a client's `worktree.list` is answered with.
    ///
    /// A separate entry rather than a change to [`Self::list`], because `list` also serves spawn
    /// targets, removals and the watcher reconcile, none of which read the verdict — and the
    /// verdict costs subprocesses (a `rev-list` and a submodule walk per candidate).
    ///
    /// Idle is [`WorktreeInfo::idle`]'s definition: a linked, present, clean checkout that no live
    /// session or terminal is in, and of which the provider says removing it loses nothing
    /// ([`VcsProvider::discard_verdict`]). A verdict that *fails* is "not idle", never a failed
    /// listing: the listing is what every other row on the page depends on.
    ///
    /// # Errors
    /// As [`Self::list`].
    pub async fn list_judged(
        &self,
        project: &ProjectInfo,
        sizes: bool,
    ) -> Result<Vec<WorktreeInfo>, ProjectError> {
        let mut rows = self.list(project).await?;
        let sessions = self.sessions.query();
        let shells = self.shell_cwds.query();
        let verdicts = futures::future::join_all(
            rows.iter()
                .map(|row| self.judge_idle(project, row, &sessions, &shells)),
        )
        .await;
        for (row, idle) in rows.iter_mut().zip(verdicts) {
            row.idle = idle.then_some(true);
        }
        if sizes {
            let measured = futures::future::join_all(rows.iter().map(|row| {
                let path = (row.idle == Some(true)).then(|| PathBuf::from(&row.path));
                async move {
                    let path = path?;
                    tokio::task::spawn_blocking(move || disk_usage(&path))
                        .await
                        .ok()
                }
            }))
            .await;
            for (row, bytes) in rows.iter_mut().zip(measured) {
                row.disk_bytes = bytes.map(|bytes| i64::try_from(bytes).unwrap_or(i64::MAX));
            }
        }
        Ok(rows)
    }

    /// Is this row idle? See [`Self::list_judged`].
    async fn judge_idle(
        &self,
        project: &ProjectInfo,
        row: &WorktreeInfo,
        sessions: &[SessionActivity],
        shells: &[String],
    ) -> bool {
        if row.is_primary
            || normalise(&row.path) == normalise(&project.path)
            || row.missing == Some(true)
            || row.status.state != WorktreeState::Clean
            || row.status.changed_files != 0
            || live_in(&row.path, sessions, shells) > 0
        {
            return false;
        }
        matches!(
            self.provider
                .discard_verdict(
                    Path::new(&row.path),
                    project.default_ref.as_deref(),
                    project.vcs.config.as_ref(),
                )
                .await,
            Ok(DiscardVerdict::Safe { .. })
        )
    }

    /// # Errors
    /// When the provider cannot create the checkout, or cannot report its status afterwards.
    pub async fn create(
        &self,
        project: &ProjectInfo,
        git_ref: &str,
        base: Option<&str>,
    ) -> Result<WorktreeInfo, ProjectError> {
        let dest = self.worktree_root.join(&project.name).join(slug(git_ref));
        let worktree = self
            .provider
            .add_worktree(&CreateWorktreeParams {
                project_path: PathBuf::from(&project.path),
                git_ref: git_ref.to_string(),
                base: base.map(str::to_string),
                dest,
                config: project.vcs.config.clone(),
            })
            .await?;
        // The new checkout is its own only sibling. A freshly created worktree has no session in it
        // yet, so this reports nothing — which is the point: it used to report the create instant,
        // and that is a stamp for the `worktree.lifecycle{created}` event to carry, not a claim
        // about work done in a directory that has existed for a millisecond.
        let sessions = self.sessions.query();
        self.to_worktree_info(
            project,
            &worktree,
            std::slice::from_ref(&worktree),
            &sessions,
        )
        .await
    }

    /// # `only_if_idle` (#1385)
    ///
    /// The cleanup's removal: the checkout goes only if the provider says, **now**, that removing it
    /// loses nothing ([`VcsProvider::discard_verdict`]) — a listing's `idle` is minutes old by the
    /// time a person confirms. A [`DiscardVerdict::Keep`] is a refusal carrying its sentence. `force`
    /// is then ignored and replaced by the verdict's own `needs_force`: git refuses any worktree with
    /// initialised submodules, and the walk has just found nothing in them to lose. A detached
    /// checkout's `delete_ref` is dropped, because its "ref" is the word `HEAD`.
    ///
    /// # Errors
    /// When the worktree is unknown, is the primary one, has a live session in it, is not idle when
    /// `only_if_idle` asks it to be, or the provider refuses to remove it (a dirty checkout without
    /// `force`, among others).
    pub async fn remove(
        &self,
        project: &ProjectInfo,
        worktree_id: &str,
        delete_ref: bool,
        force: bool,
        only_if_idle: bool,
    ) -> Result<WorktreeInfo, ProjectError> {
        let listing = self.list(project).await?;
        let worktree = listing
            .iter()
            .find(|candidate| candidate.worktree_id == worktree_id)
            .cloned()
            .ok_or_else(|| ProjectError::Unknown(format!("unknown worktree {worktree_id}")))?;
        // Two checks rather than one, and both are needed: `isPrimary` is what the provider says,
        // and the path comparison catches a provider that mislabels the checkout the project
        // itself lives in. Removing that would delete the user's repository.
        if worktree.is_primary || normalise(&worktree.path) == normalise(&project.path) {
            return Err(ProjectError::Refused(
                "cannot remove primary worktree".into(),
            ));
        }
        /*
          **A live session in it is a refusal, `force` or not** (#1138). `force` is consent to lose
          uncommitted *files*; it is not consent to pull a directory out from under a running agent,
          which would go on writing into a path that no longer exists.

          **Containment, not attribution** — and the difference is load-bearing twice over, both raised
          by an independent review:

          * A worktree can be cut *inside* another one (measured: `git worktree add ../a/nested` while
            `../a` is itself a linked worktree). `lastActivityAt`'s rule picks the innermost owner and
            gives such a session to the nested checkout alone, which is right for "when was anybody
            last working here" and wrong for deleting a directory: removing the *outer* checkout would
            take the nested one, and the agent running in it, with it.
          * A session's declared `worktreeId` can name an id nothing holds any more, because a project
            re-registered — or a daemon restarted — mints fresh ids while the session keeps running.
            Containment by `cwd` does not care which id a session claims.

          So a live session pins every checkout that **contains** it: the same component-wise
          `Path::starts_with` matching `innermost_owner` does, refused if any live session is under it.
        */
        let live = live_in(
            &worktree.path,
            &self.sessions.query(),
            &self.shell_cwds.query(),
        );
        if live > 0 {
            return Err(ProjectError::Refused(format!(
                "a session is running in this worktree ({live} running); stop it before removing the worktree"
            )));
        }
        let (delete_ref, force) = if only_if_idle {
            match self
                .provider
                .discard_verdict(
                    Path::new(&worktree.path),
                    project.default_ref.as_deref(),
                    project.vcs.config.as_ref(),
                )
                .await?
            {
                DiscardVerdict::Keep(reason) => {
                    return Err(ProjectError::Refused(format!(
                        "not removed, because it is no longer idle: {reason}"
                    )));
                }
                DiscardVerdict::Safe { needs_force } => {
                    // The verdict walked the tree, which takes time: a conversation or terminal that
                    // started meanwhile is refused here rather than removed under. What remains is
                    // the gap between git's last read and its removal, which no check can close.
                    let started = live_in(
                        &worktree.path,
                        &self.sessions.query(),
                        &self.shell_cwds.query(),
                    );
                    if started > 0 {
                        return Err(ProjectError::Refused(format!(
                            "not removed, because it is no longer idle: a session started in it \
                             ({started} running)"
                        )));
                    }
                    (delete_ref && worktree.r#ref != "HEAD", needs_force)
                }
            }
        } else {
            (delete_ref, force)
        };
        self.provider
            .remove_worktree(&RemoveWorktreeParams {
                project_path: PathBuf::from(&project.path),
                worktree_path: PathBuf::from(&worktree.path),
                git_ref: worktree.r#ref.clone(),
                delete_ref,
                force,
                config: project.vcs.config.clone(),
            })
            .await?;
        self.ids_by_path
            .lock()
            .expect("worktree ids")
            .remove(&normalise(&worktree.path));
        Ok(worktree)
    }

    /// # Errors
    /// When the worktree is unknown or the provider cannot run the merge. A merge that *conflicts*
    /// is a successful call returning a non-`ok` [`MergeResult`], not an error.
    pub async fn merge(
        &self,
        project: &ProjectInfo,
        worktree_id: &str,
        into: Option<&str>,
    ) -> Result<(WorktreeInfo, MergeResult), ProjectError> {
        let worktree = self.find(project, worktree_id).await?;
        let result = self
            .provider
            .merge(&MergeParams {
                project_path: PathBuf::from(&project.path),
                worktree_path: PathBuf::from(&worktree.path),
                git_ref: worktree.r#ref.clone(),
                into: into
                    .map(str::to_string)
                    .or_else(|| project.default_ref.clone())
                    .unwrap_or_else(|| "main".into()),
                config: project.vcs.config.clone(),
            })
            .await?;
        Ok((worktree, result))
    }

    async fn find(
        &self,
        project: &ProjectInfo,
        worktree_id: &str,
    ) -> Result<WorktreeInfo, ProjectError> {
        self.list(project)
            .await?
            .into_iter()
            .find(|candidate| candidate.worktree_id == worktree_id)
            .ok_or_else(|| ProjectError::Unknown(format!("unknown worktree {worktree_id}")))
    }

    async fn to_worktree_info(
        &self,
        project: &ProjectInfo,
        worktree: &ProviderWorktree,
        siblings: &[ProviderWorktree],
        sessions: &[SessionActivity],
    ) -> Result<WorktreeInfo, ProjectError> {
        let path = worktree.path.display().to_string();
        let worktree_id = self.id_for_path(&path);
        let last_activity_at = last_activity_of(worktree, &worktree_id, siblings, sessions);
        // **A missing checkout is not asked for its status** (#1138). `git status` in a directory
        // that does not exist fails, and that one failure used to fail the whole listing — and with
        // it every `project` spawn target, which lists first. There are no files, so "clean, zero
        // changes" is the literal answer, and `missing` is what tells a reader not to trust it as
        // a reading of a live checkout.
        /*
          **`missing` is the directory's absence, and git's `prunable` is only one way to learn it.** A
          *locked* worktree whose directory is gone is deliberately **not** prunable — the lock is how
          git supports a checkout that is temporarily away (a removable drive) — so `prunable` alone
          leaves exactly that case reaching `status()`, failing, and taking the whole listing with it,
          which is the defect this field exists to close. Measured on git 2.54: `worktree lock` then
          `rm -rf` prints `locked <reason>` and no `prunable`. (Raised by an independent review.)
        */
        let gone = worktree.missing || !worktree.path.is_dir();
        let status = if gone {
            WorktreeStatus {
                state: WorktreeState::Clean,
                changed_files: 0,
                ahead: None,
                behind: None,
                summary: None,
            }
        } else {
            self.provider
                .status(
                    &worktree.path,
                    project.default_ref.as_deref(),
                    project.vcs.config.as_ref(),
                )
                .await?
        };
        Ok(WorktreeInfo {
            worktree_id,
            project_id: project.project_id.clone(),
            r#ref: worktree.git_ref.clone(),
            path,
            is_primary: worktree.is_primary,
            status,
            last_activity_at,
            missing: gone.then_some(true),
            idle: None,
            disk_bytes: None,
        })
    }

    fn id_for_path(&self, path: &str) -> String {
        let key = normalise(path);
        let mut ids = self.ids_by_path.lock().expect("worktree ids");
        ids.entry(key).or_insert_with(|| (self.new_id)()).clone()
    }
}

/// How many live sessions and terminal panels are running inside the checkout at `path`.
///
/// **Containment, not attribution**, for the reasons [`WorktreeManager::remove`] gives: a live
/// session pins every checkout that contains it, nested ones included, whatever worktree id it
/// claims. **And the terminal panels**, which are a second table rather than a kind of session
/// (#1138): a checkout can be a running build's cwd with no agent in sight, and deleting the
/// directory under it does the same harm.
fn live_in(path: &str, sessions: &[SessionActivity], shells: &[String]) -> usize {
    let here = spellings(path);
    sessions
        .iter()
        .filter(|session| session.live)
        .filter(|session| contains(&here, &session.cwd))
        .count()
        + shells.iter().filter(|cwd| contains(&here, cwd)).count()
}

/// Bytes under `root`, for a cleanup's "about 1.2 GB" (#1385). Best effort: an entry that cannot be
/// read is skipped rather than failing the sum, and symbolic links are counted as themselves rather
/// than followed — pnpm's `node_modules` is mostly links into a store this checkout does not own.
fn disk_usage(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.path().symlink_metadata() else {
                continue;
            };
            if meta.is_dir() {
                pending.push(entry.path());
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// When a session last did anything in this checkout — `None` when none ever has.
///
/// # Why not the clock, the directory mtime, or the last commit
///
/// The clock is what this replaces: it made every worktree read "now" on every list, which is the
/// one value a staleness rule must never be handed (#367). The directory's mtime counts a build
/// artefact as activity, and the tip commit costs a VCS subprocess per worktree per list and dates
/// the *ref*, not the person. Sessions are the only candidate that answers "when did somebody last
/// work here", which is the question the name asks.
///
/// # Which sessions belong to a worktree
///
/// Two rules, and the first is a veto rather than a preference:
///
/// * **A session that declares a worktree belongs to that one and to no other.** `worktreeId` is set
///   only when a spawn carried a resolved `SpawnTarget`, so it is the minority case — but where it
///   exists it is the daemon's own resolution, and letting a path guess override it (or add to it)
///   would double-count one session against two checkouts.
/// * **Everything else is placed by `cwd`, and the *longest* matching checkout wins.** Nesting is
///   normal, not exotic: `worktree_root` is injectable and `git worktree add` takes any path, and
///   this repository's own agent worktrees sit in `.claude/worktrees/` *inside* the checkout they
///   branch from. A plain "is `cwd` under this path" test would therefore credit every nested
///   worktree's sessions to the primary as well. `siblings` is the whole listing so the owner can be
///   chosen; matching is component-wise (`Path::starts_with`), so a sibling directory whose name
///   merely begins with a worktree's does not count — the same reasoning `mirror::source_for`
///   records.
///
/// **What this misses**, stated rather than hidden: a session started in a subdirectory of a
/// worktree is attributed correctly, but a session whose `cwd` is somewhere else entirely while the
/// human works in this checkout is invisible, and so is any activity that is not a CADRE-visible
/// session at all (a bare terminal, an editor). The field says "when a session was last active
/// here", not "when this directory was last touched", and the doc on the schema says so.
///
/// # What "last activity" means
///
/// [`SessionActivity::at`] is the caller's projection of `SessionSummary.modifiedAt`, falling back
/// to `startedAt`. That is deliberately the daemon's own field and not a re-derivation from a
/// transcript: `modified_at` only advances from an event's `ts` while the session is alive
/// (`State::on_emitted`), which is what stops a mirror's replayed week-old transcript from reading
/// as "now" (#206). Re-deriving it here would reintroduce exactly that.
///
/// An `at` that will not parse as RFC 3339 is skipped rather than ordered by string, because an
/// unparseable stamp has no position on the timeline; if every candidate is unparseable the answer
/// is `None`, which is the same "nothing known" the empty case reports. See [`parse_rfc3339`] for
/// why the ordering keeps sub-millisecond precision.
fn last_activity_of(
    worktree: &ProviderWorktree,
    worktree_id: &str,
    siblings: &[ProviderWorktree],
    sessions: &[SessionActivity],
) -> Option<String> {
    let here = cadre_vcs::path::normalize(&worktree.path);
    let candidates: Vec<PathBuf> = siblings
        .iter()
        .map(|sibling| cadre_vcs::path::normalize(&sibling.path))
        .collect();
    sessions
        .iter()
        .filter(|session| belongs_here(session, worktree_id, &here, &candidates))
        .filter_map(|session| Some((parse_rfc3339(&session.at)?, session.at.as_str())))
        .max_by_key(|(instant, _)| *instant)
        .map(|(_, at)| at.to_string())
}

fn belongs_here(
    session: &SessionActivity,
    worktree_id: &str,
    here: &Path,
    candidates: &[PathBuf],
) -> bool {
    if let Some(declared) = &session.worktree_id {
        return declared == worktree_id;
    }
    innermost_owner(&session.cwd, candidates).is_some_and(|owner| owner == here)
}

/// The deepest checkout in `candidates` that contains `cwd`.
fn innermost_owner<'a>(cwd: &str, candidates: &'a [PathBuf]) -> Option<&'a Path> {
    let cwd = cadre_vcs::path::normalize(cwd);
    candidates
        .iter()
        .filter(|candidate| cwd.starts_with(candidate))
        .max_by_key(|candidate| candidate.components().count())
        .map(PathBuf::as_path)
}

/// One stamp as an instant, so two of them can be ordered.
///
/// The comparison is on the parsed `DateTime` rather than on `timestamp_millis()`, and the
/// difference is observable: truncating to milliseconds makes `…:00.000100Z` and `…:00.000900Z` one
/// key, and `max_by_key` then breaks the tie by iteration order — so "the newest session wins" would
/// quietly become "whichever the provider listed last". This daemon's own clock emits milliseconds
/// (`iso_clock`), but a summary can arrive from a peer whose clock does not. Offsets are handled by
/// the parse either way: `+08:00` and `Z` for one instant compare equal.
fn parse_rfc3339(at: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(at)
        .ok()
        .map(|parsed| parsed.with_timezone(&chrono::Utc))
}

/// A ref, reduced to something safe to use as a directory name.
///
/// `feat/x` becomes `feat-x`. Everything outside `[A-Za-z0-9._-]` collapses to a single dash, and
/// a ref that reduces to nothing (`///`) becomes `"worktree"` rather than an empty path segment.
///
/// # Leading dots are stripped, and that is the containment property
///
/// `.` is in the allowed set because `release/1.2.3` has to survive, and the consequence used to be
/// that `.` and `..` survived *whole*: `slug("..")` was `".."`, so the `dest` computed in
/// [`WorktreeManager::create`] resolved to the parent of the directory it claims to be under. That
/// was safe only because the layer below refused first — git rejects both as ref names and
/// `NoneProvider` creates no worktrees at all — which is containment enforced by somebody else.
/// Trimming the *leading* run of `.` and `-` (as the TypeScript this is ported from ended up doing)
/// makes it a property of this function: nothing it returns can name an ancestor. Trailing dots are
/// left alone; they cannot traverse, and stripping them would rewrite `v1.` for no gain.
#[must_use]
pub fn slug(git_ref: &str) -> String {
    let mut out = String::with_capacity(git_ref.len());
    let mut in_run = false;
    for ch in git_ref.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    let trimmed = out.trim_start_matches(['.', '-']).trim_end_matches('-');
    if trimmed.is_empty() {
        "worktree".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Every spelling of `path` a containment test should try, most-resolved first.
///
/// **Lexical normalisation is not enough, and the case is not exotic on macOS**: `normalize` collapses
/// `.` and `..` and nothing else, so a session whose cwd is `/tmp/wt/x` does not lexically start with
/// `/private/tmp/wt` — and `/tmp` is a symlink to `/private/tmp` on every macOS install, which is
/// exactly where a worktree under `TMPDIR` lives. So the canonical spelling is added too, and a
/// containment test tries every pairing: either may be the one the checkout's path or the session's
/// cwd happens to be recorded in, because the worktree path comes from git and the cwd from a client,
/// and neither is obliged to be canonical. (Raised by an independent review.)
///
/// # The longest existing ancestor, not the whole path
///
/// `Path::canonicalize` fails unless the **entire** path exists, and a session's cwd is very often a
/// directory that does not: a worktree whose only file is at the root, a subdirectory the agent has
/// not created yet, a `src/` somebody deleted. Canonicalising the whole path then silently falls back
/// to the lexical spelling, which is the bug this whole function exists to avoid — measured by the
/// symlink case in this module's tests, which failed with a cwd of `<link>/src` over a fixture whose
/// repository holds one file.
///
/// So the deepest **existing** ancestor is resolved and the remainder is appended to it. The
/// remainder cannot contain a symlink that matters: it does not exist, so nothing traverses it.
///
/// **A path nothing can resolve keeps its lexical spelling**, which is the conservative direction —
/// fewer spellings means less chance of matching, and the alternative, dropping the path, would
/// remove a checkout that might be in use.
fn spellings(path: &str) -> Vec<PathBuf> {
    let lexical = cadre_vcs::path::normalize(Path::new(path));
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut probe: &Path = Path::new(path);
    let resolved = loop {
        if let Ok(resolved) = probe.canonicalize() {
            break Some(
                tail.iter()
                    .rev()
                    .fold(resolved, |path, part| path.join(part)),
            );
        }
        let Some(name) = probe.file_name() else {
            break None;
        };
        tail.push(name.to_os_string());
        let Some(parent) = probe.parent() else {
            break None;
        };
        probe = parent;
    };
    match resolved {
        Some(resolved) if resolved != lexical => vec![resolved, lexical],
        _ => vec![lexical],
    }
}

/// Whether any spelling of the checkout `here` contains `cwd`.
///
/// Component-wise (`Path::starts_with`), so a sibling directory whose name merely starts with the
/// checkout's does not count — the same matching `innermost_owner` records. Both spellings of `cwd`
/// are tried against both spellings of the checkout, see [`spellings`].
fn contains(here: &[PathBuf], cwd: &str) -> bool {
    here.iter().any(|root| {
        spellings(cwd)
            .iter()
            .any(|candidate| candidate.starts_with(root))
    })
}

/// `path.normalize` for the purpose of comparing two spellings of one checkout.
///
/// `cadre-vcs::path::normalize` is the daemon's canonical implementation and this defers to it,
/// rather than growing a second answer to the same question in a second crate.
fn normalise(path: &str) -> String {
    cadre_vcs::path::normalize(Path::new(path))
        .display()
        .to_string()
}
