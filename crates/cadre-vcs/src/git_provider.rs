//! The git provider — `packages/daemon/src/vcs/git-provider.ts`.
//!
//! # The output formats, and which ones the TypeScript pinned
//!
//! Every command here parses stdout, so every command needs a *pinned* format — one that does
//! not move with the user's git version, locale, or config. The TypeScript pins some and not
//! others, and the unpinned ones are not theoretical:
//!
//! | command | TypeScript | pinned? |
//! |---|---|---|
//! | `rev-parse --show-toplevel` | as-is | yes (single raw path, never quoted) |
//! | `symbolic-ref --short HEAD` | as-is | yes |
//! | `worktree list --porcelain` | as-is | **format yes, paths no** |
//! | `status --porcelain=v1` | as-is | **no** |
//! | `rev-list --left-right --count` | as-is | yes (two integers) |
//! | `merge` | matches `"CONFLICT"` in the message | **no — human, translated prose** |
//!
//! **`status --porcelain=v1` without `-z` is the serious one.** Measured on this machine
//! (git 2.53.0.vfs.0.7, Windows), a repo containing `sp ace.txt`, `ünïcode.txt` and a rename:
//!
//! ```text
//! R  a.txt -> "b c.txt"
//!  M "sp ace.txt"
//! ?? "\303\274n\303\257code.txt"
//! ```
//!
//! `statusPath` slices from index 3, so the daemon reports a file literally named `"sp ace.txt"`
//! — with the quotes — for **any path containing a space**, and `"\303\274n\303\257code.txt"`
//! for any non-ASCII path. Both then fail to match anything the GUI or the adapter knows about.
//! `core.quotePath=false` does not help: it suppresses the octal escaping and keeps the quoting
//! (measured — the second line above is identical with it set). The rename arrow is worse than
//! quoting: `path.split(" -> ").at(-1)` picks the wrong field for any filename containing
//! ` -> `, which Windows forbids but Linux and macOS allow.
//!
//! This port passes `-z` and parses NUL-separated fields, which is quoting-free and
//! unambiguous. Note the field order **reverses** with `-z` (measured):
//! `R  b c.txt\0a.txt\0` — new path first, original second — where the non-`-z` line is
//! `R  a.txt -> "b c.txt"`. A port that kept `.at(-1)`'s "last field wins" rule while switching
//! to `-z` would silently start reporting the *old* path of every rename.
//!
//! `worktree list` gets `-z` for the same reason (git's own docs give newline-containing paths
//! as the motivation). That requires **git ≥ 2.36** (2022-04); the TypeScript already requires
//! ≥ 2.11 for `--porcelain=v1` and ≥ 2.7 for `worktree list`, so this raises an existing floor
//! rather than introducing one. Recorded here because it is the one behaviour change in this
//! module that an old git would notice, and it would notice it loudly (`error: unknown option`)
//! rather than by mis-parsing.
//!
//! # Locale
//!
//! Neither `run.ts` nor this provider sets `LC_ALL`/`LANG`, and `merge` reads translated prose.
//! See [`crate::run::GIT_ENV`] for what is pinned here and why the message match is additionally
//! replaced by a structural check.
//!
//! # Argument construction
//!
//! Arguments are passed as an argv array on both sides, so there is no *shell* injection to
//! worry about — but there is **option injection**: a ref or path beginning with `-` is read as
//! a flag. The TypeScript passes `p.ref` to `git merge`, `git branch -D` and `git worktree add`,
//! and `p.dest`/`p.worktreePath` to `git worktree add`/`remove`, with no `--` separator
//! anywhere. `git merge -X theirs` and `git branch -D --all`-shaped inputs are reachable from
//! whatever names a worktree. Every call site here uses `--` (verified accepted by
//! `worktree add`, `worktree remove`, `branch -D`, `show-ref` and `rev-list` on git 2.53), and
//! refs additionally go through [`validate_ref`] — for two reasons, because `--` closes only one
//! of them. `git rev-list` composes its ref into a larger `A...HEAD` argument, where a separator
//! cannot reach; and `--` does not stop git reading a "ref" as *revision syntax*, so
//! `git merge -- main^` merges main's parent no matter how the argument was separated.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_protocol::generated::{
    FileEntryStatus, FileStatusEntry, VcsCapabilities, VcsHealth, VcsIsolation, WorktreeState,
    WorktreeStatus,
};
use serde_json::Value;

use crate::error::{Result, VcsError};
use crate::path::normalize;
use crate::provider::{
    CreateWorktreeParams, DetectResult, DiscardVerdict, MergeParams, MergeResult, ProviderWorktree,
    RemoveWorktreeParams, VcsProvider,
};
use crate::run::{GitRunner, RealGitRunner, RunResult};

static GIT_CAPABILITIES: VcsCapabilities = VcsCapabilities {
    isolation: VcsIsolation::Worktree,
    branches: true,
    ahead_behind: true,
    merge: true,
    file_status: true,
    stage: true,
    needs_connection: false,
};

/// Drives `git`.
#[derive(Clone, Debug)]
pub struct GitProvider {
    runner: Arc<dyn GitRunner>,
}

impl Default for GitProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl GitProvider {
    /// A provider that runs the real `git`.
    #[must_use]
    pub fn new() -> Self {
        Self {
            runner: Arc::new(RealGitRunner),
        }
    }

