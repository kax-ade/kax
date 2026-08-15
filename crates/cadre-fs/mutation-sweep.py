#!/usr/bin/env python3
"""Break each security fence on purpose; confirm the named test goes red.

A test written after the code it tests is a description, not a fence. This script turns each
claim into a measurement: apply one surgical mutation, run only the test that is supposed to
catch it, and require a FAIL. A mutation that leaves the suite green means the test is
decorative, and no report should cite it.

    python mutation-sweep.py            # all
    python mutation-sweep.py 3 7        # a subset, by index
"""
import subprocess
import sys
import pathlib

ROOT = pathlib.Path(__file__).parent
WS = ROOT.parent

MUTATIONS = [
    ("is_under_root drops the separator before the prefix test",
     "src/paths.rs",
     'p.starts_with(&format!("{r}/"))',
     'p.starts_with(&r)',
     "paths::tests::sibling_sharing_the_roots_prefix_is_not_under_it"),

    ("normalize_path silently drops a leading ..",
     "src/paths.rs",
     'if out.last().is_none_or(|last| *last == "..") {\n                    out.push("..");',
     'if false {\n                    out.push("..");',
     "paths::tests::leading_dotdot_survives_because_dropping_it_would_hide_an_escape"),

    ("classify calls a rooted-but-driveless Windows path absolute, as Node does",
     "src/paths.rs",
     "    // `\\\\server\\share\\...`. The share component must be present",
     "    if sep(0) { return PathKind::Absolute; }\n    // `\\\\server\\share\\...`. The share component must be present",
     "paths::tests::windows_rooted_without_a_drive_is_relative_here_and_absolute_in_node"),

    ("verbatim and device prefixes are accepted",
     "src/paths.rs",
     'return PathKind::Unsupported("verbatim and device paths are not accepted");',
     'return PathKind::Absolute;',
     "paths::tests::windows_verbatim_and_device_paths_are_refused_outright"),

    ("the reserved-device-name check is removed from authorize",
     "src/authorizer.rs",
     'if paths::has_reserved_device_component(self.flavor, &absolute) {',
     'if false && paths::has_reserved_device_component(self.flavor, &absolute) {',
     "authorizer::tests::windows_device_names_are_refused_even_though_containment_accepts_them"),

    ("a name that exists and will not resolve is treated as absent",
     "src/authorizer.rs",
     'if self.probe.exists(&probe).await {\n                        return None;\n                    }',
     'if false {\n                        return None;\n                    }',
     "authorizer::tests::refuses_a_name_that_exists_but_will_not_resolve"),

    ("real_contains fails open when a side will not resolve",
     "src/authorizer.rs",
     'let (Some(real_root), Some(real_path)) = (real_root, real_path) else {\n            return false;\n        };',
     'let (Some(real_root), Some(real_path)) = (real_root, real_path) else {\n            return true;\n        };',
     "authorizer::tests::refuses_a_name_that_exists_but_will_not_resolve"),

    ("the read-only-role check runs before containment",
     "src/authorizer.rs",
     '        // Unlike the TypeScript, a path that is not fully qualified',
     '        if access == FsAccess::Write && !can_write(Some(role)) {\n            return FsDecision::denied(FsDenialReason::ReadOnlyRole);\n        }\n        // Unlike the TypeScript, a path that is not fully qualified',
     "authorizer::tests::an_observer_outside_the_roots_gets_the_root_answer_not_the_role_answer"),

    # The TypeScript's actual behaviour, reintroduced: `resolve(path)` against the process cwd.
    ("a relative path is resolved against the daemon's cwd, as the TypeScript does",
     "src/authorizer.rs",
     'PathKind::Relative | PathKind::Unsupported(_) => {\n                return FsDecision::denied(FsDenialReason::OutsideRoots)\n            }',
     'PathKind::Relative | PathKind::Unsupported(_) => {\n                let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();\n                paths::lexical_resolve(self.flavor, &paths::join_child(self.flavor, &cwd, path))\n            }',
     "authorizer::tests::a_relative_path_is_not_resolved_against_the_daemons_own_working_directory"),

    ("roots_for reveals every grant to a caller with no role",
     "src/authorizer.rs",
     'if self.role_of(requester).is_none() {\n            return Vec::new();\n        }',
     '',
     "authorizer::tests::roots_for_hides_every_grant_from_a_caller_with_no_role"),

    ("the root list is read before the role is resolved",
     "src/authorizer.rs",
     'let Some(role) = self.role_of(requester) else {\n            return FsDecision::denied(FsDenialReason::NoRole);\n        };',
     'let _early = (self.roots_of)();\n        let Some(role) = self.role_of(requester) else {\n            return FsDecision::denied(FsDenialReason::NoRole);\n        };',
     "authorizer::tests::a_caller_with_no_role_is_refused_before_any_root_is_consulted"),

    ("a missing authorizer serves the request instead of refusing it",
     "src/manager.rs",
     'return Some(denial(FsDenialReason::NoPolicy, path));',
     'return None;',
     "everything_is_refused_when_no_policy_is_configured_at_all"),

    ("refuse_relative accepts anything",
     "src/manager.rs",
     'fn refuse_relative(&self, path: &str) -> Option<FsError> {',
     'fn refuse_relative(&self, path: &str) -> Option<FsError> {\n        #[allow(unreachable_code)] if true { return None; }',
     "a_relative_path_is_refused_without_being_resolved_against_the_daemons_cwd"),

    ("a rejected transfer keeps buffering",
     "src/manager.rs",
     'fn reject(pending: &mut PendingWrite, error: FsError) {\n    pending.chunks.clear();\n    pending.bytes = 0;',
     'fn reject(pending: &mut PendingWrite, error: FsError) {',
     "does_not_keep_buffering_after_a_transfer_has_been_refused"),

    ("a contradictory final chunk is honoured",
     "src/manager.rs",
     '(true, Some(previous_final)) if previous_final != seq => {',
     '(true, Some(previous_final)) if false && previous_final != seq => {',
     "refuses_a_second_contradictory_final_chunk_rather_than_writing_a_prefix"),

    ("the rename target is not authorized, only the source",
     "src/manager.rs",
     'None => self.refuse_path(&command.to, &to, FsAccess::Write, ctx).await,',
     'None => None,',
     "a_rename_whose_source_is_granted_but_whose_target_is_not_is_refused"),

    ("in-flight requests are keyed by request id alone",
     "src/requests.rs",
     'format!("{connection_id}{KEY_SEP}{request_id}")',
     'format!("{request_id}")',
     "requests::tests::one_connection_cannot_cancel_anothers_request"),

    ("a negative chunk index is accepted",
     "src/manager.rs",
     'if !(0..=MAX_CHUNK_SEQ).contains(&seq) {',
     'if seq > MAX_CHUNK_SEQ {',
     "ignores_a_negative_chunk_index"),

    ("a directory read reports the raw platform error",
     "src/manager.rs",
     'let error = if tokio::fs::metadata(&absolute).await.is_ok_and(|m| m.is_dir()) {',
     'let error = if false {',
     "read_refuses_a_directory_with_eisdir_and_no_frames"),

    ("the write ceiling is not enforced",
     "src/manager.rs",
     'if pending.bytes > self.inner.max_write_bytes {',
     'if false {',
     "refuses_a_payload_over_max_write_bytes_and_frees_the_bytes"),

    # Both raised by an independent review pass; kept so the answers stay measurements.
    ("textual containment runs against the grant as written, as the TypeScript does",
     "src/authorizer.rs",
     'self.resolved_root(root)\n                .is_some_and(|root| paths::is_under_root(&root, &absolute))',
     'paths::is_under_root(&root.path, &absolute)',
     "authorizer::tests::a_unc_grant_that_climbs_past_its_share_does_not_reach_a_sibling_share"),

    ("HostPathProbe::exists follows links, so a dangling link reads as absent",
     "src/authorizer.rs",
     'tokio::fs::symlink_metadata(path).await.is_ok()',
     'tokio::fs::metadata(path).await.is_ok()',
     "authorizer::tests::real_filesystem_refuses_a_real_dangling_link_out_of_the_root"),

    # These two exist to prove the junction-based link tests really execute; on this machine the
    # symlink-based versions they replaced were silently vacuous.
    ("a scoped caller's listing follows links anyway",
     "src/manager.rs",
     'let use_lstat = !follow_links && links.contains(&path);',
     'let use_lstat = true;',
     "a_listing_survives_one_entry_that_cannot_be_statted"),

    ("an unscoped listing stops resolving a link to a directory",
     "src/manager.rs",
     '                        if follow_links {\n                            if let Ok(meta) = tokio::fs::metadata(&child).await {',
     '                        if false {\n                            if let Ok(meta) = tokio::fs::metadata(&child).await {',
     "a_symlink_to_a_directory_lists_as_a_directory"),

    ("a scoped caller is told the machine user's home directory",
     "src/manager.rs",
     'let home = scoped.first().map_or(String::new(), |r| r.path.clone());',
     'let home = (self.inner.homedir)();',
     "a_viewer_browses_only_inside_its_grants_and_fs_roots_reports_them"),
]


