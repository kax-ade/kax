# Changelog: one source, shown on the release site and in the app

Date: 2026-10-23. Status: approved design.

## Goal

Every published CADRE version has a changelog entry describing what changed since the previous
published version. Users can read it in three places: the GitHub release page, the download site
(`cadre-release.tc-imba.com`), and the desktop app — automatically on the first launch after an
update, and on demand from Settings. History is rebuilt for every version already published
(0.1.14 – 0.2.22). From the next release on, writing the entry is a precondition of publishing,
and everything downstream fills itself in.

Non-goals: translated entries (English only; the surrounding UI labels are localized as usual),
generating prose from commits automatically, notes for versions newer than the running app.

## 1. `CHANGELOG.md` is the single source

The root `CHANGELOG.md` stays hand-written and becomes machine-readable by convention:

- A version entry starts with exactly `## [MAJOR.MINOR.PATCH] — YYYY-MM-DD` (em dash). Optional
  `### Added` / `### Changed` / `### Fixed` / `### Security` subsections, each a bullet list citing
  PR numbers. A first paragraph under the heading is the one-line summary.
- `## [Unreleased] …` and any non-version `##` heading are ignored by tools.
- Entries are newest first. The date is the publish date of the GitHub release (UTC date).

### Backfill

Every published version 0.1.14 – 0.2.22 gets its own full entry, reconstructed from the commits
between the previous published build's source commit and its own:

- 0.2.x source commits are read from each `gear-cadre-releases` release run's checkout log
  (`HEAD is now at <sha>`); 0.1.x from the old in-repo `release.yml` runs' `headSha`
  (runs 14 – 20 → 0.1.14 – 0.1.20).
- The 0.2.1 – 0.2.15 summary table is replaced by entries. Every published version has its own
  entry; builds from identical source (0.2.2 – 0.2.5 repeat 0.2.1's source) get a one-line entry
  saying so. Unpublished numbers (0.2.6, 0.2.14) are noted in one line in the next entry.
- Existing entries (0.2.16 – 0.2.19, 0.2.22) are kept and checked against their commit ranges;
  0.2.19's date is corrected to 2026-10-12; 0.2.20 and 0.2.21 are written.
- Missing source tags `v0.1.14` – `v0.1.20` are created in this repository at those commits, so
  the file's "every version has a matching tag" statement is true.

### Parser

One dependency-free ES module, `packages/client/scripts/changelog.mjs` (with a `.d.ts`), used by
the release workflow, the site builder, a CI check and the app:

- `parseChangelog(text) → Entry[]` where `Entry = { version, date, markdown }` (`markdown` is the
  body below the heading).
- `entryFor(entries, version)` → the entry for `version`, or `undefined`.
- `entriesBetween(entries, afterExclusive, upToInclusive)` → newest first.
- `compareVersions(a, b)` numeric `MAJOR.MINOR.PATCH` comparison.
- CLI: `node changelog.mjs notes <version> [--file CHANGELOG.md]` prints the entry body (exit 1
  with a message naming the expected heading when absent); `node changelog.mjs check <version>`
  validates the whole file parses, versions are strictly descending, dates are valid, and an entry
  for `<version>` exists.

## 2. Release pipeline

Changes in `AlayaGear/gear-cadre-releases` `release.yml` (its own PR):

- The `version` job, after deciding the version, runs `changelog.mjs check <version>` against the
  checked-out source. **No entry, no release** — the run fails before any build with the expected
  heading in the error. The sparse checkouts that need it include `CHANGELOG.md` and
  `packages/client/scripts/changelog.mjs`.
- The `Publish` step writes `changelog.mjs notes <version>` to a notes file and uses it for both
  `v<version>` and `latest` (`--notes-file`), replacing the fixed one-liner. The unsigned-build
  notice becomes a fixed footer appended to the notes.
- Both `update-manifest.mjs` runs get `--notes "$(…notes…)"`, so `latest.json` carries it.
- `build-download-site.mjs` gets `--changelog CHANGELOG.md`.

Consequence: tag releases are the normal path — bump the three version files and write the entry
in one PR, then dispatch `source-ref=v<version>`. A SHA dispatch still works, but its entry must
name the version the run will produce (next run number).

In this repository:

- CI runs `node packages/client/scripts/changelog.mjs check <tauri.conf.json version>`. Between
  releases the in-tree version is the last released one, which always has an entry.
- `docs/releasing.md` and CONTRIBUTING.md's release section describe the new order (entry
  before dispatch) and drop the post-run "paste the notes" step.