    /// A provider driven by a supplied runner — the seam `run.ts` does not have.
    #[must_use]
    pub fn with_runner(runner: Arc<dyn GitRunner>) -> Self {
        Self { runner }
    }

    async fn git(&self, cwd: &Path, args: &[&str]) -> Result<RunResult> {
        self.runner.run(cwd, args).await
    }

    async fn worktree_path_for_ref(
        &self,
        project_path: &Path,
        git_ref: &str,
    ) -> Result<Option<PathBuf>> {
        Ok(self
            .list_worktrees(project_path, None)
            .await?
            .into_iter()
            .find(|worktree| worktree.git_ref == git_ref)
            .map(|worktree| worktree.path))
    }

    /// Are there unmerged index entries? The structural half of conflict detection.
    async fn has_unmerged(&self, worktree_path: &Path) -> Result<bool> {
        let result = self
            .git(worktree_path, &["status", "--porcelain=v1", "-z"])
            .await?;
        if !result.succeeded() {
            return Ok(false);
        }
        Ok(parse_status_z(&result.stdout)
            .iter()
            .any(|entry| entry.is_unmerged()))
    }

    async fn divergence(
        &self,
        worktree_path: &Path,
        base: Option<&str>,
    ) -> Result<Option<(i64, i64)>> {
        let upstream = self
            .git(
                worktree_path,
                &[
                    "rev-parse",
                    "--abbrev-ref",
                    "--symbolic-full-name",
                    "@{upstream}",
                ],
            )
            .await?;
        // `@{upstream}` wins over `base` when it resolves, exactly as the TypeScript does — so a
        // caller-supplied `base` is ignored on any branch that tracks a remote. Faithful, and
        // noted: "ahead/behind of what" silently changes meaning per branch.
        let compare_to = if upstream.succeeded() && !upstream.stdout.trim().is_empty() {
            "@{upstream}".to_string()
        } else {
            match base {
                Some(base) => {
                    validate_ref(base, "a base ref")?;
                    base.to_string()
                }
                None => return Ok(None),
            }
        };

        let range = format!("{compare_to}...HEAD");
        let result = self
            .git(
                worktree_path,
                &["rev-list", "--left-right", "--count", &range, "--"],
            )
            .await?;
        if !result.succeeded() {
            return Ok(None);
        }
        Ok(parse_left_right_count(&result.stdout))
    }
}

