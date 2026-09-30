# Clickable file mentions

A path named anywhere in a chat opens in the right group.

## 1. The problem

Nothing in the GUI opens a file from a conversation. `PreviewEmpty.tsx` says so outright — "this app
has no file tree … and nothing else in the GUI opens a file" — so the only route to a file is the
previewer's path picker, which means browsing to a path the agent already told you about. Meanwhile
`services.ts:884` describes `openFileEditor` as "what a 'open this path' affordance would call". This
is that affordance.

Placement needs no new machinery. Buddy mode (`workbench/buddyLayout.ts`) allows at most two editor
groups and routes **every non-session editor** into the right one, so "open it in the right group" is
a consequence of opening it at all.

## 2. What becomes clickable

Four surfaces, two detection paths.

### 2.1 Structured — tool call headlines

`tool-line.ts` already extracts a path from the tool input for the header line: `file_path` for
`Read`, `Edit`, `MultiEdit`, `Write`, `NotebookRead`; `notebook_path` then `file_path` for
`NotebookEdit`. That value is a path by the vendor's own schema, so it becomes a link with no
guessing and no possible false positive.

`toolHeadline` currently returns a `string`. It gains a sibling, `toolHeadlinePath`, returning the
**unclipped** path for the same tool set — the headline is clipped for display (`HEADLINE_LIMIT`) and
a clipped path is not a path.

### 2.2 Free text — a grammar

Assistant prose, user message text, and tool output lines carry paths as ordinary words. One pure
module, `components/transcript/filePaths.ts`, splits a run of text into plain and path segments.

A candidate is a path when **all** of these hold:

1. It is not a URL — no `scheme://`, no `mailto:`, no `www.` prefix. Those belong to the existing
   `Link` in `Markdown.tsx`, which opens them in the user's browser.
2. Its **last segment matches the known-file table** — an extension (`.ts .tsx .js .jsx .rs .go .py
   .md .json .toml .yaml .yml .css .html .sh .sql .txt`, …) or a bare name (`Cargo.toml`,
   `Makefile`, `Dockerfile`, `CLAUDE.md`, `AGENTS.md`, and the dotfiles a project always has).
3. After stripping trailing punctuation (`. , ; : ) ] } ' " `` `), something is left.

It may carry a position suffix: `:line`, `:line:col`, or `#L<line>`. The suffix is parsed off the
path and carried separately.

The rejections that matter, all pinned by tests:

