---
description: The harness you run in implements; the other harness reviews (or a fresh session of the same one); how to actually reach Codex, and the review loop
---
## Implement in your own harness, review from the other one

Division of labor for development work in this repo. It is symmetric — the rule is about
*roles*, not about which model is better:

- **The harness you are running in does all the work**: design, specs, implementation plans,
  the code itself, task orchestration, and its own review passes. In Claude Code that is
  Claude with the superpowers workflow; in Codex it is Codex. Do **not** hand implementation
  off to the other model — an implementer that delegates the build has nothing of its own to
  put in front of a reviewer.
- **The other harness is the reviewer.** A second model critiquing finished work catches what
  the author cannot see, so a Claude session sends its work to Codex for review, and a Codex
  session sends its work to Claude. In both directions: give it concrete artifacts (the diff,
  the spec, measured numbers) and demand a **specific defect list** rather than a verdict.
- **If the other harness is not available, review from a new session of the same harness.**
  A fresh context has not watched the work being built, which is most of what makes an
  outside review useful. Claude reviewing Claude via `claude -p` (prompt and artifact on stdin),
  or Codex reviewing Codex via `codex exec … -`, is a real second pass; the *same* session
  re-reading its own diff is not, and does not satisfy step 2 of the loop below. Say which
  route was used.

The rest of this page is the plumbing for the Codex-as-reviewer direction, because that is the
one that has needed workarounds on this machine. The review loop at the bottom applies whichever
way round the roles are.

### Codex cannot reach the filesystem on this machine — paste everything inline

Codex here is a **reader, not an agent**. It cannot open a file, shell out to `git`, or run a
test. `codex-windows-sandbox-setup.exe` is **absent** from
`C:\Users\ADMIN\AppData\Local\Programs\OpenAI\Codex\bin\` (which holds only `codex.exe` and
`codex-code-mode-host.exe`, confirmed 2026-08-20), so every attempt to reach the filesystem dies
with:

```
orchestrator_helper_launch_failed: setup refresh failed to launch helper:
helper=codex-windows-sandbox-setup.exe, error=program not found
```

Measured on `codex-cli 0.147.0`:

| route | result |
|---|---|
| `codex review --uncommitted` / `--base` / `--commit` | **fails** — it extracts the diff itself, which needs the helper |
| a diff **piped** into `codex exec … -` | **works** — 6s, correct answer, read from stdin (re-measured 2026-08-20) |
| the content pasted in the prompt body | **works** — 8s, correct answer |

**Feeding it on stdin is fine and is the convenient route** — an earlier version of this file said
the pipe failed, which was wrong and contradicted the very example printed below it. What must not
happen is asking Codex to *fetch* anything: don't point it at a path, don't use `codex review`, and
tell it explicitly not to reach for the filesystem, because it will try.

```sh
CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
{ echo "Review the diff below. Do not run any commands or read any files."
  echo "Hunt specifically for: <the defect classes you care about>."
  echo
  git diff --cached
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only -
```

#### What "no blockers" is worth

**Every review done here is limited to what you paste or pipe in**, whether or not the reviewer
says so. Codex runs no tests and checks no caller outside that material, so a clean verdict means
*"nothing visible in the text I was given"* — never *"this is correct"*. Two consequences worth knowing before you weigh a
finding:

- Its characteristic false positive is **"the diff does not establish X"** for an `X` already true
  elsewhere in the tree. That is a predictable artefact of blindness, not noise — and it is the
  argument for pasting the surrounding context, not just the hunk.
- Roughly **a third of its blockers have not survived triage** in this repo. That ratio is the case
  *for* the triage discipline below, not against the reviewer: in the same sessions it also found a
  real security defect and a regression in its own earlier fix.

Three further quirks:

- **`codex` on `PATH` may be a WinGet shim rather than the real binary.** Invoke the absolute path
  above rather than concluding Codex is unavailable and skipping the review. The MCP server
  (`mcp__codex__codex`) has returned `401 INVALID_API_KEY`, so **both routes are degraded in
  different ways** — the CLI is the one that works, with the caveats on this page.
- **It will confidently assert things that are wrong.** Push back with evidence; verify every
  claim against the source before acting on it. Never apply its advice unexamined. A recent pass
  asserted a WebKitGTK API arrived in 2.40 when it arrived in 2.32; rejecting that on evidence was
  the correct call.
- **`model_reasoning_effort = "high"` was once reported to hang `codex exec`** (>3 min on a
  one-word prompt). It **did not reproduce on 2026-08-20**: with `high` still set in
  `~/.codex/config.toml`, a small diff came back in 6s. Treat a hang as worth re-testing at `low`
  rather than as a standing property.

The outside review is a supplement to the implementer's own review loops, not a replacement. If
the other harness is unreachable, say so plainly and fall back to a fresh session of your own
harness; if that is not possible either, say *that* and proceed with self-review only — a skipped
review that is reported is fine, a skipped review that is not is a lie about how the change was
checked.

### Review loop

Run this before **every** PR is opened, and before committing anything non-trivial on the way
there — a spec, a plan, or a diff:

1. **The implementer reviews first.** Finish the work, then run your own passes
   (spec self-review, or the superpowers spec-compliance + code-quality reviews). Don't
   send the reviewer something you haven't read yourself; you'll get feedback on defects
   you would have caught anyway.
2. **Then one independent pass from the other harness** (or a fresh session of your own, per
   the fallback above), with the artifact pasted inline as above. Ask for a specific defect
   list, ranked, with a file/section anchor per item.
3. **Triage every finding against the source.** For each: confirmed, rejected with a
   reason, or needs a user decision. Reviewers state wrong things with total confidence, so
   an unverified finding is a hypothesis, not a defect — check it before changing code.
4. **Never apply a finding unexamined**, and never silently drop one. Say which findings
   were rejected and why; a discarded-without-explanation finding is indistinguishable
   from a missed bug.
5. **Fix, then re-verify.** Re-run the relevant tests/typecheck and confirm output before
   claiming anything is resolved. Evidence before assertions.

Reviewing your own work is not a substitute for step 2, and step 2 is not a substitute for
steps 3-4. The value is in the disagreement, not the approval.