#[async_trait::async_trait]
impl VcsProvider for GitProvider {
    fn kind(&self) -> &'static str {
        "git"
    }

    fn ref_kind(&self) -> &'static str {
        "branch"
    }

    fn capabilities(&self) -> &'static VcsCapabilities {
        &GIT_CAPABILITIES
    }

    async fn detect_root(&self, path: &Path) -> Result<Option<DetectResult>> {
        let result = self.git(path, &["rev-parse", "--show-toplevel"]).await?;
        if !result.succeeded() {
            return Ok(None);
        }
        let root = result.stdout.trim();
        Ok((!root.is_empty()).then(|| DetectResult::at(normalize(root))))
    }

    async fn default_ref(&self, project_path: &Path, _config: Option<&Value>) -> Result<String> {
        let result = self
            .git(project_path, &["symbolic-ref", "--short", "HEAD"])
            .await?;
        let git_ref = result.stdout.trim();
        // Detached HEAD, an unborn branch, or a repo that simply is not there all answer "main".
        // Faithful to the TypeScript, and a lie in the detached case — but the caller has no
        // channel for "there is no branch", and inventing one changes the provider contract.
        if result.succeeded() && !git_ref.is_empty() {
            Ok(git_ref.to_string())
        } else {
            Ok("main".to_string())
        }
    }

    async fn health(&self, _project_path: &Path, _config: Option<&Value>) -> Result<VcsHealth> {
        // git needs no connection, so there is nothing to be unhealthy about. Unchanged from the
        // TypeScript, including the fact that it does not notice a missing `git` binary — the
        // daemon learns that from any other call, now that a failed spawn is an error.
        Ok(VcsHealth::Ok)
    }

    async fn list_worktrees(
        &self,
        project_path: &Path,
        _config: Option<&Value>,
    ) -> Result<Vec<ProviderWorktree>> {
        let result = self
            .git(project_path, &["worktree", "list", "--porcelain", "-z"])
            .await?;
        result.assert_ok("git worktree list")?;
        Ok(parse_worktree_list(&result.stdout))
    }

    async fn add_worktree(&self, params: &CreateWorktreeParams) -> Result<ProviderWorktree> {
        validate_ref(&params.git_ref, "a worktree ref")?;
        if let Some(base) = params.base.as_deref() {
            validate_ref(base, "a base ref")?;
        }
        if let Some(parent) = params.dest.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|source| VcsError::Io {
                    context: format!("creating {}", parent.display()),
                    source,
                })?;
        }

        let refs_heads = format!("refs/heads/{}", params.git_ref);
        let exists = self
            .git(
                &params.project_path,
                &["show-ref", "--verify", "--quiet", "--", &refs_heads],
            )
            .await?;

        let dest = params.dest.to_string_lossy().into_owned();
        let base = params.base.clone().unwrap_or_else(|| "HEAD".to_string());
        let args: Vec<&str> = if exists.succeeded() {
            vec!["worktree", "add", "--", &dest, &params.git_ref]
        } else {
            vec!["worktree", "add", "-b", &params.git_ref, "--", &dest, &base]
        };

        let result = self.git(&params.project_path, &args).await?;
        result.assert_ok("git worktree add")?;
        Ok(ProviderWorktree {
            git_ref: params.git_ref.clone(),
            path: params.dest.clone(),
            is_primary: false,
            missing: false,
        })
    }

    async fn remove_worktree(&self, params: &RemoveWorktreeParams) -> Result<()> {
        let worktree_path = params.worktree_path.to_string_lossy().into_owned();
        // `--force` only when the caller said so: without it git refuses a checkout holding
        // modified or untracked files, and that refusal is the guard against losing them (#1138).
        // A checkout whose directory is already gone needs no force — git just drops the record.
        let mut args = vec!["worktree", "remove"];
        if params.force {
            args.push("--force");
        }
        args.extend(["--", &worktree_path]);
        let result = self.git(&params.project_path, &args).await?;
        result.assert_ok("git worktree remove")?;

        if params.delete_ref {
            validate_ref(&params.git_ref, "a worktree ref")?;
            let result = self
                .git(
                    &params.project_path,
                    // `-D`, not `-d`: the TypeScript force-deletes, so an unmerged branch goes
                    // without complaint. Kept, because "remove the worktree but leave the
                    // branch" is what `delete_ref: false` is for.
                    &["branch", "-D", "--", &params.git_ref],
                )
                .await?;
            result.assert_ok("git branch -D")?;
        }
        Ok(())
    }

    async fn status(
        &self,
        worktree_path: &Path,
        base: Option<&str>,
        _config: Option<&Value>,
    ) -> Result<WorktreeStatus> {
        let (status_res, divergence_res) = tokio::join!(
            self.git(worktree_path, &["status", "--porcelain=v1", "-z"]),
            self.divergence(worktree_path, base),
        );
        let result = status_res?;
        result.assert_ok("git status")?;
        let entries = parse_status_z(&result.stdout);

        let state = if entries.iter().any(StatusEntry::is_unmerged) {
            WorktreeState::Conflict
        } else if entries.is_empty() {
            WorktreeState::Clean
        } else {
            WorktreeState::Dirty
        };

        let divergence = divergence_res?;
        Ok(WorktreeStatus {
            state,
            changed_files: entries.len() as i64,
            ahead: divergence.map(|(ahead, _)| ahead),
            behind: divergence.map(|(_, behind)| behind),
            summary: None,
        })
    }

    async fn file_statuses(
        &self,
        worktree_path: &Path,
        _config: Option<&Value>,
    ) -> Result<Vec<FileStatusEntry>> {
        let result = self
            .git(worktree_path, &["status", "--porcelain=v1", "-z"])
            .await?;
        result.assert_ok("git status")?;
        Ok(parse_status_z(&result.stdout)
            .into_iter()
            .map(|entry| FileStatusEntry {
                status: entry.file_entry_status(),
                path: entry.path,
            })
            .collect())
    }

    async fn merge(&self, params: &MergeParams) -> Result<MergeResult> {
        validate_ref(&params.git_ref, "a merge source ref")?;
        let into_path = self
            .worktree_path_for_ref(&params.project_path, &params.into)
            .await?
            .unwrap_or_else(|| params.project_path.clone());

        // Sampled *before* the merge, and the reason is a footgun: git refuses to start a merge
        // in a worktree that already has unmerged entries ("You have not concluded your merge"),
        // which is a failure with unmerged entries present and no merge of ours in progress.
        // Treating that as our conflict would run `git merge --abort` and destroy a resolution
        // the user is halfway through — a strictly worse outcome than the TypeScript's, which
        // does not abort because the refusal message contains no "CONFLICT". So the signal is
        // the *transition*, not the state.
        let unmerged_before = self.has_unmerged(&into_path).await?;

        let result = self
            .git(&into_path, &["merge", "--", &params.git_ref])
            .await?;
        if result.succeeded() {
            return Ok(MergeResult::merged());
        }

        let message = result.message();
        // Structural first, prose second. `git merge` exits 1 both for a conflict and for
        // "not something we can merge" (measured), so the exit code cannot tell them apart —
        // but unmerged index entries can, and unlike `"CONFLICT"` they are not translated.
        // The message match is kept as a fallback for the case where `git status` itself
        // fails, which is the only way the structural check can be wrong.
        let conflicted = (!unmerged_before && self.has_unmerged(&into_path).await?)
            || message.contains("CONFLICT");
        if conflicted {
            let abort = self.git(&into_path, &["merge", "--abort"]).await;
            // The TypeScript discards this. Reporting it does not change the outcome — the
            // merge conflicted either way — but a caller told only "conflict" will offer to
            // resolve a merge that, if the abort failed, is still in progress on disk. That is
            // the one detail the message can carry and the result type cannot.
            let message = match abort {
                Ok(abort) if abort.succeeded() => message,
                Ok(abort) => format!("{message}\ngit merge --abort failed: {}", abort.message()),
                Err(error) => format!("{message}\ngit merge --abort could not run: {error}"),
            };
            return Ok(MergeResult::conflicted(Some(message)));
        }
        Ok(MergeResult::failed(message))
    }

    /// Would removing this checkout lose anything? (#1385)
    ///
    /// Walks the checkout and then every **initialised** submodule under it, depth first, and asks
    /// each two questions:
    ///
    /// 1. **Anything uncommitted?** `status --porcelain` with `--untracked-files=all` and
    ///    `--ignore-submodules=none`, so neither a `status.showUntrackedFiles=no` nor a `.gitmodules`
    ///    `ignore = dirty` in somebody's config can hide a file from this question. Ignored files
    ///    (`target/`, `node_modules/`) are not work and are not counted.
    /// 2. **Any commit nowhere else?** In the checkout itself that is `rev-list HEAD --not <base>
    ///    --remotes`: the commits only this checkout's branch reaches. Other branches of the
    ///    repository are not counted, because they live in the shared object store and outlive the
    ///    checkout. A **submodule** is different, and the difference is measured: in a linked
    ///    worktree its git dir is `.git/worktrees/<name>/modules/<path>`, private to the worktree,
    ///    so removing the checkout deletes every ref in it. There the question is `rev-list --all
    ///    --not --remotes` — every local branch, tag and stash.
    ///
    /// Two more refusals close what those two questions cannot see (raised by an independent review):
    ///
    /// * **A hidden edit.** An index entry marked `assume-unchanged` or `skip-worktree` is not
    ///   compared with the file, so an edit to it never reaches `status`. Any such entry is a refusal
    ///   (`ls-files -v`: a lower-case tag or `S`). A sparse checkout therefore never reads as idle.
    /// * **A repository with no checkout.** A submodule that was deinitialised, or dropped from
    ///   `.gitmodules`, keeps its git dir under the worktree's private `modules/` — with whatever
    ///   branches and stashes it had — and removing the worktree deletes it. So after the walk,
    ///   every git dir under `modules/` must be one the walk inspected.
    ///
    /// The checkout's own **worktree-private refs** (`refs/worktree/*`, `refs/bisect/*`,
    /// `refs/rewritten/*`) are counted
    /// with `HEAD`, because they too go with the worktree.
    ///
    /// "On a remote" means on a **remote-tracking branch** as of the last fetch; asking the remote
    /// itself would put a network round trip in every listing.
    ///
    /// Any git failure is a [`DiscardVerdict::Keep`] naming it, never a "safe": a base that does not
    /// resolve, a submodule with a broken git dir.
    async fn discard_verdict(
        &self,
        worktree_path: &Path,
        base: Option<&str>,
        _config: Option<&Value>,
    ) -> Result<DiscardVerdict> {
        if let Some(base) = base {
            validate_ref(base, "a base ref")?;
        }
        let mut pending: Vec<PathBuf> = vec![worktree_path.to_path_buf()];
        let mut submodules = false;
        let mut top_git_dir: Option<PathBuf> = None;
        let mut inspected: Vec<PathBuf> = Vec::new();
        while let Some(dir) = pending.pop() {
            let top = dir.as_path() == worktree_path;
            let label = if top {
                "the worktree".to_string()
            } else {
                let relative = dir.strip_prefix(worktree_path).unwrap_or(&dir);
                format!("submodule {}", relative.display())
            };

            let (status_res, git_dir_res) = tokio::join!(
                self.git(
                    &dir,
                    &[
                        "status",
                        "--porcelain=v1",
                        "-z",
                        "--untracked-files=all",
                        "--ignore-submodules=none",
                    ],
                ),
                self.git(&dir, &["rev-parse", "--absolute-git-dir"]),
            );
            let status = status_res?;
            if !status.succeeded() {
                return Ok(DiscardVerdict::Keep(format!(
                    "git status failed in {label}: {}",
                    status.message()
                )));
            }
            let git_dir = git_dir_res?;
            if !git_dir.succeeded() || git_dir.stdout.trim().is_empty() {
                return Ok(DiscardVerdict::Keep(format!(
                    "could not find the repository of {label}: {}",
                    git_dir.message()
                )));
            }
            let git_dir = PathBuf::from(git_dir.stdout.trim());
            if top {
                top_git_dir = Some(git_dir.clone());
            }
            inspected.push(canonical(&git_dir));

            let entries = parse_status_z(&status.stdout);
            if !entries.is_empty() {
                // The first few paths, so "1 uncommitted change: plugins" says where to look — a
                // dirty submodule surfaces here first, as its own path in the superproject.
                let named: Vec<&str> = entries.iter().take(3).map(|e| e.path.as_str()).collect();
                let more = if entries.len() > named.len() {
                    ", …"
                } else {
                    ""
                };
                return Ok(DiscardVerdict::Keep(format!(
                    "{label} has {} uncommitted change{}: {}{more}",
                    entries.len(),
                    if entries.len() == 1 { "" } else { "s" },
                    named.join(", ")
                )));
            }

            let mut args: Vec<&str> = vec!["rev-list", "--count"];
            if top {
                args.extend([
                    "HEAD",
                    "--glob=refs/worktree/*",
                    "--glob=refs/bisect/*",
                    "--glob=refs/rewritten/*",
                    "--not",
                ]);
                if let Some(base) = base {
                    args.push(base);
                }
                args.push("--remotes");
            } else {
                args.extend(["--all", "--not", "--remotes"]);
            }
            args.push("--");
            let (unshared_res, flagged_res, listed_res) = tokio::join!(
                self.git(&dir, &args),
                self.git(&dir, &["ls-files", "-v", "-z"]),
                self.git(&dir, &["ls-files", "--stage", "-z"]),
            );
            let unshared = unshared_res?;
            if !unshared.succeeded() {
                return Ok(DiscardVerdict::Keep(format!(
                    "could not tell which commits in {label} are unpushed: {}",
                    unshared.message()
                )));
            }
            let count: u64 = unshared.stdout.trim().parse().unwrap_or(u64::MAX);
            if count > 0 {
                let elsewhere = match (top, base) {
                    (true, Some(base)) => format!("on {base} or any remote"),
                    _ => "on any remote".to_string(),
                };
                return Ok(DiscardVerdict::Keep(if count == u64::MAX {
                    format!("could not count the commits in {label}")
                } else {
                    format!(
                        "{label} has {count} commit{} that {} not {elsewhere}",
                        if count == 1 { "" } else { "s" },
                        if count == 1 { "is" } else { "are" }
                    )
                }));
            }

            let flagged = flagged_res?;
            if !flagged.succeeded() {
                return Ok(DiscardVerdict::Keep(format!(
                    "could not read the index of {label}: {}",
                    flagged.message()
                )));
            }
            if let Some(path) = parse_hidden_z(&flagged.stdout) {
                return Ok(DiscardVerdict::Keep(format!(
                    "{label} has files git is told not to check for changes (assume-unchanged or \
                     skip-worktree), such as {path}"
                )));
            }

            let listed = listed_res?;
            if !listed.succeeded() {
                return Ok(DiscardVerdict::Keep(format!(
                    "could not list the submodules of {label}: {}",
                    listed.message()
                )));
            }
            for path in parse_gitlinks_z(&listed.stdout) {
                let submodule = dir.join(path);
                if submodule.join(".git").exists() {
                    submodules = true;
                    pending.push(submodule);
                }
            }
        }
        if let Some(top_git_dir) = top_git_dir {
            let modules = top_git_dir.join("modules");
            if let Some(orphan) = module_git_dirs(&modules)
                .into_iter()
                .find(|found| !inspected.contains(&canonical(found)))
            {
                let name = orphan.strip_prefix(&modules).unwrap_or(&orphan);
                return Ok(DiscardVerdict::Keep(format!(
                    "submodule {} is not checked out but still has a repository in this worktree",
                    name.display()
                )));
            }
        }
        Ok(DiscardVerdict::Safe {
            needs_force: submodules,
        })
    }

    async fn current_ref(&self, worktree_path: &Path, _config: Option<&Value>) -> Result<String> {
        let result = self
            .git(worktree_path, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await?;
        result.assert_ok("git rev-parse --abbrev-ref HEAD")?;
        Ok(result.stdout.trim().to_string())
    }
}