def run(test):
    r = subprocess.run(
        ["cargo", "test", "-p", "cadre-fs", test, "--", "--exact"],
        cwd=WS, capture_output=True, text=True,
    )
    return r.returncode == 0, r.stdout + r.stderr


def main():
    wanted = {int(a) for a in sys.argv[1:]} or set(range(len(MUTATIONS)))
    escaped = []
    for i, (name, rel, old, new, test) in enumerate(MUTATIONS):
        if i not in wanted:
            continue
        path = ROOT / rel
        original = path.read_text(encoding="utf-8")
        if original.count(old) != 1:
            print("[%d] SKIP  anchor matched %dx - %s" % (i, original.count(old), name))
            escaped.append((i, name, "anchor"))
            continue
        try:
            path.write_text(original.replace(old, new, 1), encoding="utf-8")
            ok, output = run(test)
        finally:
            path.write_text(original, encoding="utf-8")
        # `cargo test` runs every binary in the package, so most of them legitimately report
        # "running 0 tests". The only reliable signal that the filter matched something is the
        # per-test line cargo prints for it.
        if ("\ntest %s ..." % test) not in output:
            print("[%d] SKIP  %s matched no test" % (i, test))
            escaped.append((i, name, "no such test"))
        elif ok:
            print("[%d] SURVIVED  %s\n      -> %s stayed green; it is not a fence" % (i, name, test))
            escaped.append((i, name, "survived"))
        else:
            print("[%d] caught    %s" % (i, name))
    print()
    if escaped:
        print("%d mutation(s) not caught:" % len(escaped))
        for i, name, why in escaped:
            print("  [%d] %s: %s" % (i, why, name))
        sys.exit(1)
    print("all %d mutations caught" % len(wanted))


if __name__ == "__main__":
    main()
