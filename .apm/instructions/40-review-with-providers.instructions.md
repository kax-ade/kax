---
description: Implement in the current harness, then use an independent provider for review with Gemini first, Claude second, and Codex last
---
## Implement in your own harness, review from another provider

The harness running the task owns the design, implementation, tests, and first review pass. A
second provider reviews the finished artifact. Give the reviewer concrete material such as the
diff, relevant surrounding code, the specification, and measured test output. Ask for a ranked
defect list with file or section anchors rather than a verdict.

Use providers in this order for the independent review:

1. **Gemini through Antigravity CLI** (`agy`), using `gemini-4-neon-high`.
2. **Claude**, using the available Claude Code interface.
3. **Codex**, using `codex exec` with `gpt-6.2-sol` and the artifact supplied on stdin.

Skip the implementing provider and start a fresh session with the first eligible reviewer. If
its CLI is unavailable or the session cannot complete the review, try the next provider.
A Codex implementer tries Gemini then Claude, a Claude implementer tries Gemini then Codex,
and a Gemini implementer tries Claude then Codex. If neither alternative can complete the
review, use a fresh session of the implementing provider. If that final session is also
unavailable, record the skipped review and the reason in the PR description, then proceed with
self-review only. Record every skipped reviewer and the reason in the PR description, excluding
the implementing provider from that list.

### Gemini review through Antigravity

Use `agy` with `gemini-4-neon-high` and include the artifact in the print prompt.

```sh
review_diff=$(git diff --cached)
agy --model gemini-4-neon-high --mode plan \
  --print="Review the diff below. Use only the supplied text. Return a ranked defect list with file or section anchors.

$review_diff"
```

The review is limited to the material supplied to the process. A clean response means no defect
was visible in that material. Verify every finding against the source before changing code because
an independent model can make confident claims about context it was not shown.

### Claude review

Send the artifact and review prompt to a fresh Claude Code session.

```sh
review_diff=$(git diff --cached)
claude -p \
  "Review the diff below. Do not run commands, read files, or edit the workspace. Return a ranked defect list with file or section anchors.

$review_diff"
```

### Codex review

Supply the prompt and diff on stdin. This also works on Windows installations where the Codex
sandbox helper is missing and Codex cannot fetch the diff itself.

```sh
{
  printf '%s\n\n' 'Review the diff below. Do not run commands, read files, or edit the workspace. Return a ranked defect list with file or section anchors.'
  git diff --cached
} | codex exec -c model="gpt-6.2-sol" --sandbox read-only -
```

If the WinGet shim fails, invoke the installed executable at
`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`.

### Review loop

Run this before every PR is opened and before committing a non-trivial change:

1. The implementer completes a spec and code-quality self-review first.
2. A fresh session performs a second pass using the provider order above.
3. Triage every finding against the source as confirmed, rejected with a reason, or needing a
   user decision.
4. Never apply a finding unexamined and never silently drop one. Record rejected findings and why.
5. Fix confirmed findings, rerun the relevant tests or checks, and verify the result.

The PR description names the implementer, reviewer provider and model, the command or route used,
and every finding's triage status.