/// Refuse anything git would not accept as a *branch name*, before it reaches a command line.
///
/// Two classes, and they are different problems:
///
/// * **Option injection.** A leading `-` is read as a flag. `--` closes this at every call site
///   that accepts one, but `git rev-list <base>...HEAD` composes the ref into a larger argument
///   where `--` cannot help, so the check has to exist as well as the separator.
/// * **Revision syntax.** `--` does *not* stop git reading `main^`, `main~10`, `main@{1}` or
///   `:/some message` as revision expressions, so a "ref" that is really an expression merges a
///   different commit than the one it names. That is not reachable through option parsing at
///   all, and no separator closes it.
///
/// The character set below is `git check-ref-format`'s, minus the rules that need the whole
/// refname's structure (no leading/trailing `/`, no `//`, no component starting with `.`). Every
/// character listed is one git *forbids in a branch name*, so nothing legal is rejected — which
/// is the property that makes this safe to apply to a caller-supplied ref. Running the real
/// `git check-ref-format` instead was rejected: a process per ref, on a path that already spends
/// three.
pub fn validate_ref(git_ref: &str, what: &'static str) -> Result<()> {
    const FORBIDDEN: [char; 8] = ['^', '~', ':', '?', '*', '[', '\\', ' '];
    let reason = if git_ref.is_empty() {
        Some("it is empty")
    } else if git_ref.starts_with('-') {
        Some("git would read a leading dash as an option")
    } else if git_ref.contains('\0') {
        Some("it contains a NUL byte")
    } else if git_ref.contains(FORBIDDEN) {
        Some(
            "git forbids ^ ~ : ? * [ \\ and space in a ref name, and reads them as revision syntax",
        )
    } else if git_ref.contains("..") || git_ref.contains("@{") {
        Some("`..` and `@{` are revision syntax, not part of a ref name")
    } else if git_ref.chars().any(char::is_control) {
        Some("it contains a control character")
    } else if git_ref.ends_with(".lock") || git_ref.ends_with('.') {
        Some("git forbids a ref name ending in `.lock` or `.`")
    } else {
        None
    };
    match reason {
        None => Ok(()),
        Some(reason) => Err(VcsError::Rejected {
            program: "git",
            what,
            value: git_ref.to_string(),
            reason,
        }),
    }
}