- **bare words** — `design`, `main`, `the plan` have no separator and no known extension;
- **dotted hostnames** — `relay.example.com` has no separator and `com` is not in the table. This is
  the same trap `Markdown.tsx:132` records for autolinks ("agents label links with filenames
  constantly"), answered the same way: an allow-list, not a dot;
- **a bare extension** — `.ts`, `.rs`, `.go` are how an agent writes *"a TypeScript file"*, and a
  leading dot with nothing before it leaves no stem to be a name;
- **an extensionless path, however rooted** — `scripts/build`, `/auth/verify`, `/relay/v1`, a
  directory. See §4.

> **Amended 2026-10-01 (#1076).** Rule 2 used to be a disjunction: *a separator, **or** a last
> segment in the table*. The first half is what the owner reported, and measuring it settled the
> question — see §4. A path's **root no longer substitutes for a filename**.

Applied to:

- **assistant prose** — text runs and inline code spans;
- **user message text** — over the `text` segments `segmentMessage` leaves between @-mentions, so
  people-mentions are untouched;
- **tool output lines** — the same grammar per line;
- **inert markdown links** — `Markdown.tsx` renders a non-external link as dead text
  (`data-markdown-link="inert"`). When its `href` matches the grammar it becomes a file link
  instead. `[the spec](docs/design.md)` currently does nothing at all.

An **authoritative** path — a tool call's own `file_path`, and anything the app itself produced — is
a link by declaration and never goes through this grammar. See §4.4.

## 3. Resolution

A path resolves against the **owning session's `cwd`, on the session's `machineId`**, and against
every project/worktree root of that machine as a further candidate: a relative path joins each in
turn, `~/…` joins the machine's home, an absolute path stands. Normalisation is `fs/sandbox.ts`'s
`normalize`, and a `..` that climbs past its base drops **that** candidate rather than the whole
reference — `../shared/x.ts` from `/work/cadre/src` is a real answer, and the same reference from
`/work/cadre` is not.

`resolveCandidates(ref, context)` returns the list, best first. The **machine** decides which one is
real (§4).

`pathScope(absolute, context)` then classifies the confirmed path against what the store already
holds:

| scope | meaning |
|---|---|
| `cwd` | under the session's working directory |
| `worktree` | under a worktree of the session's project |
| `project` | under a registered project checkout |
| `outside` | none of the above |

**Only `outside` is marked.** A badge on every path in a transcript is noise, and inside-the-project
is the norm; the mark exists to say *this one is somewhere else*. It renders as a small muted glyph
after the link, with a tooltip naming the machine and the containing folder.

An **archived session** has no live machine to resolve against — the archive is decrypted in the page
with no daemon behind it. Paths there render as plain text rather than as links that cannot work.

## 4. Verification decides the underline

> **Rewritten 2026-10-01 (#1076).** This section used to describe the link *painting immediately
> from the grammar* and a hover stat that only **muted** a miss. The owner reported the result:
> "many files in the chat UI are not real files, they just look like filename … only real exist file
> should be underlined". The link is now drawn from the machine's answer, not from the grammar.

**A reference is underlined when, and only when, the session machine confirms the file exists.** The
check goes through the daemon on that machine — the `workbenchFileSystem` seam the chat image reader
already uses, so the `cadre-fs` authorizer is the real gate (§6), `fs.roots` need no widening, and
the client never guesses. No `file://`, no local disk, nothing for a browser tab to reach.

### 4.1 What the grammar was costing

Path-shaped tokens harvested from 160 local transcripts, machine-extracted:

| | occurrences | distinct |
|---|---:|---:|
| absolute-path-shaped tokens admitted by the old rooted rule | 41,960 | — |
| …that existed on the machine | 14,008 | 2,221 |
| …that **did not** | **27,952 (67%)** | **5,774** |

The largest families are not edge cases: **HTTP routes** (`/auth/verify` 362, `/auth/login` 190,
`/relay/v1` 126, `/enroll/machine` 100), a **deleted worktree** (one path, 735 times), a shell
regex (`/^codex$/{buf=`), plus `console.log`, `socket.log`-shaped identifiers, `v0.2.18`, `1.2.3`,
`github.com/<org>/<repo>/<pkg>`. All of them were underlined; none of them could open. §2.2 rule 2
now refuses all four families on the last segment.

The old cost was not only dead links. A *real* file and a route were underlined by the same rule, so
**the underline told the reader nothing** about which of the two would open.

### 4.2 The three states, and the cache

`FileLink` renders its children as plain text until the answer arrives, and as a link once it does.
A failed, refused or slow check leaves **prose** — never a spinner, never a broken link, never a
`pointer` cursor over nothing. A **negative** answer is cached too, on a much shorter TTL than a
positive one (seconds against minutes): a missing file is the answer most likely to become wrong,
and the `Write` two messages later has to start linking while the reader is still looking.

One `fs.stat` per `(machine, spelling)`, shared across every link that names it, with in-flight
requests collapsed so a transcript that repeats a path in twenty consecutive lines asks **once**
rather than twenty times before the first answer lands.

`fs.stat` is one path per request with no batch form, so a transcript scrolled past still costs
nothing — the keys are the paths actually rendered.

### 4.3 A failed check is not a missing file

A refusal is **not** evidence of absence, and conflating them was a defect in the code this section
replaces: `fileExists` caught everything and returned `false`, so a relay sharee — whose `fs.stat`
can be refused for a path outside their grants — would have had *confirmed* files silently
unlinked. `cadre-fs` is explicit that a denial answers identically whether or not the file exists,
so the seam now returns three answers: `true` (a plain file), `false` (a stat ran and said `ENOENT`
/ `ENOTDIR`), and `undefined` (unknown — no seam, unreachable, denied, a directory, anything
unreadable). Unknown leaves the text alone rather than removing a link that may well be right.

### 4.4 The four things that stay links unconditionally

Rule 1 of the owner's request is "only a real file is underlined", and these are the deliberate
exceptions. Each is a file the app **knows** is a file, rather than a reading of prose, and taking
the underline away from one would be a lie of the opposite kind:

1. **A tool call's own `file_path`** (`Edit`, `Write`, `Read`, `MultiEdit`, `NotebookEdit` …) — the
   vendor's schema named it, so it is the file the tool acted on. `ToolCall.tsx` passes it through
   `trustedFileRef` and marks it `unverified`; it links even when the machine cannot be asked, which
   is exactly when a reader most wants to look.
2. **A diff header** — produced by the app from the edit model, not read out of a message.
3. **A Summary-card output row** — the same: the app's own record of what the turn wrote.
4. **An explicit URL** — `Link`'s, unchanged; a URL is not a file and never went through this
   grammar.

### 4.5 What the matcher still misses

A false negative is acceptable here; a false positive is the bug. So a **relative fixed path with no
recognised extension** — `./internal/server`, `scripts/build` — is plain text, and only a tool call
can make it a link. A relaxation that reached these was written and then **measured away**: allowing
a known extension anywhere in the last segment caught 132 occurrences against the strict rule's
141,726, and the bulk of those were not files at all — `.bak` files, and posix regexes such as
`/screenshots\.spec\.ts/`, where the slashes are delimiters. 0.09% of the traffic, wrong about most
of it.

## 5. Opening

`components/openFilePath.ts`, importing the workbench lazily exactly as `openSubagent.ts` does and
for the same two reasons: a jsdom test of a transcript component must not load the workbench, and a
static import would close a cycle through the pane modules.

It performs the two calls in the order `openPickedFile` documents:

1. `registerWorkspaceRoot(machineId, parentDirectory(path))` — the `cadre://` provider answers
   `NoPermissions` for anything outside a registered root, and a registration that registered nothing
   answers `undefined`, which stops the open rather than surfacing as a refusal of a file that was
   never requested.
2. `openFileEditor(machineId, path)`, extended to accept an optional `selection` so a `:42` suffix
   lands the editor on the line.

A failure surfaces inline on the link — a title, and `destructive` decoration — never a silent no-op.
An **unconfirmed** path never reaches here at all: it is not a link, so there is nothing to press
and nothing to fail (§4).

## 6. Permissions: deferred deliberately

`crates/cadre-fs/src/authorizer.rs` denies by default and grants **roots**, never paths: projects,
worktrees, checkouts, session cwds. A path outside all of them is refused before any syscall.

That refusal is relaxed here, and the relaxation is scoped three ways:

- **Off unless asked for.** `FsAuthorizer::with_unscoped_owner_reads` defaults to `false`; `cadred`
  is the single caller that turns it on. Every other embedding of `cadre-fs` keeps deny-by-default,
  and so does every test in it that is not about this rule — which is what keeps the crate's
  traversal, prefix-evasion and symlink-escape tests as strong as they were.
- **`owner` only.** When no root matches, the path is allowed for the machine's owner — the person
  driving it, including over a relay. `collaborator` and `observer` are unchanged: sharing a machine
  read-only shares the project, not the disk, and that is the one property this must not quietly
  spend.
- **Reads only.** A write outside every root is still refused. Opening a file to look at it is what
  the feature needs; a webview that can write anywhere on the machine is a far larger hole, and
  nothing here asks for it. The consequence is that an out-of-project file opens read-only and a
  save is refused — accepted, and named in the follow-up issue.

**What it costs, stated rather than discovered later.** For an owner's read there is no root left to
be contained by, so `..` traversal, prefix evasion and symlink escape stop being *checked* — they
become moot. The honest size of this decision is not "files outside the project can be opened" but
"for an owner's read, path containment is no longer enforced". That is why it is a flag set at one
composition root rather than a branch in the policy, and why the follow-up issue is filed rather
than merely intended.

Two refusals **stay** for every role, because they are correctness rather than scoping:

- a **relative path** is still refused (`OutsideRoots`) — resolving one against the daemon's own
  working directory is a hole the Rust port closed on purpose;
- a **Windows reserved device name** is still refused — `std::fs` reports success writing to
  `C:\project\NUL` and discards the bytes.

The in/out mark from §3 is what keeps this honest at the surface: a file outside the project opens,
and says that it is outside.

This is a stopgap. A follow-up issue is filed against `AlayaGear/gear-cadre` for a real grant model
covering out-of-project reads, and the relaxed branch carries a comment pointing at it, so the next
reader finds a decision rather than a hole.

## 7. Where the code lives

| file | contents |
|---|---|
| `components/transcript/filePaths.ts` | the grammar and segmentation — pure, no React |
| `components/transcript/pathScope.ts` | resolution (`resolveCandidates`) and the four-way classification — pure |
| `components/transcript/fileLinks.tsx` | `FileLinkProvider` (the session, and the machine's home), one link, the verify cache |
| `components/openFilePath.ts` | the lazy workbench pair (register, then open), and the three-state `fileExists` |
| `components/transcript/ToolCall.tsx` | the authoritative tool-call path (`unverified`) and `LinkedPaths` over output lines |
| `components/transcript/parts.tsx` | wiring for prose, user text, tool headline, tool output |
| `components/markdown/Markdown.tsx` | wiring for inline code and inert links |
| `workbench/services.ts` | `openFileEditor` gains an optional selection |
| `crates/cadre-fs/src/authorizer.rs` | the owner-scoped relaxation (§6) |

The two pure modules carry every rule a user notices when it breaks, which is why they are pure: a
table-driven test reaches them with no store, no socket and no workbench — the split `mentions.ts`
and `roots.ts` already follow.

## 8. Testing

New behaviour, each with a test that fails without the change:

- `filePaths.test.ts` — separators, the extension table, `:line`, `:line:col`, `#L42`, trailing
  punctuation, and the rejections: bare words, dotted hostnames, and — **from the #1076 corpus, with
  the occurrence counts written down** — HTTP routes, deleted worktrees, shell regexes, dotted
  identifiers, version numbers, and a bare extension.
- `pathScope.test.ts` — one case per classification, Windows case-folding, and
  `resolveCandidates`: cwd-then-roots, de-duplication, a climb that escapes one base but not another,
  and `~` against the machine's home (and nothing at all when no home has been learned).
- `fileLinks.test.tsx` — a machine that confirms it is underlined and opens; a machine that does
  **not** have it renders plain text with nothing clickable; a failed or refused check leaves the
  text alone rather than unlinking it; one stat across repeats and across in-flight duplicates; a
  negative answer expires and a newly written file starts linking; a remote session stats on its own
  machine; and an authoritative tool-call path links whatever the check says.
- A small Playwright spec: click a path in a transcript, assert the file opens in the right group.
  Its own file, because CI shards by file.
- `crates/cadre-fs` — an `owner` reads outside every root; an `observer` gets `outside-roots` for the
  same path; a relative path and a device name are still refused for an `owner`.

Verification is `pnpm test`, `cargo test -p cadre-fs`, the client e2e run, and screenshots of the
rendered link states — `session-file-links` and `session-file-links-dark`, whose fixture filesystem
holds some of the paths in the transcript and not the others, so one shot carries every state.
