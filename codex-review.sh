#!/usr/bin/env bash
# Scratch: pipe the slice-5 diff to Codex for an independent pass. Deleted after use.
set -uo pipefail
cd "$(dirname "$0")"

CODEX="C:/Users/ADMIN/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
export OPENAI_API_KEY="$(python -c "import json,os;print(json.load(open(os.path.expanduser('~/.codex/auth.json')))['OPENAI_API_KEY'])")"

{
  cat <<'PROMPT'
Review the diff below. Do not run any commands and do not read any files -- you have no filesystem
access here, so everything you need is in this message.

CONTEXT (not in the diff, take as given):
- CADRE desktop client, TypeScript + React + zustand. `JoinedServer` is one membership: a user on a
  relay. `serverId` is the local key its per-server connection context, its pinned workspaces and
  its transcript pool are filed under. `deriveServerId({relayUrl, userId}) = `${relayUrl}#${userId}``.
  The relay does not issue an id.
- THE BUG: one relay account reached at two URLs became two local rows. Observed on a real machine:
  same `userId`, same `recoveryPublicKey`, one row for http://localhost:3000 and one for
  http://localhost:8880 (a vite dev port and the gateway in front of the same services), the second
  with `usk: null`. `usk`/`recoverySecretKey` are the account root; a row without one cannot open
  the account's server-side archives but CAN still drive live sessions (key grants are per device).
- `loadSettings` reads a localStorage blob (`cadre.settings`) and applies a numbered series of
  upgrades; `upgraded = true` triggers a write-back of the whole blob. The diff adds a fifth.
  `servers`, `pinnedWorkspaces` and `lastContextId` are all built earlier in that function.
- `addServer` is also called on every sign-in, from `SignInDialog`'s `persist(result.server)`. The
  incoming row's `recoveryPublicKey` comes from the relay's `GET /auth/recovery/status`.
- `findExistingIdentity` (context, partly shown) already inherits a root across URLs on a
  `userId` + recovery-key match, so that trust decision predates this diff.
- Not changed: `deriveServerId`, the `serverId` format, anything on the relay.

HUNT SPECIFICALLY FOR:
1. Data loss: any input where the collapse or the merge drops key material (`secretKey`, `usk`,
   `recoverySecretKey`, `refreshToken`) that was the only copy, or drops a pin/context that had no
   replacement.
2. Any input where a row survives with a `serverId` that nothing else points at, or where a pin or
   `lastContextId` is left naming a row that no longer exists.
3. Whether `sameAccount` can merge two genuinely different accounts, and what an attacker who
   controls one relay gains.
4. Ordering: the fifth upgrade runs after `lastContextId` translation and before the settings object
   is built. Is there a stored shape where that order is wrong?
5. The `collapsed: false` fast path returning the *same array reference* -- any caller that would
   now mutate shared state, or any case where `collapsed` should have been true and is not.
6. Test gaps: a behaviour asserted in the diff that the tests would still pass without.

Give a specific, ranked defect list. One file/line anchor per item, and for each a concrete failure
scenario (inputs/state -> wrong outcome). If you find nothing in a category, say so explicitly
rather than padding. Do not give an overall verdict.

DIFF:
PROMPT
  git diff origin/main...HEAD -- packages/client/src/store packages/client/src/components/SignInDialog.tsx
} | "$CODEX" exec -c model="gpt-5.6-sol" --sandbox read-only - 2>&1 | tail -120