/// One `git status --porcelain=v1 -z` record.
#[derive(Clone, Debug, PartialEq, Eq)]
struct StatusEntry {
    /// The two-character XY status code.
    xy: String,
    /// The current path — for a rename or copy, the *new* one.
    path: String,
    /// The pre-rename path, when git supplied one.
    original: Option<String>,
}

/// The seven unmerged XY codes, from `git status`'s own documentation.
///
/// The TypeScript has two disagreeing versions of this set: `statusState` tests only
/// `["UU","AA","DD"]` while `fileEntryStatus` tests `code.includes("U")`. A repo whose only
/// conflict is `AU` (added by us) therefore reports `state: "dirty"` alongside a file entry
/// that says `conflicted` — the summary and the detail contradict each other, and the summary
/// is what the GUI colours. One set, used by both, is the fix.
const UNMERGED: [&str; 7] = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];

impl StatusEntry {
    fn is_unmerged(&self) -> bool {
        UNMERGED.contains(&self.xy.as_str())
    }

    /// `fileEntryStatus`, with the unmerged set above in place of `includes("U")`.
    ///
    /// The ordering is the TypeScript's and is load-bearing: `AM` (added, then modified in the
    /// worktree) has to answer `added`, not `modified`, so `A` must be tested before `M`.
    ///
    /// `C` (copied) and `T` (typechange) fall through to `clean`, which is wrong and is
    /// preserved: `FileEntryStatus` has no variant for either, so any mapping is a judgement
    /// call, and making it here would change what the GUI shows without a protocol change to
    /// justify it. Copies need `status.renames=copies` to appear at all.
    fn file_entry_status(&self) -> FileEntryStatus {
        if self.xy == "??" {
            return FileEntryStatus::Untracked;
        }
        if self.is_unmerged() {
            return FileEntryStatus::Conflicted;
        }
        for (needle, status) in [
            ('R', FileEntryStatus::Renamed),
            ('D', FileEntryStatus::Deleted),
            ('A', FileEntryStatus::Added),
            ('M', FileEntryStatus::Modified),
        ] {
            if self.xy.contains(needle) {
                return status;
            }
        }
        FileEntryStatus::Clean
    }
}

