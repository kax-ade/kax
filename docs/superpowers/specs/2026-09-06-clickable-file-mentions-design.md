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
2. It contains a `/` or `\` separator, **or** its last segment matches the known-file table
   (extensions `.ts .tsx .js .jsx .rs .go .py .md .json .toml .yaml .yml .css .html .sh .sql .txt`
   and bare names `Cargo.toml`, `Makefile`, `Dockerfile`, `CLAUDE.md`, `AGENTS.md`).
3. After stripping trailing punctuation (`. , ; : ) ] } ' " `` `), something is left.

It may carry a position suffix: `:line`, `:line:col`, or `#L<line>`. The suffix is parsed off the
path and carried separately.

The two rejections that matter, both pinned by tests:

- **bare words** — `design`, `main`, `the plan` have no separator and no known extension;
- **dotted hostnames** — `relay.example.com` has no separator and `com` is not in the table. This is
  the same trap `Markdown.tsx:132` records for autolinks ("agents label links with filenames
  constantly"), answered the same way: an allow-list, not a dot.

Applied to:

- **assistant prose** — text runs and inline code spans;
- **user message text** — over the `text` segments `segmentMessage` leaves between @-mentions, so
  people-mentions are untouched;
- **tool output lines** — the same grammar per line;
- **inert markdown links** — `Markdown.tsx` renders a non-external link as dead text
  (`data-markdown-link="inert"`). When its `href` matches the grammar it becomes a file link
  instead. `[the spec](docs/design.md)` currently does nothing at all.

## 3. Resolution

A path resolves against the **owning session's `cwd`, on the session's `machineId`**. Relative paths
join the cwd; absolute paths stand. Normalisation is `fs/sandbox.ts`'s `normalize`.

`pathScope(absolute, context)` then classifies it against what the store already holds:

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

## 4. Verification on hover

The link paints immediately from the grammar; hovering it (or focusing it from the keyboard) fires
one `fs.stat` against the session's machine.

- A hit leaves the link as it is.
- A miss renders it muted, titled "not found on `<machine>`", and **still clickable** — the file may
  exist by the time the click lands.

Cached per `(machineId, absolutePath)` with a 30-second TTL. A TTL rather than a permanent cache
because the agent creates files continuously: a permanent "missing" would outlive the `Write` that
fixes it by the whole life of the page.

`fs.stat` is one path per request with no batch form, so this is deliberately hover-triggered rather
than eager. A transcript scrolled past costs nothing.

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

A failure surfaces inline on the link — a title and a muted state — never a silent no-op.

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
| `components/transcript/pathScope.ts` | resolution and the four-way classification — pure |
| `components/FileLink.tsx` | one link: scope mark, hover stat, click |
| `components/openFilePath.ts` | the lazy workbench pair (register, then open) |
| `components/transcript/parts.tsx` | wiring for prose, user text, tool headline, tool output |
| `components/markdown/Markdown.tsx` | wiring for inline code and inert links |
| `workbench/services.ts` | `openFileEditor` gains an optional selection |
| `crates/cadre-fs/src/authorizer.rs` | the owner-scoped relaxation |

The two pure modules carry every rule a user notices when it breaks, which is why they are pure: a
table-driven test reaches them with no store, no socket and no workbench — the split `mentions.ts`
and `roots.ts` already follow.

## 8. Testing

New behaviour, each with a test that fails without the change:

- `filePaths.test.ts` — separators, the extension table, `:line`, `:line:col`, `#L42`, trailing
  punctuation, and the two rejections (bare words, dotted hostnames).
- `pathScope.test.ts` — one case per classification, plus Windows case-folding.
- `FileLink.test.tsx` — muted when outside; register-then-open in that order; the line passed
  through; the miss state after a failed stat.
- A small Playwright spec: click a path in a transcript, assert the file opens in the right group.
  Its own file, because CI shards by file.
- `crates/cadre-fs` — an `owner` reads outside every root; an `observer` gets `outside-roots` for the
  same path; a relative path and a device name are still refused for an `owner`.

Verification is `pnpm test`, `cargo test -p cadre-fs`, the client e2e run, and screenshots of the
rendered link states.
