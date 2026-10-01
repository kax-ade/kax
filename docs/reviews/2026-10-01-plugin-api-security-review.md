# Independent security review — the plugin system, as it ships (2026-10-01)

EPIC #757 §3E, second pass. #1067 makes an independent security review a condition for shipping
third-party plugins; this is that review, over the surface merged in the two days before it:
the contribution kinds and the frame host (#1080, #1095), the data API and the gate
(#1069, #1082), attribution (#1090, #1091), the roster reader (#1101), and the plugins repo's
client half (`frame-runtime`, `cadre.git-panel`).

> **Handling.** Internal, and the repository goes public (#738). Everything below is written at
> **fix-brief depth** — what is wrong, where it is, and what the repair is. No step-by-step
> exploit, no payloads, no URLs. Anything that would be sensitive in a public tree is marked
> `[private]` and belongs in the tracker rather than here.

## How this was done

- **Baseline:** `origin/main` @ **`4d5bb415`** (2026-10-01). Every anchor below is against it
  unless it says otherwise.
- **A note on the baseline, because it moved under this review.** The review was scoped against
  `902baeae` and five commits landed while it ran. Two of them overlap the scope and the findings
  were re-checked against the tip: `d2fe0513` (#1111) fixes the `sendImage` attribution defect, so
  it is **not** filed below; `afa370eb` (#1107) rewrites the plugin documentation and
  **pre-empts** one finding that would otherwise have been the largest here — `docs/known-limitations.md`
  now states the permission deferral, the service limit, the registry's integrity-not-identity
  posture and the frame-network gap, all honestly. That is recorded under "Checked and found
  sound" rather than as a finding, and it is the reason the top of this list is shorter than the
  first draft's.
- **Reviewers:** four fresh-context Claude sessions, one per area (attribution; the roster reader;
  the frame host and sandbox; the plugins repo's client half), none of which had watched the code
  being written, each told to read the source rather than the issues. The coordinating session
  re-read the source behind every finding below before filing it, and re-verified each one against
  `4d5bb415`.
- **Proof of concept:** throwaway tests in throwaway worktrees — Rust integration tests against the
  real daemon (in a private `CARGO_TARGET_DIR`, so no other session's build was touched), vitests
  against the real bridge and frame controller, a `node` repro of the rust/TS tolerant readers, and
  a scratch harness on the plugin's own `view.ts` under jsdom. Everything was deleted; the worktree
  is source-clean. Nothing was committed, nothing was pushed, no hosted service was touched.
- **Confirmed** means a PoC reproduced it, or the whole chain is traced in code with no unexercised
  hop (marked "confirmed by code trace"). **Suspected** means a plausible chain with at least one
  unexercised hop.

### The outside pass, and its triage

Per the review loop, the finished document went to **Codex** (`gpt-6-astra`, `high`, read-only) with
the text pasted in. It returned seven findings. Its own note is the important one: *"Source
verification is blocked"* — its file reader shells out, so it read the document and nothing else,
and **none of its source claims were verified**. Triage against the tree, as the loop requires:

| # | finding | outcome |
|---|---|---|
| 1 | the verdict outruns the evidence while packaged-frame IPC is unverified | **confirmed** — the verdict now names all four P1s as the gate and says where its evidence is weaker |
| 2 | P1-03 was not confirmed against the *pinned* plugin revision | **confirmed** — the submodule pin could not be resolved here; the caveat is now in the finding, with the argument that the finding stands either way |
| 3 | P2-07's fallback misclassifies genuinely invalid manifests | **confirmed** — the fix brief is now scoped to open-enum fields |
| 4 | the verdict silently exempts P1-04 under the document's own P1 definition | **confirmed** — the verdict was narrowed to P1-01/P1-03 and now names all four |
| 5 | P2-05 leaves a schema contradiction: TS bounds the id yet the value arrives multi-megabyte | **confirmed, and it changed the finding** — the client never validates an outbound command, so the schema bound is not the defence; the fix brief now leads with the daemon's decoder |
| 6 | P2-09's table label says "confirmed (PoC)" where the finding says trace | **confirmed** — a transcription slip; the table now says trace |
| 7 | the amplification input-size figure is wrong (JSON `null` costs ~5 bytes, not 2) | **confirmed** — the figure is gone and the PoC's own 2.5 MB is quoted |

No findings were rejected. Five of the seven are defects in *this document* rather than in the
product, which is the expected yield from a reviewer that could see only the text; the tree was the
tiebreaker for every one. Finding 5 is the one substantive addition, and it made a P2-05 fix brief
wrong in the direction that would have shipped a non-fix. Because Codex could not reach the source,
**the source checks backing findings 2 and 5 were run by hand** before either was applied.

## Ranked findings

| # | sev | status | finding | issue |
|---|---|---|---|---|
| P1-01 | high | confirmed (trace) | `data:*`/`panel` are declared, shown at install and read **nowhere**; a plugin that declares nothing reads everything the family offers | #1113 **P1** |
| P1-02 | high | confirmed (trace + PoC) | A held `@`-mention turn loses the plugin attribution — the queue half's bug, in the branch beside it | #1114 **P1** |
| P1-03 | high | confirmed (trace) | The reference consumer, `cadre.git-panel`, cannot read anything: the result envelope it unwraps does not exist on the host side | #1116 **P1** |
| P1-04 | med | confirmed (trace) | `panelView` (and `panelSection.frame`) are advertised in a public schema with no implementation — `input`, `open`, and `frame` are inert | #1115 **P1** |
| P2-05 | med | confirmed (PoC) | An unbounded `pluginId` on `session.input` is charged against the 4 MiB replay ring; one turn evicts it | #1117 **P2** |
| P2-06 | med | confirmed (PoC) | `unreadable[]` is a new uncapped wire array a peer roster can amplify cheaply, and the Store renders all of it | #1118 **P2** |
| P2-07 | med | confirmed (trace) | A newer member of a closed enum inside the manifest is reported as `malformed-manifest`, not `unknown-contribution` | #1119 **P2** |
| P2-08 | med | confirmed (trace) | Daemon-forwarded reads skip the redaction projection, so `vcs.summary` hands a frame absolute paths — against the family's declared default | #1120 **P2** |
| P2-09 | low | confirmed (trace) | A `native` `panelView` takes the retained-live frame path, where a tab switch hides a frame instead of tearing it down | #1121 **P2** |
| P2-10 | low | suspected | Diagnosis rows are dropped silently in three places, so a "Not loaded" list can be shorter than the truth with no trace | #1123 **P2** |
| P2-11 | low | suspected | The `panelView` compatibility gap #1067 §3.2 named as its P1 item is unmitigated; the version gate that would catch it is inert | #1122 **P2** |

### Suspected, not filed

| sev | finding | why not filed |
|---|---|---|
| low | `cadre.git-panel`'s README and `view.ts` both say "a method outside the declaration is refused by the host", which is false while permissions are unenforced | it is a consequence of P1-01 and repeats it; third-party authors will copy whichever the docs say, and the docs are right. Folded into P1-01's fix brief. |
| low | `PluginStorePage.tsx:1842` renders "This plugin asks for no permissions." for a manifest with `permissions: []` — a clean bill of health in the one dialog that lists what a plugin asked for | the stronger version of this is P1-01; on its own it is a one-line copy change and belongs with that fix. |
| low | the TS tolerant reader clamps `reason` with `.slice()`, which can split a surrogate pair where the Rust twin walks `char_indices` (`envelope.ts:145` vs `frame.rs:231`) | no TS→Rust re-encode path was found in the tree, so the hop that would matter is unexercised. |
| info | there is no ledger for plugin reads, while the turn attribution (#1090) is careful; "who read what" has no record at all | a product decision rather than a defect (see "Decisions this review is not taking"). |

## Findings

### P1-01 — the declared permissions are read nowhere, so `permissions: []` reads everything

`PluginPermission`'s comment says what stands in for enforcement (`packages/protocol/src/plugins.ts:47-56`),
and the code matches the comment. The finding is what the comment does not say: the substitute has
**the same reach as the thing it substitutes for**, so a plugin that declares nothing is answered
exactly like one that declares the whole list.

The consumer sweep is short enough to state completely. The only read of `manifest.permissions` in
the repository is `packages/client/src/workbench/pluginFrames.ts:100` → `pluginFrameSandbox`
(`:86-88`) → the `sandbox` attribute (`workbench/pluginPane.tsx:629`), for `downloads`. **No Rust
path reads `.permissions` at all** — `grep` over `crates/` returns only test fixtures — and the
daemon's own permission logic is the `PluginCall` router, which reads a *service's* method list, not
the manifest's permission list. In the client, `pluginDataBridge.ts`'s three-rule routing
(`:31-52`) and `pluginData.ts`'s selector layer never look at a permission; nothing on the
`plugin.data.*` dispatch path does.

Scenario: a third-party package goes into the Store with `"permissions": []`. Its `panelSection`
frame calls `plugin.data.sessions.list` and `plugin.data.sessions.events` for every session its
scope sees, and `plugin.data.vcs.summary`/`.diff` for each of their checkouts. Every one is
answered. The install screen shows no data chip for that plugin, because there is nothing to show —
and `docs/known-limitations.md` (as of #1107) says so in prose, which is the honest disclosure the
deferral rests on. So this is **not** a hidden gap; it is a stated deferral whose consequence is
that the disclosure and the capability have come apart. That is a P1 because it blocks shipping
third-party plugin install with an install screen that means anything.

The behaviour is deliberate and pinned: `workbench/pluginBridge.test.ts:1068,1083` build manifests
with `permissions: []`, and `pluginDataBridge.test.ts`'s header calls the family "the substitute
for permission enforcement".

**Fix brief.** One of two, and the choice is the owner's (it is his deferral): (a) read the
declared list at the `plugin.data.*` dispatch — one check beside the existing `effect` lookup,
refusing a family member whose permission the manifest does not declare, with the mapping
`machine`/`sessions.*`/`presence` → `data:sessions`, `vcs.*` → `data:git`; or (b) keep the deferral
and make the install screen say it per-plugin rather than in one fixed sentence — a chip reading
"No data permissions declared; this build still answers its reads" is the honest form. (a) is the
smaller change and the one that makes the enum mean what it says. Either way, `cadre.git-panel`'s
README and `view.ts:15-16` currently assert (a) and must be corrected if (b) is chosen.

### P1-02 — a held mention turn loses the plugin attribution

The mention branch runs before the queue and delivery branches in `SessionManager::handle`, and it
builds its `user_message` from scratch. This is the same defect as the image one #1111 fixed, in the
branch beside it.

`crates/cadre-daemon/src/ops.rs:1621-1630` emits the held turn as
`json!({userId, name, text, mentions})` — `command.plugin_origin` is never read on that path, while
the ordinary emit at `:1895-1898` stamps it and the queue carries it
(`session.rs:186`, `:559-589`). Confirmed by a throwaway test in `crates/cadre-daemon/tests/`:
a `session.input` carrying both `pluginOrigin` and a usable mention produced an event whose
`mentions` were present and whose origin was absent.

Reach: **not reachable from this build's client**, because every plugin send goes through
`hostInstall.ts`'s funnel and never fills `mentions` (`main.tsx` → `controller.sendInput(…, undefined, pluginOrigin)`),
and the only call site that fills mentions is the human composer. A third-party frame, a CLI, or an
older/newer client that sets both fields trips it. Latent, and one line.

**Fix brief.** Stamp `plugin_origin` on the held-mention event exactly as the ordinary path does,
and add the case to `tests/plugin_attribution.rs` beside the queue and image ones.

### P1-03 — the reference consumer cannot read anything

`cadre.git-panel`'s frame unwraps a `{ok, value}` envelope
(`[plugins] git-panel/view.ts:45-46`, the type declared at `git-panel/contract.ts:30-35`). The host
has no such envelope anywhere on the path: `pluginDataBridge.ts:217` returns the reader's value
directly, and `pluginBridge.ts:1085` returns `{...outcome, result}` where `outcome` is the
`PluginBridgeCallResult` at `:1053-1064` — which has no `ok` field. On the frame side the runtime
resolves `reply.result ?? reply` (`frame-runtime/index.ts:167`), i.e. the bare value.

The host's own test asserts the unwrapped value (`pluginDataBridge.test.ts:241`), and a scratch
harness against the plugin's real `view.ts` — read from the plugins repo's `origin/main` tip,
`b7209483`, which carries the same `read()` — fed with the host's documented result shapes produced
the panel's failure copy and nothing else. No result type in the protocol carries an `ok` member.
`git-panel`'s own tests pass because their fake bridge is fed the plugin's invented shape.

**One caveat on the evidence, stated because it is the difference between a defect and a
hypothesis.** The plugin is a submodule and the revision this build pins (`fa093dec`) is not
fetchable from here, so the frame was read from the plugins repo's tip rather than from the pinned
revision. If the pinned copy differs and drops the envelope, the panel would work and this finding
would be void — but that would leave the two repos describing the same API two ways, which is the
same defect one level up. Resolving the pin is the first step of the fix either way.

Consequence: the first real consumer of the panel and data APIs renders "Could not read this
session's git information" for a read that succeeded, and its `safeHttpUrl` guard is dead code
because the branch that would reach it is never taken. This is the pipeline the spec's P3 exists to
prove, and nothing in either repo's CI crosses the seam — there is no host test that drives a frame
through `plugin.data.*`, and no scenario or e2e for a data-reading section.

**Fix brief.** Decide the contract and make one side move: either the host wraps every
`plugin.data.*` result in the envelope (which the plugin's README already documents as the
contract), or the frame drops the envelope and `DataEnvelope` is deleted from the plugin. Prefer the
former while the API is young and has one consumer. Then close the seam: a vitest that drives
`PluginBridgeSession.handle` → post → the runtime's `call` for one `plugin.data.*` method, which is
the test that would have caught this and the shape #1103's "no screenshot or e2e harness exists for
a section that reads `plugin.data.*`" is asking for.

### P1-04 — a public schema advertises three fields the host does not implement

Not a hole — the opposite: a contract that promises a capability with no implementation, which is
the failure mode the second review round already fixed once for this same arm, and the one a plugin
author will build against.

- `PluginContributionPanelView`'s doc comment (`packages/protocol/src/plugins.ts:227-231`) states
  twice that a panel view "carries an opaque, plugin-defined input string the frame may change by
  asking the host to open another instance of it". Neither exists. There is no `input` on the arm
  (`:234-243`) nor on `PluginPaneRef` (`workbench/pluginPane.tsx:29-34`), and there is no
  `cadre-plugin-bridge.open` message: a probe sending one from a granted port got total silence, and
  the same payload as a `call` got `no handler registered`. It is absent from every ref in the repo.
- `panelSection` declares `frame: PluginFrameKind.optional()` (`:218-219`), which validates and is
  read nowhere — `PluginSectionFrame.tsx` never calls `frameKindOf`, whose only caller is the editor
  pane's `setInput`. A manifest declaring `{"kind":"panelSection","frame":"native"}` parses and then
  renders an iframe with no signal.

**Fix brief.** Either implement the `open` message and the `input` round-trip (the design's §3.1
argument for them is sound: the anchor chain comes from the calling identity, and `input` stays
beside it as opaque payload), or cut the claims from the doc comment and the field from the arm
until they exist. The second is a smaller change and the honest one for the alpha. Note that
`#1103` already carries the sibling case (`panelFrames.test.ts` counting only `editor`/`widget`),
so this is a known class rather than a new one.

### P2-05 — an unbounded `pluginId` is charged against the session's replay ring

A new attacker-reachable unbounded field on a message path. `PluginId` is a bare `String` in the
generated Rust (`crates/cadre-protocol/src/generated.rs:6200`) — no `maxLength`, though the TS side
pins 64/128 (`packages/protocol/src/plugins.ts:21`) — and the daemon's transcript buffer charges the
whole serialized event against a 4 MiB ring (`cadre-daemon/src/session.rs:723`, `:733`).

**The schema bound does not close this, and that is the part worth stating.** The client never
validates an outbound command against the schema — `sendInput` (`store/controller.ts:485`) passes its
`pluginOrigin` straight into the `session.input` command object, and no `ClientCommand.safeParse`
exists anywhere in `packages/client` or `packages/transport` — so a client that is not CADRE's own
(another implementation, a hand-written socket, a modified build) is bounded by nothing on the way
out. Confirmed by PoC through the actual wire decoder (serde_json): a multi-megabyte `pluginId` on
`session.input` round-tripped intact and was charged against the ring; with 200 prior turns on the
ring, one such turn left **one** event — the malicious one.

**Fix brief.** Bound the *daemon's* decoder for these fields — `bound_decoded`, the pattern the
existing `over_broad` guard already uses for an attacker-chosen allocation on this exact path — and
add the `maxLength` to the schema as well so CADRE's own client cannot produce one either.

### P2-06 — `unreadable[]` is a new uncapped wire array

`packages/protocol/src/plugins.ts:771` declares `unreadable` with no `.max()`, unlike `broken[]`'s
per-entry bounds beside it, and both readers grow it one row per entry
(`crates/cadre-transport/src/frame.rs:150-168`, `packages/protocol/src/envelope.ts:110-117`). A
roster whose `plugins` is a long array of `null` entries is cheap on the wire — about five bytes per
entry, separators included — and materializes one full `MachinePluginUnreadable` per entry.

Confirmed by PoC on both readers: 2.5 MB of input produced 500,000 rows in under a second on each
side, and the Store renders the array in full with no slice or window
(`PluginStorePage.tsx:1197`, `:1598`). Growth is linear, not super-linear. Reach needs a
hostile-or-broken peer roster, and the daemon sets `unreadable: None` today
(`crates/cadred/src/plugins/mod.rs:540`, verified — the daemon never produces it), so this is a
client-degradation path rather than a daemon one.

**Fix brief.** A `.max()` on the wire array plus a reader-side cap, and a render cap in the Store —
the same shape `broken`'s per-entry bounds already use. Note the wire bound alone is not sufficient
for the same reason P2-05's is not: the reader must bound what it materializes.

### P2-07 — a newer closed-enum member is reported as a malformed manifest

`crates/cadre-transport/src/frame.rs:288-290` (and `envelope.ts:190`) resolve an unreadable
contribution's reason as `contribution_kind_of(...) ?? MalformedManifest`, and the whole-entry
fallback at `:337-350` does the same. So a manifest whose *kind* is known but whose `permissions`,
`frame`, `icon.glyph`, `density` or `panel` carries a member from a newer build — `PluginPermission`
is built on `openEnum`, whose own doc says the set is designed to grow — is labelled
`malformed-manifest` and dropped whole, where `unknown-contribution` and its "update CADRE to read
this package" copy is the honest label. Confirmed by PoC on the Rust reader, five cases.

No loss of safety (dropping the package is correct; the label is wrong) and the code's own comment
at `:354-357` warns about exactly this inversion for `kind`.

**Fix brief.** Fall back to `unknown-contribution` **only where the newer-member reading is the
right one**: a field whose schema is an open enum (`PluginPermission`, `PluginFrameKind`,
`PluginIconGlyph`, `PluginThemeDensity`, `PluginPanelId`) carrying a value the build does not know.
A genuinely invalid value there is unlikely to be distinguishable, and the "update CADRE" label is
the harmless direction to be wrong in — but a required field that is *absent*, a wrong type, or a
value outside a closed enum must stay `malformed-manifest`. Keeping a document that does not parse
at all on `malformed-manifest` goes without saying.

### P2-08 — daemon-forwarded reads skip the redaction projection

`redactionFor` (`pluginDataBridge.ts:483-498`) declares `{paths: true}` for the session projections,
and its own comment states the rule: "paths are redacted by default … a path is the one field in a
projection that is about the *machine* rather than about the conversation". The daemon branch returns
before the projection runs (`:214`), and the daemon results carry absolute paths —
`VcsRepoSummary.root` is documented "absolute path of the checkout the session is actually in"
(`packages/protocol/src/vcs.ts:245`), and `WorktreeInfo`/`FileStatusEntry` carry `path`.

So three of the eleven family members hand an opaque-origin frame the machine's directory layout
where the family's stated default withholds it from the other eight. The plugin's own README asserts
the opposite ("the frame never sees a path"), and #1103 already notes the sibling case for
`vcs.remote.prs[].url`. **Fix brief.** Project the daemon-sourced members through the same
redaction, or state the exception in the family's comment and in the plugin README — the first is
the change the comment already argues for.

### P2-09 — a `native` panel view is hidden, not torn down

`frameKindOf` widened from `kind === "editor"` to `"frame" in contribution`
(`workbench/pluginPane.tsx:190-192`), so a `panelView` declaring `frame: "native"` takes the
retained-live path: on a tab switch every retained frame is `setVisible(false)` and its container
`display: none` (`:914-918`) — the iframe stays DOM-connected with its `MessagePort` and its
`PluginBridgeSession` alive, and `PluginFrameController` exposes no teardown hook the retention path
calls. That is the same fact that makes the section kind tear its frame down rather than hide it,
and this is the one place the "same object an editor tab uses" claim does not hold. Confirmed by
code trace; the retained-port observation was not exercised.

Reachable only by a manifest that declares `native`, which today means a bundled plugin — and a
third-party package can ship it. Not a sandbox widening; a lifetime widening.

**Fix brief.** Either restore the editor-only restriction on the `native` path, or give the retained
frame an explicit, documented reason to outlive a tab switch — and make `pluginFrames.ts:36-38`'s
comment true either way. The silent diagnosis-drop half of this area is filed separately as #1123;
it is the same "say what happened" discipline in the readers next door.

### P2-10 — diagnosis rows are dropped silently

`frame.rs:199-206` and `envelope.ts:142` `continue` past a `broken[]` element that is not an object,
lacks `directory`/`reason`, or has either empty; the carried `unreadable[]` element that fails its
schema is skipped in the same way (`frame.rs:155-161`, `envelope.ts:104-108`). The store's own test
asserts this is intended (`roster_tolerance.rs:330-336`), and a row too malformed to render is a
defensible drop — but it is the one class in this change that leaves no row at all, so a person sees
a shorter "Not loaded" list with nothing to tell them something was dropped. Suspected only in the
sense that the user-visible consequence was not exercised.

**Fix brief.** Count the dropped rows and report the count, or synthesize a minimal row with a
"could not be described" reason — the change's own principle ("Reported, never silently dropped")
already decides which.

### P2-11 — the compatibility gap #1067 named as its P1 item is unmitigated

#1067 §3.2 requires that a newer daemon's roster not be a hard parse failure for an older client,
and offers two options: a daemon-side "present-but-unloadable" report, or a stated release-order
constraint. What shipped (#1101) is a third thing — client-side tolerance — which fixes the
*newer-client* direction only. The daemon never filters a roster by what the client can read
(`crates/cadred/src/plugins/mod.rs:540`), `PROTOCOL_VERSION` is `"0.1.0"` and has never been bumped
(`packages/protocol/src/version.ts:1`), and the client's `client.hello` carries no protocol version
(`packages/client/src/daemon/loopbackToken.ts:49-56`), so the gate that would catch a skew is inert.

The local pair converges — both commits land after `v0.2.19` — so this is one release window wide
for local installs, and permanent only for the remote/relay-daemon case the spec itself named.
**Fix brief.** Land #1067's option 1, or record option 2 as the release rule; the spec's own text
says P1's PR must state which.

## Checked and found sound

The largest result of this pass is how much held. Listed because a review that only reports defects
is not honest about what it looked at.

- **The bridge's identity guard** (`pluginBridge.ts:1169-1208`): exact match of every envelope
  anchor against `this.identity` — the controller's registered identity, never the envelope's — plus
  finite-`ts`, two-sided clock skew, a 30 s TTL and a fail-closed nonce map. A frame cannot claim
  another plugin, contribution, instance, machine or scope. Verified by PoC.
- **The data family's routing rule** (`pluginDataBridge.ts:31-52`): identity never the payload —
  `checkPluginDataParams` refuses a recognised anchor key in `params` that merely *disagrees*, and
  inspects an array's named properties too; `pluginDataScope` refuses a second context; a forwarded
  member re-resolves the session out of the caller's own scope and the machine from the session's
  store row (`controller.ts:3032-3055`), which is `#1007`'s fix direction rather than a patch. The
  `undefined`-means-refusal convention is kept distinct from "empty answer".
- **The gate itself** (`pluginBridge.ts:984-1031`): an unclassified `plugin.data.*` method is
  refused rather than defaulted; a registration can only ever make a method *more* gated; the
  authorization is re-read after the confirm wait; and the answer-to-handler teardown window is
  closed by re-reading `disposed`/`reloading`. Standing consent is keyed `(plugin, chat)`, capped,
  memory-only, and a refusal never grants. The confirmation is host-drawn from a closed label set
  with the payload rendered as text.
- **Attribution** (#1090): the daemon does not infer it (correctly — a plugin acts over the
  person's socket); the stamp is a verbatim copy of the command's field; the queue carries it and the
  drain re-reads it per message; ordering consumes it exactly once; the class is set independently of
  the identity, so a malformed identity degrades to "automatically composed" rather than to "a
  person"; it survives a second viewer and a re-attach, and the id renders as text, not markup. A
  client *can* forge an origin onto a human turn — and that is the right posture, stated in the
  docs, the code and the UI ("reported by", not "verified"): a check where a claim belongs would be
  worse, and nothing downstream keys on the field.
- **The roster repair** (#1101): the load-bearing property holds — a degraded entry can never be
  loaded or executed, because the repair only *removes* contributions and re-parses through the
  strict schema before returning, and the frame path consumes only fully-validated data. No
  downgrade or type confusion across four widening probes; no super-linear parse or stack overflow on
  either reader; the daemon remains the authority on what it serves (`readable_paths`, built from a
  manifest that passed `check_package`); `is_plugin_id` is enforced on any id scraped out of a failed
  document; `unknown-contribution` is genuinely open on both sides.
- **The frame host** (#1080, #1095): exactly one `document.createElement("iframe")` in non-test
  client source, one `pluginFrameSandbox` call site, and two possible outputs — `allow-same-origin`
  is unreachable and `allow-downloads` follows the manifest's `downloads` alone; `srcdoc` is a
  build-time asset and the manifest cannot influence the URL, the origin or what is fetchable; the
  whole `PluginPermission` enum collapses to two sandbox strings.
- **The collapse teardown** (the deliberate choice): verified by PoC that a torn-down section's port
  is closed, the iframe removed, the load listener removed, the close registration withdrawn and the
  bridge session's nonces, blobs, confirm aborts and cleanups all dropped — a call on the captured
  port afterwards reaches no handler and gets no reply.
- **The token/locale contract**: host → frame only, in both directions named; closed token names;
  values read from the host's own `getComputedStyle`; the only sink is the `MessagePort` — no
  `innerHTML`, no attribute name, no URL, no host-origin custom-property write. Nothing a plugin
  supplies reaches it.
- **The plugins repo's frame runtime**: the handshake requires `event.source === window.parent`,
  exactly one transferred port, the expected message type, non-empty identity fields and a
  recognised scope level; replies are matched by nonce against a per-call map; no wildcard target
  origin, no CSP relaxation, no unexpected transferable, no eval, no `srcdoc` write. `service-ipc.mjs`
  bounds match the Rust IPC constants byte-for-byte.
- **`cadre.git-panel` itself**: no network, no telemetry, no off-machine write, no `service`
  contribution; no `innerHTML`/`eval`/`srcdoc` sink — every write is `textContent` or
  `createElement`; `safeHttpUrl` is a real scheme check (probed with `https:javascript:`,
  `data:`, protocol-relative and mixed-case inputs); its PR de-duplication pins the host into the
  identity and refuses a path it does not recognise.
- **The install path** (`crates/cadred/src/plugins/install.rs`): the plugin id grammar is closed
  against `..`, `/` and separators before it becomes a path segment; the registry's sha256 is
  verified before anything is staged; unpacked paths are held inside the package; and a registry
  refusal cannot name a path the daemon chose.
- **The documentation, after #1107.** `docs/known-limitations.md` now states, in prose a person
  reads: that permissions are declared and not enforced and that a plugin declaring nothing can
  still read session and git data; that the permission list is shown *after* the add, not before;
  that what *is* enforced is a contribution's scope; that a plugin runs as the signed-in user; that
  the gesture rule does not bind a `node` service; that a frame's network reach is unresolved; that
  the registry verifies integrity and not identity; and that a plugin's turn is attributed on a
  best-effort basis with the two cases that lose it. That is an unusually complete disclosure and it
  is what makes P1-01 a scoping question rather than a concealment one.

## Not verified

- **Whether an opaque-origin frame can reach Tauri IPC in a packaged WKWebView.** The 2026-09-25
  review left this open and it is still open. The only artifact is `e2e/packaged.spec.ts`, which is
  WebView2-only by construction and `workflow_dispatch`-gated, and whose own comment says its verdict
  has never been observed. **There is no macOS/WKWebView equivalent, which is the platform the alpha
  runs on.** This is pre-existing rather than introduced by this surface, and it remains the single
  highest-value thing to close before third-party frames are a public capability.
- **The `.mjs`/Python scripting surface**: out of scope and untouched.
- **The relay hop for an attributed turn** (P1-02's end-to-end and #1090's cross-machine case): read
  from the sealed-payload path rather than driven through a live relay, per the no-hosted-services
  rule.
- **A real daemon restart** with an attributed turn, and the paged-history case: read rather than
  exercised. The practical conclusion (a restart re-reads the vendor's transcript, which cannot carry
  a CADRE-only field) follows from the absence of any event-persistence table, but it was not
  observed.
- **Whether a hostile `unreadable[]` reaches the amplification sizes in practice** through the relay
  or WebRTC (which chunk and cap), as opposed to over the loopback socket where the PoC ran.
- **Whether `git ls-tree` in the review worktree actually pins `cadre.git-panel`**: the submodule
  could not be resolved without a fetch, so "the plugin ships in this build" rests on #1095's
  message and the plugin repo's `origin/main` tip, not on the pin itself.
- **No full suite was run.** Each reviewer ran the narrow suites for its area; the coordinating
  session ran none. Nothing here rests on a green run, and nothing was fixed to make one green.

## Decisions this review is not taking

Three questions are the owner's, and this review states its recommendation without acting:

1. **Enforcement or disclosure for the declared permissions** (P1-01). The recommendation is to read
   the list at the data dispatch — it is one check and it makes the enum true — but the deferral is
   the owner's and the disclosure is honest either way.
2. **Whether a plugin may input into a session at all.** #1067 open question 3 offered refusing
   plugin input entirely as the cheapest honest option. The attribution now makes it safe to leave
   enabled (with P1-02 fixed), and the gesture rule means a person sees the first send; the review
   does not second-guess the choice, only notes that P1-02 is its precondition.
3. **Whether reads should be recorded.** There is no ledger for `plugin.data.*` — no "which plugin
   read which session" — while the *input* path is attributed carefully. A read-only API with no
   read record is a defensible alpha posture; it is worth saying so somewhere a reader will find it,
   because `docs/known-limitations.md` currently describes the input attribution and is silent on the
   absence of a read one.

## Verdict on leaving third-party install enabled

**Leave it enabled for the alpha, with the four P1 findings treated as the gate for shipping
third-party plugins — not just the two.**

The reasoning, stated plainly because the recommendation is the deliverable:

- Nothing in this surface is a *new* escalation. The data API's substitute rules hold — scope,
  per-machine routing, the daemon's role gate, and the frame sandbox — and every reviewer tried to
  break them and could not. A plugin still reads what the signed-in person can read and no more, and
  it can reach nothing the local daemon socket did not already expose (2026-09-25, S12).
- **All four P1s are shipping blockers under this review's own definition**, and the list is
  therefore the gate rather than a subset. P1-01 makes the install screen mean less than it appears
  to (though #1107 states the deferral in prose, so it is a scoping question rather than a
  concealment one). P1-02 is latent here but must be fixed before a third-party frame can reach the
  mention path. P1-03 means the path a third-party author will copy has never been exercised end to
  end. P1-04 leaves a public contract advertising two capabilities that do not exist. Each is small.
- The unresolved WKWebView question is the reason to keep the *posture* conservative — plugins ship
  off by default, install stays a deliberate act, and the docs say so — rather than a reason to
  disable install.

**Where the evidence is weaker than the recommendation, said once so nobody has to infer it.** The
verdict rests on the *substitute* controls, which were verified hard, and on the four P1s being
fixable inside the alpha window rather than on any one of them being minor. It does **not** rest on
the frame-isolation question, which is open on this platform and is the reason the posture stays
conservative. And the packaged-frame question is not one this review closed: a follow-up should.