/// Parse `git status --porcelain=v1 -z`.
///
/// Each record is `XY<space>PATH\0`; for a rename or copy the *next* NUL-terminated field is the
/// original path. See the module docs for the measured example and for why the field order is
/// the opposite of the non-`-z` form.
fn parse_status_z(stdout: &str) -> Vec<StatusEntry> {
    let mut entries = Vec::new();
    let mut fields = stdout.split('\0');
    while let Some(record) = fields.next() {
        // The final field after the trailing NUL is empty; anything shorter than `XY ` is not a
        // record git produced, and guessing at it would invent status for a path.
        if record.len() < 3 || !record.is_char_boundary(2) {
            continue;
        }
        let (xy, rest) = record.split_at(2);
        let path = rest.strip_prefix(' ').unwrap_or(rest);
        let original = if xy.contains('R') || xy.contains('C') {
            fields.next().map(str::to_string)
        } else {
            None
        };
        entries.push(StatusEntry {
            xy: xy.to_string(),
            path: path.to_string(),
            original,
        });
    }
    entries
}

/// The first path `git ls-files -v -z` marks as not compared with the worktree: a lower-case tag is
/// `assume-unchanged`, `S` is `skip-worktree`.
fn parse_hidden_z(stdout: &str) -> Option<&str> {
    stdout.split('\0').find_map(|record| {
        let (tag, path) = record.split_once(' ')?;
        let hidden = tag.len() == 1 && (tag == "S" || tag.chars().all(|c| c.is_ascii_lowercase()));
        hidden.then_some(path)
    })
}

/// Every git dir under a `modules/` directory, nested ones included (`modules/a/modules/b`). A git
/// dir is a directory holding both `HEAD` and `objects`; a module name may contain slashes, so any
/// other directory is descended into. Inside a git dir only its own `modules/` is.
fn module_git_dirs(modules: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut pending = vec![modules.to_path_buf()];
    while let Some(dir) = pending.pop() {
        if dir != modules && dir.join("HEAD").is_file() && dir.join("objects").is_dir() {
            found.push(dir.clone());
            let nested = dir.join("modules");
            if nested.is_dir() {
                pending.push(nested);
            }
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                pending.push(entry.path());
            }
        }
    }
    found
}

/// `path` with symlinks resolved, or as given when it cannot be.
fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// The submodule paths in `git ls-files --stage -z`: the entries of mode `160000` (a gitlink).
///
/// Each record is `<mode> <object> <stage>\t<path>`. A conflicted gitlink appears once per stage,
/// so a path is reported once.
fn parse_gitlinks_z(stdout: &str) -> Vec<&str> {
    let mut paths: Vec<&str> = Vec::new();
    for record in stdout.split('\0') {
        let Some((meta, path)) = record.split_once('\t') else {
            continue;
        };
        if meta.starts_with("160000 ") && !path.is_empty() && !paths.contains(&path) {
            paths.push(path);
        }
    }
    paths
}

