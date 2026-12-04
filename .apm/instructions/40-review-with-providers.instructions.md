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
review, use a fresh session of the implementing provider. If that final session also cannot
complete the review, proceed with self-review only. Record each unavailable or unsuccessful
review route and its reason in the PR description, including a failed fresh-session fallback.
The initial skip of the implementing provider follows from the order above.

Tell reviewers to work from the supplied material without invoking tools. Verify every finding
against the source before changing code. A clean response covers the material the reviewer saw.

### Gemini review through Antigravity

Use `agy` with `gemini-4-neon-high`. Stream the prompt and artifact with `jq` so the
diff stays out of command-line arguments. The example reviews staged changes. To include
unstaged changes to tracked files, use `git diff HEAD` and stage any new files you want to
include. For committed changes on a branch, use `git diff <base>...HEAD`. Include relevant
context and verification output in the same input as needed.

```bash
(
  set -o pipefail
  review_diff=$(git diff --cached) || exit 1
  if [ -z "$review_diff" ]; then
    printf '%s\n' 'Review diff is empty.' >&2
    exit 1
  fi
  {
    printf '%s\n\n' 'Review the diff below. Use only the supplied text and do not invoke tools. Return a ranked defect list with file or section anchors.'
    printf '%s\n' "$review_diff"
  } | jq -cRs '{event:"user",message:{role:"user",content:[{type:"text",text:.}]}}' \
    | agy --model gemini-4-neon-high --mode plan --print='' \
        --input-format stream-json --output-format stream-json \
    | jq -ser '
        (map(select(.event == "result")) | last // error("Antigravity returned no review result."))
        | .result
        | if .finished_reason == "print_timeout" then error("Antigravity review timed out.")
          elif .status != "SUCCESS" then error(.error // .status // "Review failed.")
          elif (.response // "" | test("\\S") | not) then error("Review response is empty.")
          else .response end
      '
)
```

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
