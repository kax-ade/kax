# Releasing

How a build of the desktop app and the `cadre` CLI reaches users, and how to take one back.
Read it end to end before your first release. Every step here moves something that
already-installed clients poll.

## The shape of it

- **Source:** this repository (`DASHUIBOJI/gear-cadre`, private). Nothing here builds a release.
- **Pipeline and distribution:**
  [`DASHUIBOJI/gear-cadre-releases`](https://github.com/DASHUIBOJI/gear-cadre-releases) is private
  and holds no application source. Its release workflow, `.github/workflows/release.yml`, checks this repository
  out over a read-only token (`SOURCE_READ_TOKEN`). It builds three legs:

  | platform | artefacts |
  | --- | --- |
  | Windows x64 | NSIS `-setup.exe` |
  | macOS arm64 | `.dmg` for a first install, `.app.tar.gz` for the updater |
  | Linux x64 | `.AppImage`, built in `ubuntu:22.04` for a glibc 2.35 floor |

  It signs the updater payloads with minisign and publishes GitHub releases. The download page
  is hosted on EdgeOne. Keep secrets out of build logs.
- **Trigger:** `workflow_dispatch` only. There is no schedule and no push trigger: a human decides
  every publish.
- **Two releases per publish:**
  - `v<version>` is the archive. It is never pruned and is marked GitHub "Latest".
  - `latest` is a rolling alias. It exists because the feed URL is compiled into shipped clients
    and so can never move.
- **Two feeds, both updated every time.** Which one a client polls is fixed at build time by
  `CADRE_UPDATE_FEED_URL`:
  - `https://cadre-release.tc-imba.com/latest.json` is the EdgeOne mirror, from the
    `CADRE_DOWNLOAD_SITE_BASE` repository variable. Builds since that variable was set poll it.
  - Older builds poll the original
    `https://github.com/AlayaGear/gear-cadre-releases/releases/download/latest/latest.json`
    URL. The alias is maintained in the renamed release repository. An unauthenticated
    updater cannot fetch it while the repository is private.

  Both manifests name the same minisign-signed artefacts. The EdgeOne manifest points at the
  EdgeOne-hosted copy of any artefact small enough to mirror (EdgeOne's 25 MB per-file ceiling), and
  at GitHub for the rest. See `packages/client/scripts/build-download-site.mjs`.

  The current public EdgeOne feed lists assets in the private GitHub repository. Those links
  require repository access. Check the feed and each installer URL without credentials before
  announcing a public release.

## How the version is chosen

`release.yml`'s `version` job decides once, and every leg and both manifests use that value.

| `source-ref` input | published version | use for |
| --- | --- | --- |
| a branch or a SHA (default `main`) | `<tauri.conf.json MAJOR.MINOR>.<run_number>` | patch builds on a line |
| a tag `v<x.y.z>` | exactly `tauri.conf.json`'s version, which must equal `x.y.z` | the first build of a new line, or any build whose number you want to choose |

Four rules constrain it:

- **Numeric only.** The Windows MSI's WiX `ProductVersion` rejects `-alpha.1`-style suffixes
  (CONTRIBUTING.md, "What the version may look like").
- **Strictly increasing.** The updater offers only a strictly greater version. The `version` job
  therefore compares against the GitHub alias's `latest.json` and fails the run instead of
  publishing a build nobody would receive. It is not a hard guard, for three reasons:
  - it does not read the EdgeOne feed;
  - it **skips itself** if that manifest cannot be fetched;
  - after a rollback (below) it compares against the rolled-back version.
- **`run_number` is per workflow file.** It restarts at 1 if `release.yml` is renamed or moved.
  That is why the 0.2 line exists: the move on 2026-09-02 reset the counter, so the minor went up
  to start the patch space above the old line.
- **Dispatches and tag releases share one number line.** A dispatch on 0.3 publishes
  `0.3.<run_number>`, for example `0.3.17`. A later tag release of `v0.3.1` would then be
  refused as older. On a given minor, **pick one mode and stay in it.** For the alpha, use tag
  releases (below).

Bumping `tauri.conf.json`, `packages/client/src-tauri/Cargo.toml` and `crates/Cargo.toml` together
is described in CONTRIBUTING.md, "Bumping it". A drift test keeps the three equal.

## The alpha channel

**Decision: the `0.3.x` line is the public alpha. The first alpha is `0.3.0`, cut as a tag
release.** This is option (a) in #742:

- no separate update channel;
- the release title says "Alpha";
- the internal preview builds (`0.2.x`) are clearly behind it.

Every later alpha build bumps the patch in the three version files and is tag-released as
`v0.3.<n>`, so changelog versions are chosen rather than taken from a run counter.

A separate `latest-alpha.json` feed (option b) is to be designed before anything is called
"beta". That lets a stable line and testers stop sharing one feed. It needs a second
`CADRE_UPDATE_FEED_URL` compiled into the alpha builds, which is why it has to be decided
**before** the first build that would need it ships.

## Source tags: mapping a build back to a commit

Every published version has a tag `v<version>` in **this** repository at the commit it was built
from. `cadre --version` prints that commit too, as
`cadre 0.3.0 (commit 1a2b3c4d, protocol 0.1.0, macos native)`. Builds from before #742's change,
which includes 0.2.16, print no commit. The desktop app shows it under Settings → About.

- **Tag releases** make the tag first: you push `v<version>` here, then dispatch with it.
- **Dispatch releases** are tagged afterwards by hand. `release.yml` cannot do it, because its
  token is read-only by design: a write credential for this private repository in a public
  repository's secrets is a trade this project has not made. Take the SHA from the run's
  `Checking out the ref` step and tag it:

  ```sh
  git tag -a v0.2.16 7f36cdafb2a4d6957691197c6b55690d04d72edc -m "CADRE 0.2.16"
  git push origin v0.2.16
  ```

  Each leg checks `main` out separately, so a moving `main` could in principle build legs from
  different commits. **Dispatch with a SHA, not `main`,** and the question never arises.

Tags `v0.2.1` … `v0.2.16` were backfilled on 2026-09-25 from the release runs' logs (the SHA each
leg's checkout printed). Every leg of every run agreed on its SHA. `0.2.1` – `0.2.5` were built
from the same commit.

No workflow in this repository triggers on tags, so pushing one starts nothing.

## Checklist

### Before

In this order. Each step depends on the one before it.

1. **Write the `CHANGELOG.md` entry, and bump the version for a tag release.** Every release
   needs an entry headed exactly `## [x.y.z] — YYYY-MM-DD` (an em dash, the publish date). **No
   entry, no release:** the `version` job runs `changelog-cli.mjs check <version>` against the
   source and fails in seconds when the entry is missing. For a tag release, change the three
   version files (CONTRIBUTING.md, "Bumping it") in the same PR as the entry; otherwise the tag
   and `tauri.conf.json` disagree, and the `version` job refuses the run.

   A patch dispatch needs no bump, but its entry must name the version the run will produce:
   `<major>.<minor>.<next run number>`. Read the last number with
   `gh run list -R DASHUIBOJI/gear-cadre-releases --workflow release.yml --limit 1 --json number`
   and add one. Check the entry before dispatching:

   ```sh
   node packages/client/scripts/changelog-cli.mjs check <version>
   ```

   The same entry becomes the GitHub release notes, `latest.json`'s `notes`, the download site's
   front page and changelog page, and the app's "What's new" dialog, so write it for users and
   keep repo-relative links out of it.

   Draft the entry with:

   ```sh
   git log --format='%s' v<previous>..origin/main | grep -E '^(feat|fix|perf)' | sort
   ```

   Group it by scope, and for an alpha write "Highlights / Breaking / Known issues" by hand.
2. **Merge it, then pick the commit.** Use the merge commit or a later one on `origin/main`, and
   write down its full SHA.
3. **Main CI must be green for that SHA:** `gh run list --branch main --workflow CI`. A run that
   was cancelled by a later push, or that died on a runner, is not a green one. Re-run it with
   `gh run rerun <id> --failed`, or pick a later commit whose run is green.
4. **Give the commit a ref.** For a tag release this is the tag:
   `git tag -a v0.3.0 <sha> -m "CADRE 0.3.0 — Alpha" && git push origin v0.3.0`. For a dispatch it
   is a scratch branch, `git push origin <sha>:refs/heads/release-candidate`, which you delete
   afterwards. `gh workflow run` needs a branch or tag, not a SHA.
5. **Run the manual gates on that ref.** Each can be dispatched:
   - `gh workflow run ci.yml --ref <ref>` — the Linux gate, run against the ref itself;
   - `gh workflow run nightly.yml --ref <ref>` — the only run that includes
     `rust (daemon crates, windows)` and the macOS suites (it moved out of `ci.yml`);
   - `gh workflow run installer.yml --ref <ref>` — the Windows installer, built, installed and
     measured;
   - `gh workflow run vendor-drift.yml --ref <ref>` — live checks against the real
     `claude` / `codex` CLIs.
6. **Smoke-test a packaged build** of that commit: install it, sign in, and start a session. This
   matters most after a change to how the app talks to its own daemon, such as #746. The
   `installer.yml` artefacts are the same bundles the release makes, minus updater signing.

   **There is no staging step after the dispatch.** One `Publish` step writes the archive and the
   feed alias together, so this smoke test is the last chance to stop a bad build. For 0.2.16 the
   `.app` was built locally with `release.yml`'s own steps and run against an isolated state
   directory, so it did not touch a real install:

   ```sh
   CADRE_CONFIG_DIR=/tmp/smoke-cadre <app>/Contents/MacOS/cadre-desktop
   ```

   Seed `/tmp/smoke-cadre/gui/settings.json` with
   `{"daemonUrl":"ws://127.0.0.1:7979"}` so it cannot collide with a daemon already on 7878.
   Check the port is free first (`lsof -nP -iTCP:7979 -sTCP:LISTEN`), because other sessions'
   test daemons use 7979 too.

   **Stop the smoke daemon by its pid when the `cadre` under test predates #994's fix.** Before it,
   `stop --state-dir` found the daemon by port and defaulted to 7878 whatever `--state-dir` said;
   for 0.2.17 that stopped another session's daemon, and it had to be restarted by hand. A `cadre`
   with the fix stops the daemon the state directory's `daemon.lock` records, on the port it
   records, and stops nothing when that daemon is not running.

### Cut

```sh
# a tag release (the alpha's mode): the tag from step 4
gh workflow run release.yml -R DASHUIBOJI/gear-cadre-releases -f source-ref=v0.3.0 -f runners=hosted

# a patch dispatch on the current line: the full SHA, never `main`
gh workflow run release.yml -R DASHUIBOJI/gear-cadre-releases -f source-ref=<full sha> -f runners=hosted
```

**Pass `runners=hosted`.** The input defaults to `self-hosted`. A job whose labels match no
runner queues for up to 24 hours. Releases from 0.2.15 onward ran on hosted runners.

Watch it with `gh run watch -R DASHUIBOJI/gear-cadre-releases <run id>`. It takes about 20 minutes.

### Release notes

Nothing to do after the run. The workflow fills the notes of **both** releases (`v<version>` and
the `latest` alias), `latest.json`'s `notes`, and the download site from the `CHANGELOG.md` entry
(`changelog-cli.mjs notes <version>`), with the unsigned-build notice appended as a footer.

A re-run of the same version rewrites them from the same entry, so a hand edit on the GitHub page
does not survive one. To correct published notes, fix the entry and re-run, or for a typo apply the
same text to both releases by hand:

```sh
node packages/client/scripts/changelog-cli.mjs notes <version> > notes.md
gh release edit v<version> -R DASHUIBOJI/gear-cadre-releases --notes-file notes.md
gh release edit latest     -R DASHUIBOJI/gear-cadre-releases --notes-file notes.md
```

Keep exploit detail out of security notes. Say that a fix is included, and name any mitigation for
older builds.

### After: verify

1. **Artefacts.** `gh release view v<version> -R DASHUIBOJI/gear-cadre-releases` lists these, each
   with its `.sig` where the updater uses it:
   - `*_x64-setup.exe`;
   - `*_aarch64.dmg`;
   - `*.app.tar.gz`;
   - `*_amd64.AppImage`;
   - `latest.json`.

   The publish job still runs if a leg failed, so a platform can be missing from a green-looking
   publish.
2. **Both feeds advertise the version, for all three platforms:**

   ```sh
   curl -fsSL https://cadre-release.tc-imba.com/latest.json \
     | jq '{version, platforms: (.platforms | keys)}'
   gh release download latest -R DASHUIBOJI/gear-cadre-releases -p latest.json -O - \
     | jq '{version, platforms: (.platforms | keys)}'
   ```

3. **Tag the source** if it was a dispatch (above), and delete the `release-candidate` branch.
4. **Download page**: <https://cadre-release.tc-imba.com/> names the new version.
5. **Raise the relay floor if this release carries a pending one.** Check
   [Pending floor raises](#pending-floor-raises) below. If this release is the version a pending
   raise waits for, do that raise now, once steps 1 and 2 show both feeds serving it. Then remove
   its entry from the list.

## Relay compatibility: `minClientVersion`

The relay's `GET /version` returns `apiVersion` and `minClientVersion`. Both are hand-bumped
constants in `services/api/internal/server/version.go`. There is no environment override, so a
change reaches a relay only when it is **rebuilt and redeployed**. The hosted relay
(`cadre.tc-imba.com`) is deployed by hand: nothing in this repository pushes images or deploys it.

What the floor does and does not do:

- The desktop app checks it **only at sign-in**, in `probeRelay` (`packages/client/src/relay/version.ts`).
  A build below the floor is refused with "this relay needs a newer version" before a password is
  typed.
- It does **not** disconnect or nag a client that is already signed in. The update feed moves
  those clients, not this number.

When to raise it:

- when a relay change would break older clients;
- when an older client is unsafe to keep admitting, as with a security fix.

Raise it to the first build that has the fix, once that build is published and both feeds serve
it — never before. Otherwise nobody can sign in with a build they can actually download.

Tell people who run their own relays first: raising it on their deployment locks out their users'
older builds at sign-in.

### Pending floor raises

Raises that are decided but wait for a release. The release agent does them in after-step 5 of
the checklist.

- **0.3.0: key-binding proofs and the daemon identity challenge (#995 §1, §2).** 0.3.0 is the first
  build that signs key-binding proofs over the `cadre-key-binding:v1:` transcript and challenges
  the local daemon before sending its loopback token. Once 0.3.0 is published and both feeds serve
  it, raise `MinClientVersion` in `services/api/internal/server/version.go` to `0.3.0`. That one
  edit also makes `LegacyKeyProofRefused()` true, so the relay refuses the bare-nonce binding proof
  (`KeyBindingProofSince`). In the same change, remove the client-side fallbacks that end with
  that window: the bare-nonce retry in `withKeyBindingProof`
  (`packages/transport/src/relay-client.ts`) and in `run_device_login`
  (`crates/cadre-cli/src/verbs/pair.rs`), and the identity check's legacy boot-nonce path
  (`judgeIdentity` in `packages/transport/src/identity.ts`, `verify_daemon_identity` in
  `crates/cadre-transport/src/identity.rs`). Before you raise the floor, grep the relay's logs for
  `legacy key proof accepted`: whatever still sends that line is what the raise will lock out.

The last raise, 0.2.18 for device-key proof (#871, #903), moved in-tree after the
0.2.18 release, and the hosted relay is redeployed from that tree with
`CADRE_API_REQUIRE_KEY_PROOF=true` in the same deploy (recorded on #748). The switch and the floor move together,
never the switch alone. Otherwise older desktop builds get a failed sign-in instead of an
"update" message.

## Release order for plugin schema changes

A change to the plugin manifest schema (a new contribution kind such as `panelSection` or
`panelView`, a new permission, any new manifest field) ships in three places on three schedules:
the desktop client, the daemon, and the hosted plugin registry. Two orders matter.

### The registry before any plugin that uses the new schema

Deploy the hosted registry first. Publish a plugin that relies on the new schema only after that.
(#1103)

The registry validates every published manifest against the schema embedded in its own binary
(`services/api/internal/registry/manifest.schema.json`, loaded by `manifest_schema.go`). There is
no runtime override, so the registry accepts a new kind or permission only once it is **rebuilt and
redeployed** from a `main` that has the change. Like the relay, it is deployed by hand.

Each deployed registry advertises its embedded manifest schema capabilities at
`GET /registry/v1/schema` (`sha256`, `contributionKinds`, and `permissions`). Before authenticating
or uploading an archive, `cadre plugin publish` checks that endpoint and refuses early — naming the
unsupported contribution kind(s) or permission(s) and instructing a registry redeploy — whenever the
target registry predates what the archive declares. Older registries that do not serve
`/registry/v1/schema` fall through to the upload, where the refusal surfaces at publish time as
`manifest is invalid at /contributions/0/kind: ...` (as happened with `cadre.git-panel@0.1.0` on
2026-10-01).

### Daemon-side roster filtering and legacy release order

Option 1 of #1122 (#1067 §3.2) is implemented: clients advertise their `protocolVersion` and
`supportedContributionKinds` in `client.hello` (protocol `0.1.2+`, patch-skew compatible with
`0.1.0`/`0.1.1`), and the daemon filters every `machine.plugins.result` reply and broadcast per
peer (per socket on the local WebSocket server; per relay-authenticated `senderUserId` over the
relay forwarder, fanning out per authorized grantee user whenever any peer advertises a narrower
set so un-helloed grantees still receive broadcasts while restricted peers never receive unfiltered
room broadcasts). Any package declaring a contribution kind outside the requesting client's
advertised list is omitted from `plugins` and reported as present-but-unloadable in `unreadable`
with `reason: "unknown-contribution"`, so an older client loses that package alone rather than
failing the whole roster parse. Note that because relay frames target users rather than individual
devices, a user running two mixed-version clients simultaneously over the relay shares the latest
`client.hello` capability set for that user.

For **legacy clients** built before `client.hello.supportedContributionKinds` (which omit the field
and therefore cannot be filtered per peer), the scheduling rule from #1067 §3.2 option 2 still
applies while those builds remain in the support window:

- A new contribution kind must not ship in a release while any unsupported legacy client/daemon pair
  without `supportedContributionKinds` or per-entry repair can differ.
- The local daemon ships inside the desktop app, so a local pair always matches. The pairs that can
  differ are a client driving a **remote** machine over the relay, and a self-hosted relay's users
  on older builds.
- Desktop 0.2.19 and later (#1101) also read a roster per entry: an unknown kind drops that
  contribution, and an entry it cannot read is listed under *Not loaded* in the Store. A client
  older than 0.2.19 fails to parse the whole roster, and its Store goes empty with no message.

## Rollback

The updater never downgrades. It installs only a strictly greater version. So "rolling back" is
two separate actions.

### 1. Stop the spread: re-point the feeds at the previous version

This stops installs that have not yet updated from taking the bad build. It does nothing for
installs that already have it.

**GitHub feed (the `latest` alias).** The archive of every build is intact, so restore the
previous version's assets and a manifest whose URLs point at them:

```sh
prev=0.2.15
gh release download v$prev -R DASHUIBOJI/gear-cadre-releases -p latest.json -D rollback
# the archive's manifest points at /download/v$prev/, which is fine for a rollback: those assets exist forever
gh release upload latest -R DASHUIBOJI/gear-cadre-releases --clobber rollback/latest.json
# GitHub's "Latest" badge and the /releases/latest redirect still name the bad build until this runs
gh release edit v$prev -R DASHUIBOJI/gear-cadre-releases --latest
```

That makes the alias's `latest.json` advertise the previous version, with URLs into its own
archive. Four things it leaves alone:

- the alias release's **title** still names the bad version;
- its page still lists the bad installers (`gh release delete-asset latest <name>` removes them);
- **neither download page** links to the alias. Both link to `/download/v<version>/` or to their
  own mirrored copies;
- the EdgeOne feed below.

**EdgeOne feed and download page** (`cadre-release.tc-imba.com`). This site is a static deploy made
by the release run's `mirror` job, and only that job holds `EDGEONE_API_TOKEN`. Its `latest.json`
may point at **EdgeOne-hosted copies** of the bad build, which only a redeploy removes. Either:

- **re-run the `mirror` job of the previous version's release run**:
  `gh run rerun <run id> -R DASHUIBOJI/gear-cadre-releases --job <mirror job id>`, with the job id
  from `gh run view <run id> -R DASHUIBOJI/gear-cadre-releases --json jobs`. This works while that
  run's `download-site-edgeone` artefact is retained (7 days); or
- rebuild the site from the archive with `packages/client/scripts/build-download-site.mjs`, and
  deploy it with the EdgeOne CLI and the token.

The first is the one to try; the second is the fallback once the artefact has expired.

Then check both feeds with the loop under "After: verify".

### 2. Remediate: ship a higher version

Installs already on the bad build move only to a **greater** version. Dispatch either a revert on
`main`, or the last good commit, as a new build: a dispatch takes the next `run_number`, so it is
automatically higher. Re-point nothing afterwards. The new publish restores both feeds normally.

On a line cut by tag releases, bump the patch and tag instead.

### The drill

**2026-09-25, dry run (#742).** The live feed was not changed, because a live drill moves every
installed client and needs the owner's go-ahead. What was checked:

- that the rollback inputs exist and are self-consistent;
- that `v0.2.15`'s archived `latest.json` names `0.2.15`;
- that it has URLs for all three platforms under `/download/v0.2.15/`, each returning 200 with a
  signature;
- that re-uploading it as the alias's manifest is the whole of step 1 on GitHub.

Still to do: run step 1 against the live feed once, at a quiet moment, then restore by
re-uploading the current version's manifest. Record the outcome here.

## The updater signing key

`TAURI_SIGNING_PRIVATE_KEY` signs every update. Every installed client trusts its public half,
which is compiled in from `CADRE_UPDATE_PUBKEY`. **It is the most powerful secret in the
project.** Whoever holds it can push arbitrary code to every install through the feed.

- **What it is.** A minisign key, id `36106FA1025CF866`, generated 2026-08-30. It has no
  passphrase, so `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` is deliberately unset. A passphrase would
  sit beside the key in the same secret store and protect nothing.
- **Where it lives.** A repository secret in `gear-cadre-releases`. Only the `build` legs read it,
  and those run with `contents: read`. **Anyone with write access to that repository can dispatch
  a release, and so can get this key to sign.** Keep that set as small as the set of people you
  would trust with the key itself.

  Moving the secret into a GitHub **environment** with required reviewers would make a signing
  run need a second person's approval. That is the recommended next step, and it is a
  releases-repository setting.
- **Backup.** The private half is unrecoverable. Lose it and every existing install is orphaned,
  because no future update can be verified against the key they trust. It must also exist
  **offline**, outside GitHub and CI: an encrypted copy under two-person control, such as a
  password-manager vault shared by two maintainers, or an encrypted file on removable media in
  two places.

  Record who holds the backups, and when they were last checked, in the private tracker, not
  here. Never paste the key into an issue, a log, a chat or this file.
- **Rotation, planned before it is needed.** A client learns a new public key only through an
  update signed by the old one. So:
  1. generate a new pair (`pnpm --filter @cadre/client tauri signer generate`);
  2. ship one release, signed with the **old** key, whose compiled-in `CADRE_UPDATE_PUBKEY` is
     the **new** public key;
  3. give clients time to take it;
  4. switch the `TAURI_SIGNING_PRIVATE_KEY` secret to the new private key.

  Clients that skipped the bridge release cannot verify anything after the switch, and must
  reinstall by hand. Keep the bridge window long and announce it. Rotation has not yet been
  tested. Test it once on a throwaway feed before it is ever needed for real.
- **If it leaks.** Assume every install can be sent a malicious update.
  1. Pause releases.
  2. Rotate as above, as fast as possible. The bridge release is signed with the leaked key,
     which is unavoidable.
  3. Tell users to verify the next update's source, and publish SHA-256 checksums of the
     installers from a channel the attacker does not control.
  4. Move the secret into an environment with required reviewers before the next publish.

## Secrets and settings this depends on

All of these are in `gear-cadre-releases`, never in this repository:

| name | kind | what it is |
| --- | --- | --- |
| `SOURCE_READ_TOKEN` | secret | fine-grained PAT, `Contents: Read` on this repository only |
| `TAURI_SIGNING_PRIVATE_KEY` | secret | the updater key, above |
| `CADRE_UPDATE_PUBKEY` | secret | its public half; kept out of `tauri.conf.json` so forks get an inert updater |
| `EDGEONE_API_TOKEN` | secret, optional | EdgeOne Pages deploy; the mirror skips itself without it |
| `CADRE_DOWNLOAD_SITE_BASE` | variable | `https://cadre-release.tc-imba.com`, compiled in as the feed |
| `CADRE_DOWNLOAD_SITE_PROJECT` | variable, optional | EdgeOne project name, default `gear-cadre` |

**The official relay URL is not one of them, and should not become one.** The relay the app
offers at first run is compiled in from `CADRE_OFFICIAL_RELAY_URL`, whose one home is
[`packages/client/distribution.env`](../packages/client/distribution.env) in this repository
(#748). `installer.yml` loads that file; `release.yml` still sets its own literal and does not
check the file out, so until it is changed to load it the same way, switching the relay's
domain means editing both. The file says so beside the value.