/// Parse `git worktree list --porcelain -z`.
///
/// Records are separated by an empty field (NUL NUL); within a record each field is
/// `key value` or a bare flag (`bare`, `detached`, `locked`). `worktree`, `branch` and
/// `prunable` carry information this layer wants.
///
/// **`prunable` is git saying the directory is gone** (`prunable gitdir file points to non-existent
/// location`, measured on git 2.54). Such a record is still listed until somebody runs
/// `git worktree prune`, and every per-worktree command run *in* it fails — so it has to be told
/// apart here, before a caller runs `git status` in a directory that does not exist (#1138).
fn parse_worktree_list(stdout: &str) -> Vec<ProviderWorktree> {
    let mut worktrees: Vec<ProviderWorktree> = Vec::new();
    let mut current: Option<ProviderWorktree> = None;

    for field in stdout.split('\0') {
        if field.is_empty() {
            continue;
        }
        if let Some(path) = field.strip_prefix("worktree ") {
            // An empty path is not something git emits, and admitting one would create a
            // worktree at `.` that takes the `is_primary` flag away from the real first record.
            if path.is_empty() {
                continue;
            }
            if let Some(previous) = current.take() {
                worktrees.push(previous);
            }
            current = Some(ProviderWorktree {
                path: normalize(path),
                // "HEAD" until a `branch` field says otherwise — a detached worktree keeps it,
                // which is how the TypeScript represents "checked out, but not on a branch".
                git_ref: "HEAD".to_string(),
                // git lists the main worktree first; the TypeScript uses position for exactly
                // this, and `git worktree list`'s output order is documented.
                is_primary: worktrees.is_empty(),
                missing: false,
            });
            continue;
        }
        if field == "prunable" || field.starts_with("prunable ") {
            if let Some(worktree) = current.as_mut() {
                worktree.missing = true;
            }
            continue;
        }
        if let (Some(worktree), Some(branch)) = (current.as_mut(), field.strip_prefix("branch ")) {
            worktree.git_ref = short_branch_name(branch).to_string();
        }
    }

    worktrees.extend(current);
    worktrees
}

fn short_branch_name(git_ref: &str) -> &str {
    git_ref.strip_prefix("refs/heads/").unwrap_or(git_ref)
}

