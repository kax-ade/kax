# Contributing to CADRE

Read [DESIGN.md](./DESIGN.md) first. It is the architecture of record: §4 names
the components, §11 tracks the phased build plan and the gaps we have
deliberately deferred. Most "why is it like this?" questions are answered there,
and proposing something §11 already rejected wastes your time and ours.

[CLAUDE.md](./CLAUDE.md) holds the conventions for agent-assisted work in this
repo. Everything below is the human-facing subset.

## Getting set up

Requires **Node ≥ 22** and **pnpm 11.5.2** (pinned via `packageManager`).

```sh
pnpm install      # also generates the Prisma client the relay build needs
pnpm build        # pnpm -r build
pnpm test         # pnpm -r --workspace-concurrency=1 test
pnpm typecheck
```

`pnpm test` runs the packages one at a time on purpose. Run unbounded, pnpm
starts all eight suites at once and each spawns a Vitest worker thread per
core; on Node 26 that reliably crashes Node's own ESM/CJS module loader
(`FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal`, or an access violation)
part-way through a run whose tests all passed. Serialising costs ~15s and
makes the result mean something. Full detail is in
[`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

CI runs the same three commands on every pull request and on pushes to `main`,
plus `cargo test` for the Tauri shell and the Playwright client suite.

The desktop GUI renders in a Tauri webview, so you cannot eyeball it directly.
To see a change, run `pnpm --filter @cadre/client screenshots` and open the PNGs
in `packages/client/screenshots/`; to test it, `pnpm --filter @cadre/client
test:e2e`. Full guide: [docs/gui-dev-framework.md](./docs/gui-dev-framework.md).

**Build before you trust a test.** The client loads `@cadre/protocol` from
`dist`, so a stale build makes the app behave like older code and can make a
verification pass report green for the wrong reason.

## Components

One vocabulary across the board field, the labels, and the commit scope. Two
entries do not match their directory name:

| Directory | Component / commit scope | What it is |
| --- | --- | --- |
| `packages/protocol/` | `protocol` | Shared message schema (DESIGN.md §8) |
| `packages/daemon/` | **`cadred`** | Machine daemon (§4.1) |
| `packages/adapter/` | `adapter` | Claude + Codex normalization (§4.2) |
| `packages/transport/` | `transport` | Local WS, relay, WebRTC data path (§5) |
| `packages/crypto/` | `crypto` | E2E primitives |
| `packages/relay/` | `relay` | Signaling, registry, presence (§4.3) |
| `packages/cli/` | `cli` | `cadre` CLI (§4.5) |
| `packages/client/` | **`desktop`** | Tauri GUI (§4.4) |
| — | `security` | Auth, keys, roles, audit (§10) |
| — | `docs` | DESIGN.md, specs, guides |
| — | `infra` | CI, `deploy/`, tooling |

## The project board

[CADRE Development](https://github.com/orgs/AlayaCapybara/projects/1) is the
single view of what is in flight.

**Ownership is soft.** `Component` routes and filters; it does not reserve work.
Anyone may pick up anything — just assign yourself so two people don't start the
same thing.

`Status` columns:

| Status | Means |
| --- | --- |
| Backlog | Accepted, not yet scheduled |
| Ready | Specced enough that someone could start cold |
| In progress | Someone is actively on it (assign yourself) |
| In review | PR open, review loop running |
| Blocked | Waiting on an external dependency or decision — say what, in a comment |
| Done | Merged and verified |

`Priority` is `P0`–`P3`. `Size` is `XS` (<½ day) to `XL`; **`XL` means decompose
before starting**, not "a big ticket".

Phases use GitHub **milestones**, not a board field. The deferred items in
DESIGN.md §11 use the `tracked-gap` label and belong to no milestone — they are
known gaps, not a workstream.

### Triage

Issue forms ask for a component, but a form answer cannot set a label or a board
field. So triage applies both by hand:

1. Set the `comp:*` label.
2. Set the board's `Component` field to match.
3. Set `Priority`, and `Size` if the shape is clear.
4. Move `Backlog` → `Ready` once it could be started cold.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/), scoped with the
component names above:

```
fix(relay): stamp sender on every forwarded frame

Explain the why, wrapped at 72 chars. Reference DESIGN.md §N when the
change implements or alters a documented decision.
```

- **type**: `feat` `fix` `docs` `refactor` `test` `chore` `build` `ci` `perf` `style`
- **summary**: imperative, lower case, no trailing period, ≤ 72 chars

**All commits must be signed.** `commit.gpgsign=true` is expected; never pass
`--no-gpg-sign`. If signing fails, fix the signing setup rather than committing
unsigned.

Do not add any AI tool as a co-author — no `Co-Authored-By` or
`Generated with` trailers.

## Pull requests

Branch off `main`, open a PR, fill in the template. The two things reviewers
will actually hold you to:

- **A test that fails without your change.** A test that passes both before and
  after does not test what its name claims. Break the code, watch it go red,
  then fix it.
- **Pasted command output**, not a claim. "Tests pass" without the output is not
  verification.

Reviewing your own diff is expected but is not a substitute for a second
opinion. When review raises a finding, triage it explicitly — confirmed,
rejected with a reason, or needs a decision. Silently dropping a finding is
indistinguishable from missing a bug.

## Specs

Non-trivial work gets a design doc in `docs/superpowers/specs/` named
`YYYY-MM-DD-<topic>-design.md`, committed before implementation. If a change
needs a decision recorded in DESIGN.md, update DESIGN.md in the same PR — a
design doc that disagrees with the code is worse than none.