## 3. Download site

`build-download-site.mjs --changelog <file>`:

- Renders Markdown to HTML at build time with `changelog.mjs`'s own dependency-free subset
  renderer (the release workflow's sparse checkout has no `node_modules`), links restricted to
  `http(s)`, escaping all raw HTML.
- Front page (`index.html` template): a "What's new" section under the download buttons with the
  current entry (the version is already in the stamp above it), and a "Full changelog" link.
- New `changelog.html` with every entry, each with an anchor `#v<version>`, styled like the
  front page.
- `downloads.json` gains `notesHtml` (the current entry, pre-rendered and escaped), which the
  page assigns as-is; anyone wanting Markdown reads `latest.json`'s `notes`.
- Without `--changelog` the site builds exactly as today (old workflow revisions keep working).

The site is rebuilt only by a release run, so this goes live with the next release.

## 4. Desktop app

### Content

`CHANGELOG.md` is bundled with the existing `?raw` lazy-import pattern
(`thirdPartyNotices.ts`), parsed with the shared parser, and rendered with `MarkdownContent`
(`document` variant). Offline, and always matching the build. Bundle cost is one lazily loaded
chunk.

### "What's new" dialog

`WhatsNewDialog` (built on the existing `Dialog`), two modes:

- **since** — entries in `(lastSeenVersion, currentVersion]`, newest first, titled "What's new in
  <version>"; a "View full changelog" button switches to full mode.
- **full** — every entry, titled "Changelog".

If the running version has no entry (a source build between releases), the since-mode shows
nothing and is not opened.

### First launch after an update

A new persisted setting `lastSeenVersion: string | null` in the settings document
(`~/.cadre/gui/settings`, following the `autoInstallUpdates` pattern). On startup, once
settings are loaded and the app version is known (`getAppVersion()`):

| state | action |
|---|---|
| settings document did not exist (fresh install) | record current version, no dialog |
| settings exist, `lastSeenVersion` absent (upgrade to the first build with this feature) | open since-mode with only the current entry |
| `lastSeenVersion` < current | open since-mode for the range |
| `lastSeenVersion` ≥ current | nothing |

Closing the dialog records the current version. The decision is a pure function
(`decideWhatsNew`) so it is unit-tested apart from the UI. Desktop only; the browser build never
auto-opens (it has no install/update), but keeps the Settings button.

### Settings

Settings › About gets a "What's new" button opening the dialog in full mode. Labels are added to
the `en` and `zh-CN` catalogs.

## 5. Testing

- Parser: unit tests against fixtures (`Unreleased`, malformed headings, ordering)
  and against the real `CHANGELOG.md` (it parses, every published version from 0.1.14 has an
  entry). Mutation-checked: break the heading regex and watch it go red.
- `decideWhatsNew`: every row of the table above, plus a skipped-update range.
- Site builder: output contains the current entry on the front page, every anchor in
  `changelog.html`, raw HTML escaped, and is unchanged without `--changelog`.
- App: a scenario for the dialog (both modes) for screenshots; e2e for opening it from
  Settings › About and for the since-mode on a seeded older `lastSeenVersion`.
- Workflow: the notes/check steps exercised locally against the source tree; the workflow PR is
  validated with a dry `check` of the current version.

## 6. Outward-facing steps (confirmed with the user before each)

- Pushing tags `v0.1.14` – `v0.1.20` to `gear-cadre`.
- The `gear-cadre-releases` workflow PR.
- Optionally, rewriting the notes of the 27 existing GitHub releases from the backfilled entries
  (a one-off script using `changelog.mjs notes`).