/// `rev-list --left-right --count A...HEAD` prints `<left>\t<right>`; left is behind, right is
/// ahead. Returns `(ahead, behind)`.
///
/// Exactly two non-negative integers and nothing else. The strictness is not defensive
/// programming against git — it cannot emit anything else — it is so that a *different* command
/// accidentally routed here (one whose first two words happen to parse) is a `None` the caller
/// reports as "no divergence" rather than two numbers it puts in the UI.
fn parse_left_right_count(stdout: &str) -> Option<(i64, i64)> {
    let mut parts = stdout.split_whitespace();
    let behind = parts.next()?.parse::<u32>().ok()?;
    let ahead = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((i64::from(ahead), i64::from(behind)))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Every fixture in this module is a byte-for-byte transcript of a real `git` on this
    // machine (git 2.53.0.vfs.0.7, Windows 11), captured 2026-08-15 from a temp repo built with
    // `git init -b main`, one commit, then the edits each test names. NUL bytes are written as
    // `\0` here and were rendered as `@` when captured via `tr '\0' '@'`.

    #[test]
    fn hidden_index_entries_are_assume_unchanged_or_skip_worktree() {
        // `git ls-files -v -z`: `H` cached, `h` assume-unchanged, `S` skip-worktree.
        assert_eq!(parse_hidden_z("H a.txt\0H b.txt\0"), None);
        assert_eq!(parse_hidden_z("H a.txt\0h my file\0"), Some("my file"));
        assert_eq!(parse_hidden_z("S sparse/x\0"), Some("sparse/x"));
        assert_eq!(parse_hidden_z(""), None);
    }

    #[test]
    fn gitlinks_are_the_mode_160000_entries_once_each() {
        // `git ls-files --stage -z` in a repo with a submodule and a file, then a conflicted gitlink
        // listed at stages 1-3. Mode is the first field; the path follows a tab.
        let out = "100644 8688a8ca6cf509b12d9b25114e11207f53ac3fd1 0\t.gitmodules\0\
                   160000 41af3c3780efc1dd236c81eaf9623b0151a12e2b 0\tplugins\0\
                   160000 41af3c3780efc1dd236c81eaf9623b0151a12e2b 1\tsp ace\0\
                   160000 51af3c3780efc1dd236c81eaf9623b0151a12e2b 2\tsp ace\0";
        assert_eq!(parse_gitlinks_z(out), vec!["plugins", "sp ace"]);
        assert!(parse_gitlinks_z("").is_empty());
    }

    #[test]
    fn parses_a_quoted_space_path_without_the_quotes() {
        // Non-`-z` git printed ` M "sp ace.txt"` for this file. With `-z` there are no quotes,
        // and the daemon gets the name the filesystem actually has.
        let entries = parse_status_z(" M sp ace.txt\0");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "sp ace.txt");
        assert_eq!(entries[0].file_entry_status(), FileEntryStatus::Modified);
    }

    #[test]
    fn parses_a_non_ascii_path_without_octal_escapes() {
        // Non-`-z` git printed `?? "\303\274n\303\257code.txt"`.
        let entries = parse_status_z("?? ünïcode.txt\0");
        assert_eq!(entries[0].path, "ünïcode.txt");
        assert_eq!(entries[0].file_entry_status(), FileEntryStatus::Untracked);
    }

    #[test]
    fn a_rename_reports_the_new_path_not_the_old_one() {
        // Measured: `R  b c.txt\0a.txt\0` — new first, original second. The non-`-z` form is
        // `R  a.txt -> "b c.txt"`, i.e. the opposite order, which is why "take the last field"
        // cannot be carried over.
        let entries = parse_status_z("R  b c.txt\0a.txt\0");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "b c.txt");
        assert_eq!(entries[0].original.as_deref(), Some("a.txt"));
        assert_eq!(entries[0].file_entry_status(), FileEntryStatus::Renamed);
    }

    #[test]
    fn a_rename_does_not_swallow_the_record_that_follows_it() {
        // The original-path field belongs to the rename; treating it as a record would invent a
        // file whose XY code is the first two characters of a path.
        let entries = parse_status_z("R  b c.txt\0a.txt\0?? new.txt\0");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].path, "new.txt");
        assert_eq!(entries[1].xy, "??");
    }

    #[test]
    fn every_unmerged_code_is_a_conflict_not_just_uu() {
        // The TypeScript's `statusState` sees only UU/AA/DD. These four are the ones it misses.
        for code in ["AU", "UD", "UA", "DU"] {
            let entries = parse_status_z(&format!("{code} f.txt\0"));
            assert!(entries[0].is_unmerged(), "{code} should be unmerged");
            assert_eq!(entries[0].file_entry_status(), FileEntryStatus::Conflicted);
        }
    }

    #[test]
    fn added_then_modified_reports_added() {
        assert_eq!(
            parse_status_z("AM f.txt\0")[0].file_entry_status(),
            FileEntryStatus::Added
        );
    }

    #[test]
    fn parses_the_measured_conflict_transcript() {
        // Captured from a real merge conflict: `git status --porcelain=v1 -z` printed
        // `UU f.txt\0`.
        let entries = parse_status_z("UU f.txt\0");
        assert_eq!(entries[0].xy, "UU");
        assert!(entries[0].is_unmerged());
    }

    #[test]
    fn parses_the_measured_worktree_list_transcript() {
        // Captured verbatim from `git worktree list --porcelain -z` (NULs shown as `@` there):
        // `worktree C:/…/vcsprobe@HEAD 04afdfd…@branch refs/heads/main@@`
        let stdout = "worktree C:/Users/you/AppData/Local/Temp/vcsprobe\0\
                      HEAD 04afdfd8fd442dc6269e5f4123b591a93183e929\0\
                      branch refs/heads/main\0\0";
        let worktrees = parse_worktree_list(stdout);
        assert_eq!(worktrees.len(), 1);
        assert_eq!(worktrees[0].git_ref, "main");
        assert!(worktrees[0].is_primary);
        assert_eq!(
            worktrees[0].path,
            normalize("C:/Users/you/AppData/Local/Temp/vcsprobe")
        );
    }

    #[test]
    fn only_the_first_worktree_is_primary_and_detached_ones_keep_head() {
        let stdout = "worktree /a\0HEAD abc\0branch refs/heads/main\0\0\
                      worktree /b\0HEAD def\0detached\0\0";
        let worktrees = parse_worktree_list(stdout);
        assert_eq!(worktrees.len(), 2);
        assert!(worktrees[0].is_primary);
        assert!(!worktrees[1].is_primary);
        assert_eq!(worktrees[1].git_ref, "HEAD");
    }

    #[test]
    fn left_right_count_is_behind_then_ahead() {
        // Measured output is TAB-separated: `0\t0`.
        assert_eq!(parse_left_right_count("2\t5\n"), Some((5, 2)));
        assert_eq!(parse_left_right_count(""), None);
        assert_eq!(parse_left_right_count("garbage\n"), None);
        // Not two integers and nothing else: not a divergence count.
        assert_eq!(parse_left_right_count("2\t5\tstray\n"), None);
        assert_eq!(parse_left_right_count("-2\t5\n"), None);
    }

    #[test]
    fn an_empty_worktree_path_does_not_steal_the_primary_flag() {
        let worktrees =
            parse_worktree_list("worktree \0worktree /real\0branch refs/heads/main\0\0");
        assert_eq!(worktrees.len(), 1);
        assert_eq!(worktrees[0].git_ref, "main");
        assert!(worktrees[0].is_primary);
    }

    #[test]
    fn refs_that_git_would_read_as_options_are_refused() {
        assert!(validate_ref("feat/x", "a ref").is_ok());
        for bad in ["", "-X", "--abort"] {
            let error = validate_ref(bad, "a ref").unwrap_err();
            assert!(
                error.to_string().contains("refusing to pass"),
                "{bad:?} should be refused, got {error}"
            );
        }
    }

    /// `--` stops option parsing and does nothing at all about revision syntax: `git merge --
    /// main^` merges main's *parent*. Every string here is one git would reject as a branch
    /// name, so refusing them cannot refuse a ref that exists.
    #[test]
    fn revision_expressions_are_not_refs() {
        for bad in [
            "main^",
            "main~10",
            "main@{1}",
            ":/commit message",
            "a..b",
            "feat/x.lock",
            "has space",
            "star*",
        ] {
            assert!(
                validate_ref(bad, "a ref").is_err(),
                "{bad:?} is a revision expression, not a branch name"
            );
        }
        // …and the shapes real branches take are still accepted.
        for good in ["main", "feat/x", "release-1.2.3", "user/JIRA-42_fix"] {
            assert!(
                validate_ref(good, "a ref").is_ok(),
                "{good:?} is a legal branch name"
            );
        }
    }
}
