---
description: Claude implements, Codex reviews; how to actually reach Codex, and the review loop
---
## Implement with Claude, review with Codex

Division of labor for development work in this repo:

- **Claude does all the work**: design, specs, implementation plans, the code itself,
  task orchestration, and its own review passes — the superpowers workflow as usual.
  Do **not** hand implementation off to Codex or any other model.
- **Codex is a reviewer, never an implementer.** A second model critiquing finished work
  catches what the author cannot see. Use the CLI at the absolute path below with
  `model: "gpt-5.6-sol"`, a read-only sandbox, and a demand for a **specific defect list**
  rather than a verdict.

### Codex cannot read files on this machine — paste everything inline

This is the whole technique, and getting it wrong wastes a minute and thirty thousand tokens for
no review. `codex-windows-sandbox-setup.exe` is **absent** from
`C:\Users\ADMIN\AppData\Local\Programs\OpenAI\Codex\bin\` (which holds only `codex.exe` and
`codex-code-mode-host.exe`), so every attempt Codex makes to open a file or shell out to `git`
dies with:

```
orchestrator_helper_launch_failed: setup refresh failed to launch helper:
helper=codex-windows-sandbox-setup.exe, error=program not found
```

Measured consequences, on `codex-cli 0.147.0`:

| route | result |
|---|---|
| `codex review --uncommitted` / `--base` / `--commit` | **fails** — it extracts the diff itself, which needs the helper |
| a diff piped into `codex exec … -` | **fails** — Codex ignores the pipe, runs `git diff` itself, errors. 28s and 31,949 tokens spent to return "Unable to review" |
| prompt with the content **pasted in the body**, and an explicit "do not run any commands or read any files" | **works** — 8s, correct answer |

So: **put the diff, the excerpt, or the numbers in the prompt text.** Do not point Codex at a
path and do not use `codex review`. Tell it not to reach for the filesystem, because it will try.

```sh
CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
{ echo "Review the diff below. Do not run any commands or read any files."
  echo "Hunt specifically for: <the defect classes you care about>."
  echo
  git diff --cached
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only -
```

Two further quirks:

- **`codex` on `PATH` may be a WinGet shim rather than the real binary.** Invoke the absolute
  path above rather than concluding Codex is unavailable and skipping the review. The MCP server
  (`mcp__codex__codex`) has returned `401 INVALID_API_KEY`; the CLI is the dependable route.
- **It will confidently assert things that are wrong.** Push back with evidence; verify every
  claim against the source before acting on it. Never apply its advice unexamined.

Codex review is a supplement to Claude's own review loops, not a replacement. If Codex is
unreachable, say so plainly and proceed with Claude review only — a skipped review that is
reported is fine, a skipped review that is not is a lie about how the change was checked.

### Review loop

Run this before committing anything non-trivial — a spec, a plan, or a diff:

1. **Claude reviews first.** Finish the work, then run Claude's own passes
   (spec self-review, or the superpowers spec-compliance + code-quality reviews). Don't
   send Codex something you haven't read yourself; you'll get feedback on defects you
   would have caught anyway.
2. **Then one independent Codex pass**, with the artifact pasted inline as above. Ask for a
   specific defect list, ranked, with a file/section anchor per item.
3. **Triage every finding against the source.** For each: confirmed, rejected with a
   reason, or needs a user decision. Codex states wrong things with total confidence, so
   an unverified finding is a hypothesis, not a defect — check it before changing code.
4. **Never apply a finding unexamined**, and never silently drop one. Say which findings
   were rejected and why; a discarded-without-explanation finding is indistinguishable
   from a missed bug.
5. **Fix, then re-verify.** Re-run the relevant tests/typecheck and confirm output before
   claiming anything is resolved. Evidence before assertions.

Reviewing your own work is not a substitute for step 2, and step 2 is not a substitute for
steps 3-4. The value is in the disagreement, not the approval.
