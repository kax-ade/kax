# Plugin panel contributions and data access

**Date:** 2026-09-30 — **updated 2026-10-01** with the owner's answers and what shipped.
**Components:** `protocol`, `cadred`, `desktop`, `plugins`
**Status:** **approved and implemented.** The owner answered the four open questions on
2026-10-01 (§11) and directed that the plan be implemented as part of the goal; P1, P2, D5 and D6
have landed (§"What shipped"). The two items in §10 that have not are named there.
**Status note, 2026-10-16:** §3.1's `cadre-plugin-bridge.open` for a `panelView` and the
external-URL open that "Deferred" left undecided are **now built** (#1103). Both landed as bridge
*methods* rather than the message §3.1 sketched (#1125 explains why). The panel-view open follows
§3.1's confinement as written — the plugin and anchors come from the calling identity, `input` rides
beside them — and takes no confirmation, as "Deferred" reasons. The URL open is
`cadre-plugin-bridge.openExternal`: http(s) only, confirmed in the host's dialog showing the exact
address **every time**, with no standing grant and no Settings bypass. That last part is the
conservative answer to an owner question this document leaves open. The current contract is
[`docs/plugin-panel-api.md`](../../plugin-panel-api.md#opening-things-from-a-frame); the text
below is unchanged history.
**Extends:** [plugin packages](./2026-09-08-plugin-packages-design.md) (`#651`/`#667`, merged
2026-09-27) and the [plugin scope model](./2026-09-07-plugin-scope-model-design.md).
**Governs:** the owner's two asks — *"Is it possible to put all these git related displays into a
plugin?"* and *"I want to build plugin API to modify the panel and access the data. can you plan
it?"* — under the owner's decision of 2026-09-30: *"now we can defer the permission question and
give it the permission the current client (user) have."*
**Tracking:** #120 (the extensibility epic) and #1103 (the gaps the first real consumer found).

Every claim below carries a `file:line` anchor against `main` = `135b393a` unless it is marked
otherwise. A few anchors are labelled **in flight**: those were read from the working tree of the
`summary-git-width` worktree (`#1063`), which is uncommitted and therefore not on `main`.
**Those have since merged**, as `#1068` (see §7.2), and the anchors that name them are kept rather
than silently re-pointed: this document is the record of what was designed, and §"What shipped"
is the record of what landed.

The 2026-10-01 update is an **amendment, not a rewrite**. The reasoning in §3-§10 is the reasoning
that was reviewed and approved; where reality diverged, the divergence is recorded beside it and
the decision is marked resolved in §11, in the spec's own style (numbered decisions, an explicit
"Rejected and deferred" section). Nothing below was re-argued after the fact.

---

## What shipped

Every PR named here is merged on `main` as of 2026-10-01; the phases are §9's.

| phase | what it is | PRs |
|---|---|---|
| **P1** | The two contribution kinds and the frame theme/locale contract (§3, §4) | **#1080** |
| **P2** | `plugin.data.*`, the selector layer, the new permissions, the delegation rule (§5, §6) | **#1069** (permissions + selector layer), **#1082** (the data bridge and the gesture rule), **#1090** (the `AutomationOrigin`/`SessionInput` attribution change, owner answer 4), **#1091** (fix-forward: #1088 moved a signature while #1090 was in flight) |
| **D5 / D6** | `pr-link` un-dropped; the `vcs.diff` byte budget; the git panel as a plugin (§7, §8) | **#1071** (the `pr` event), **#1083** (a `vcs.diff` caller declares its byte budget), **#1089** (the client passes it through), **#1095** (the host registers the frame and pins the submodule), and `AlayaGear/gear-cadre-plugins` **#5** (the plugin itself) |
| **roster tolerance** | The roster degrades **per entry** rather than voiding the whole list (§3.2) | **#1101** |
| **attribution** | `host.sendImage` loses the `pluginOrigin` the text path sends — the gap §11.3 recorded as defect 3. Both senders now share one funnel | **#1112** |
| **attribution, the remaining paths** | The four message paths §11.3's audit left open — a queued message, the three ways a plugin's turn fails to land, a send racing a rebind to `pty` (refused, not attributed), and `spawnTo`'s first message — plus the held `@`-mention turn the independent security review found (P1-02) | the PR closing **#1110** and **#1114** |

The second outstanding item below — the independent security review — **has now been performed**;
see `docs/reviews/2026-10-01-plugin-api-security-review.md`. Its P1-02 is the row above.

Two things are **outstanding**, and both are named rather than implied:

1. **The frame-runtime half of the theme/locale contract (§4).** The host sends the tokens and
   pushes both messages; a frame ignores them until `AlayaGear/gear-cadre-plugins` **#4** lands,
   which reads `init.tokens`, accepts `cadre-plugin-bridge.tokens` and
   `cadre-plugin-bridge.locale.changed`, and drops the stale *"Reopen the pane after changing the
   host language"* comment. The host half is deliberately additive: a runtime that has not been
   updated behaves exactly as it does today. **The update is therefore landed but not yet doing
   anything for the bundled frames.**
2. **The independent security review §10.1 requires**, which must be done before third-party
   plugins ship. **It has now been performed** — `docs/reviews/2026-10-01-plugin-api-security-review.md`
   — and it found the held-mention attribution loss (P1-02, fixed in the row above) among ten filed
   findings and a longer list of suspected ones. The findings it filed are tracked on their own
   issues rather than here; what matters for this section is that **the review §10.1 asked for
   exists**, and that every review cited by the PRs above remains a Codex pass over a diff, which
   this repo counts as the implementer's own loop rather than as the review §10.1 asks for — the
   difference §10.1 itself draws when it points at
   `docs/reviews/2026-09-25-independent-security-review.md` as the pattern.

**And four things that are not "a shipped phase" but are also not done**, listed here rather than
left inside §10 where a reader skimming this table would miss them. Each is stated in full where it
belongs; this is the index:

- **§10.2's attribution disclosure** — the consent sentence was rewritten and names the permissions,
  the gesture rule, its limit and the bypass, but it says **nothing about attribution or its
  limits**, which §10.2 required. That item is *partly* done, not done.
- **§10.3, the registry's integrity-only verification** — `SECURITY.md` still does not mention the
  registry or plugins.
- **§10.4, an SDK or a documented external build path** — still absent, and still a shipping
  requirement for "an extension API" rather than a nicety.
- **§5.3's permission *widening* rule** — the install screen re-raising when an incoming version's
  declared permissions are not a subset of the installed one's. The design says this "cannot wait";
  **it was not implemented.** See the note under "Deferred" for why it is required-not-done rather
  than a deferral.

### The decisions, as landed

The design below is what was approved; this is what a reader should expect to find in the tree.
Where the two differ, the implementers reported the difference and it is recorded here rather than
left to be discovered in the code.

| decision | as designed | as landed |
|---|---|---|
| **D1** (§3) | `panelSection` and `panelView`, `panel` a closed enum with `summary` today, `sizeHint` `compact\|full` | **as designed.** `PluginContribution` is a six-arm union; `PluginPanelId = z.enum(["summary"])`; `PluginSectionSizeHint = z.enum(["compact", "full"])`. One addition the design did not anticipate: `sizeHint` has no `default` **member** — absence is the third state, and it means default room. |
| **D2** (§4) | Tokens as data on `init`, `locale.changed`, CSP and same-origin untouched | **as designed on the host side.** Both messages ship (`cadre-plugin-bridge.tokens`, `cadre-plugin-bridge.locale.changed`). The frame half is `plugins#4`, still open — see the outstanding list above. |
| **D3** (§5) | `plugin.data.*` over the bridge, **not** in the closed protocol unions | **as designed**, with one member list to correct: **eleven** methods, not the eight the table in §5.1 names. `sessions.rounds` was added (a round list, whose redaction default is inverted because its whole point is its prompt) and **`data:files` and `task_output` were cut** — see the next two rows. |
| **D3** — `data:files` (§5.1 item 3) | deferred out of P2 unless the daemon grows a root-bound read | **as designed — cut.** The permission value exists and is *reserved*: it is declared and shown at install, and **no method consumes it**. `plugin.data.files.read` is refused by name, so it is absent from `PLUGIN_DATA_METHODS` rather than present-and-failing. |
| **D3** — `task_output` (§5.1) | listed in the forward table as `session.taskOutput` | **not shipped.** The forward table in the tree maps four members (`session.history`, `vcs.summary`, `vcs.diff`, `vcs.remote`); nothing consumes `session.taskOutput`. The design listed it as available, not as required by the consumer, and the consumer did not call it. |
| **D4** (§6) | the gesture gate on plugin actions that type, write or send off the machine | **as designed, and note *where* it lives: once, at the `PluginHostRuntime` seam** — in `confirmSend`/`confirmWrite` in `plugins/hostInstall.ts`, not at each registration. The design said the rule binds *host-registered methods*; the implementation put the gate where the host **performs** the action, which is what makes it cover every caller instead of the callers someone remembered. |
| **D4** (§6.1) | the rule binds the bridge and **not** a `node` service | **as designed, and now stated to the user.** The three-row table stands; the limit is disclosed in the install sentence (§10.2), not only in this document. |
| **D4** (§6.2) — the bypass | open question 2, answered 2026-10-01 | **as answered.** `pluginConfirmationsOff`, per user, off by default, on **Settings › Experiments**, labelled *"Let plugins act without asking"*, read live on each gated action. **Attribution is still recorded when the confirm is bypassed**: the bypass skips the question, not the record. |
| **D4** (§6.3) | a new `AutomationOrigin` member **and** a new `SessionInput` field; archives unreachable | **as answered** (answer 4): both landed. `AutomationOrigin` gained `"plugin"`, and the *who* rides its own field (`pluginOrigin`) rather than the open enum — which is what an open enum cannot carry, and the design says why. A plugin-injected turn is attributed **everywhere except an archive**. |
| **D5** (§7.2) | `vcs.summary`/`vcs.diff`/`vcs.remote`; `vcs.log` and `vcs.show` not needed | **as designed — and the provenance is worth naming.** All three came from the **session-panel work (#1068)**, which merged the `summary-git-width` branch the design had read *in flight*; **no `VcsProvider` method was added** and `vcs.log`/`vcs.show` were never built. The reading lives in `crates/cadred/src/git_view.rs`. |
| **D6** (§8) | the git panel as a plugin, the first consumer | **partly — the plugin landed, the migration did not.** It is **`cadre.git-panel`**, a `panelSection` on `panel: "summary"`, `sizeHint: "full"`, declaring `panel`, `data:git` and `data:sessions`. Its **two PR sources are labelled by origin**: a row from `gh` and a row from the session's own `pr` events are different facts, and the panel says which it is ("Opened by this session", "Open on this branch", or both). But §9's P3 also required the built-in `GitSections` to be **deleted** and the card's `git` slot to be filled by the plugin; that has not happened, and both draw today. |
| **§3.2** — roster tolerance | the daemon refuses at the roster boundary, or P1 gates release order | **neither, and better: #1101 degrades per entry.** The strict parse still refuses an unknown arm — the union stays closed — but the *reader* of a roster no longer voids the whole list. An unreadable contribution is dropped and its package kept; an unreadable entry is dropped and **named** under *Not loaded* in the Store. The "silently empty Store" failure this section set out to prevent is the one that was fixed. |

---

## 1. Purpose and scope

**The plan.** Extend the plugin system so a package can (a) put a section inside an existing host
panel and open a full-size tab in the right panel, and (b) read the data those surfaces need —
sessions, subagents, machines, and a session's git state — without the plugin re-implementing any
of it. Then build the git panel the owner asked for *as the first consumer of that API*, so the API
is proven by the use case that motivated it rather than by a design review.

Concretely, three phases:

| phase | what it adds |
|---|---|
| **P1** | Two contribution kinds (`panelSection`, `panelView`) and a frame theme/locale contract. |
| **P2** | `plugin.data.*` — a namespaced data family over the existing bridge, a curated client selector layer, new declared permissions, and the delegation rule. |
| **P3** | The git reading the panel needs that does not exist yet, and the git/session panel built as a plugin. |

**Not in this design.** Each of these is a decision, not an omission, and §7.3, §10 and "Rejected
and deferred, on purpose" give the reasons:

- **Permission *enforcement*.** The owner deferred it. Permissions are declared and shown; §5 and
  §6 say what is enforced *instead* — the scope chain, per-machine routing, the daemon's role gate,
  and a gesture rule for effects the user would not otherwise see.
- **Host-webview plugin code.** No React component, no DOM access to a host panel, no
  `allow-same-origin`. Unchanged from the sandbox posture that already exists.
- **New members of the closed protocol unions.** Data traffic rides the existing bridge, not the
  wire schema. Adding a variant means a `PROTOCOL_VERSION` bump, and a differing minor version
  refuses every older peer (`protocolCompatibility`, `packages/protocol/src/version.ts`; close code
  4426).
- **Staging, committing and pushing.** The panel reads.
- **Full GitHub integration** — issues, PR bodies, comments, reviews. Only a best-effort "is there
  an open PR for this branch" (§7), and only when `gh` is installed and authenticated.
- **A public SDK.** Still needed (§8), still not in this plan.
- **More panels than the Summary card**, in P1. The `panel` field is a closed enum with one member,
  so a second panel is an additive change rather than a new kind.

---

## 2. The problem, from the owner's case

The owner wants a session's git state visible where the session is. Issue `#1063` names the
content — *"Branch / worktree — the current ref, whether it is a linked worktree…, ahead/behind…,
the repo name. Commits — … a click opens a commit view in the right panel. Uncommitted changes —
changed files with +/- counts… Issues and PRs — best-effort. Only when the remote is GitHub, `gh` is
on the machine, and it is authenticated."*

Two gaps stand between that and a plugin.

**Gap 1 — a plugin cannot add anything to a panel it did not create.** `PluginContribution` is a
closed four-arm discriminated union (`packages/protocol/src/plugins.ts:233-239`): `editor`,
`widget`, `theme`, `service`. What they render is enumerated in the research map — an `editor` is a
sandboxed frame in a workbench tab, a `widget` a floating box, a `theme` declarative data, a
`service` nothing in the UI. **"There is no contribution point that modifies an existing host
panel"** (`/tmp/alpha/plugin-api-ui.md` §1.4, quoting the tree). The Summary card's sections are
hand-written JSX conditionals, not a registry:

```ts
// packages/client/src/components/summary/SummaryCard.tsx:310-321
const sections: ReactNode[] = [];
if (hasPlan(board)) sections.push(<PlanSection key="plan" plan={board.plan!} />);
if (subagents.length > 0) { sections.push(<SubagentsSection ... />); }
if (board.shells.length > 0) { sections.push(<ShellsSection ... />); }
…
```

The one array registry in this area is `TURN_SUMMARY_SECTIONS`
(`components/transcript/TurnSummary.tsx:100`), and its elements are React components running in the
host tree with hooks — which is the thing the sandbox exists to prevent. So the two shapes actually
available are *declarative data the host renders* or *a frame of its own*.

**Gap 2 — a plugin cannot read anything.** The plugin-facing seam is `PluginHostRuntime`
(`packages/client/src/plugins/hostRuntime.ts:54`), a fixed list of functions that deliberately
excludes "no credentials, no filesystem, no paths, no transport handle" (`:24`). There is **no
curated selector layer**: a component reads `SessionState` directly through `useSessionState`
(`react/context.tsx:31`), and a plugin has no equivalent. What a plugin can reach today is: call a
method the client registered for it by hand, stage bytes, and hand a file to the browser's
downloads. Everything an official plugin with host integration does needs a **bespoke bridge
compiled into the client** — eight of them, registered at boot by `plugins/hostInstall.ts:14-19` —
and that per-plugin bridge pattern is the weight this design lifts.

Meanwhile `#1063` is building the panel **into the host** — `components/git/GitSections.tsx`,
`useGitView.ts`, `crates/cadred/src/git_view.rs`, all in flight in the `summary-git-width` worktree.
That is the right call for now (§9, P3): the API does not exist yet, and a plugin cannot be
written against an API that is not there. `#1063` anticipates the move and says so: its component
takes *"a **session id** and reading the daemon through `useGitView.ts`… That is deliberate, so
that moving the whole feature into a plugin later … is a **move** rather than a rewrite"* (new
`docs/design-system.md` section "The git sections are a plugin boundary", in flight).

---

## 3. D1 — two new contribution kinds

Two arms are added to the union at `packages/protocol/src/plugins.ts:233`. Both are exported consts
in their own right, not inline literals, because an anonymous object literal emits as an inline
JSON Schema object and the struct generators have no name to give it (`:230-232`, enforced by
`schema/unions.test.ts`). Both need `crates/cadre-protocol/src/generated.rs` and the Go artifacts
regenerated.

### 3.1 `panelSection` — a section inside a named host panel

```ts
/** The host panels a section may be placed in. Closed, one member today. */
export const PluginPanelId = z.enum(["summary"]);
export type PluginPanelId = z.infer<typeof PluginPanelId>;

/** How much room a section may take. Closed, like every other length in a manifest (:158). */
export const PluginSectionSizeHint = z.enum(["compact", "full"]);
export type PluginSectionSizeHint = z.infer<typeof PluginSectionSizeHint>;

export const PluginContributionPanelSection = z.object({
  kind: z.literal("panelSection"),
  /** Which host panel. Closed on purpose: a section names a panel the host already draws. */
  panel: PluginPanelId,
  id: PluginContributionId,          // :83
  title: PluginContributionTitle,    // :84
  /** Same named-glyph set as every other contribution: `{ glyph, tone }`, never a URL (:283). */
  icon: PluginIcon.optional(),
  /** How much room the section may take when the panel is short. */
  sizeHint: PluginSectionSizeHint.optional(),   // "compact" | "full"
  scope: PluginScope,                // { min, max } (:66)
  /** A `frame/<id>.html` document, exactly as an editor's (:89). */
  entry: PluginEntry,
  /** Absent means `iframe` (:108). */
  frame: PluginFrameKind.optional(),
});
```

**Rendered as a sandboxed frame, in host-provided section chrome.** The frame is mounted into the
same element an editor tab is (`PluginFrameController.createFrame`, `workbench/pluginPane.tsx:559`)
and gets the same sandbox: `pluginFrameSandbox` returns `"allow-scripts"` always and adds
`"allow-downloads"` only for a manifest declaring `downloads`, never `allow-same-origin`
(`workbench/pluginFrames.ts:69-79`). The frame fills its host element (`width:100%; height:100%;
border:0`, `pluginPane.tsx:571-573`); the section chrome sizes it.

**What the host contributes** (all host React, all tokens, none of it reachable from the frame):

- the **section chrome** — the hairline seam and the accessible name that every built-in section
  already shares: `<section data-summary-section={id} aria-label={title} className="mx-3
  border-border/60 py-1.5 [&:not(:first-of-type)]:border-t">` (`SummaryCard.tsx:354-372`);
- the **title row** — the `h3` in `text-xs font-medium text-muted-foreground`, and the `aside` slot
  the built-in sections use for counts (`:365-371`);
- the **collapse** state, which is the panel's, not the section's: a collapsed section keeps its
  title row and tears the frame down;
- the **header buttons** — a refresh, and a *name-the-section* action ("open the git panel"), both
  host-rendered so a plugin cannot draw its own approval UI (see §6). A header button is all the
  host can draw on the plugin's behalf here, and that is the limit: it knows which section it drew,
  not what is inside the frame;
- the **placeholder** for any state but `{kind:"live"}` — the `PluginTabState` machine already
  answers "why is this not showing" with a closed vocabulary (`workbench/pluginRestore.ts:29-71`)
  and the section uses the same strings, so "why is this section empty" is not a second
  vocabulary;
- the **frame lifecycle** — instance id, rebuild budget, revoked-channel handling, unchanged.

**A frame needs a way to ask the host to open a view, and there is none today.** The git panel's
own shape makes this unavoidable: *"Commits — … **a click opens a commit view in the right panel**"*
(`#1063`), and the click happens *inside* the frame, on a row the host cannot see. `openPlugin`
(`components/openPlugin.ts:126`) and `PluginEditorApi.open` (`workbench/pluginPane.tsx:675`) are
host-side functions; `PluginHostRuntime` (`plugins/hostRuntime.ts:54-87`) exposes no generic
panel-opening operation — its `openHelpProject`/`openHelpLobby` are per-plugin (`:58-59`). So P1
adds one bridge→host message, a sibling of the existing `cadre-plugin-bridge.end`:

```ts
export interface PluginBridgeOpenRequest {
  type: "cadre-plugin-bridge.open";
  nonce: string; ts: number;
  /** The contribution to open. Must be a `panelView` **of this same plugin**. */
  contributionId: string;
  /** The plugin's own opaque view input; the host round-trips it and never parses it. */
  input: string;
  /** A title for the tab. The host may ignore it in favour of the contribution's own. */
  title?: string;
}
```

It is **not** a general "open anything" primitive, and the anchors come from **one** source: the
calling identity. The host refuses a `contributionId` that is not a `panelView` in the calling
plugin's own manifest; refuses one whose scope the identity's anchors cannot satisfy
(`workbench/pluginScope.ts:53-64`, the same rule as every other open); derives the new tab's anchors
by `truncatePluginAnchors` on the identity alone; and carries `input` **beside** those anchors as
opaque payload, never as part of them. That is the same argument `PluginEditorApi.open`'s doc
comment makes against the other direction — *"Takes no permission argument. … a permission handed
over at open time is a permission read once, and this tab outlives that reading"*
(`workbench/pluginPane.tsx:665-675`) — and `input` is exactly such a handed-over value, so it may
select content and may not widen reach. This is what makes the "click a commit" case work without
ever letting a plugin open somebody else's surface.

**Why a frame first, and the alternative on the record.** The alternative is a *declarative*
section — closed data the host renders with host components, the `theme` precedent
(`plugins.ts:134-142`: "A manifest is data, not a stylesheet: keeping every field closed prevents a
theme from smuggling `url(...)`, layout rules or new selectors into the host"). It needs no new
sandbox primitive and no data API at all, and it is the better fit for a simple list: a row of
`{ label, value, tone }` triples renders as a real host row with the real tokens and the real
locale, and it cannot look foreign.

A frame is chosen **first** anyway, for one reason: **it needs no new trust.** Every primitive it
uses — the loader frame, the sandbox attribute, the bridge, the placeholder, the rebuild budget —
is shipped and reviewed. A declarative renderer would be a new surface with a new grammar to
validate, and it would need its own answer to "how does a row's click reach the plugin" (a
declarative section has no way to call back except through the bridge, at which point it has the
frame's costs without its reach). The git panel the owner wants is not a simple list: commits with
a click target, a dirty file with a `+/-` bar, a PR badge. The frame is the form that can draw it
today.

Declarative sections stay on the road map (see "Deferred, on purpose") — after the frame form has
proven the seam, a `kind: "panelSection"` with a closed `rows: [...]` payload instead of an `entry`
is an additive change to the same arm.

### 3.2 `panelView` — a full-size contribution in the right panel

```ts
export const PluginContributionPanelView = z.object({
  kind: z.literal("panelView"),
  id: PluginContributionId,
  title: PluginContributionTitle,
  icon: PluginIcon.optional(),
  /** How the host labels the tab when the title is not enough on its own. */
  scopeLabel: z.boolean().optional(),
  scope: PluginScope,
  entry: PluginEntry,
  frame: PluginFrameKind.optional(),
});
```

The task says a panel view "generalises what `editor` does today through the monaco
`cadre.pluginEditor` pane into a real workbench tab type". That is exactly what exists:
`PLUGIN_EDITOR_TYPE_ID = "cadre.pluginEditor"` is registered into the workbench's editor resolver
(`workbench/pluginPane.tsx:25`, `registerPluginEditor()` at `:690`), the tab's identity is a URI in
its own scheme — `cadre-plugin:/<plugin-id>/<contribution-id>/<encoded-session-id>`
(`pluginPane.tsx:45-60`) — and the one open entry point is `PluginEditorApi.open(ref, machineId,
title)` (the interface at `:665-676`, the implementation at `:1008`) behind `openPlugin`
(`components/openPlugin.ts:126`) with its closed refusal vocabulary (`:27-35`).

So a `panelView` **is** a `cadre.pluginEditor` tab. What "real workbench tab type" adds is that the
tab is a *first-class kind* rather than a side effect of the editor registration:

- **`editor` keeps working, and becomes the case of `panelView` with no plugin-supplied input.**
  An `editor` today is already *contextually* bound — `PluginPaneRef extends PluginScope` carries
  `machineId` and the scope fields (`workbench/pluginPane.tsx:28-33`) and the resource URI encodes
  session, machine, workspace and context (`:45-50`), a binding the scope model established
  deliberately (`2026-09-07-plugin-scope-model-design.md` §1). So the honest difference is **not**
  "file vs context". It is **default input versus plugin-supplied input**. An `editor` is opened
  by the host, at whatever scope the entry point stands on — `app` through `session`, all four
  legal — and there is nothing a frame can say about *which* thing inside it is open; a
  `panelView` additionally carries an opaque plugin-defined `input` string the plugin can change
  with `cadre-plugin-bridge.open` (§3.1), which is exactly what "click a commit, open that
  commit" needs. Everything else is the
  same resolver, the same `cadre.pluginEditor` pane and the same persistence.

  The plan: keep the `editor` arm in the union, implement `panelView` on the same resolver, and
  document `editor` as the arm that only ever gets the default input.

  **Version skew, stated precisely, because it is easy to get backwards.** `PluginContribution` is
  a `z.discriminatedUnion` on `kind` (`packages/protocol/src/plugins.ts:233-238`), and an arm it
  does not have is a **hard parse failure**, not an inert object — probed rather than assumed:
  `PluginContribution.safeParse({kind: "panelView", …})` returns `invalid_union_discriminator` with
  `options: ["editor","widget","theme","service"]`, and so does an array containing one, so the
  whole array containing one fails with it. So adding an arm is compatible in **one** direction
  and not the other:

  - Safe: an **older daemon** has no `panelView` contribution to send, so its roster parses on a
    newer client exactly as it always did.
  - **Not safe, and the reason this is a P1 item rather than a footnote**: a newer daemon's
    manifest reaching an **older client** is a roster that client cannot parse. The "daemon ships
    bundled with the app" argument covers only the *local* machine — the packages spec's own note
    on additive schema changes (`packages/protocol/src/vcs.ts:136-140`) is the same one — and a
    client talks to **remote** daemons over the relay (the browser case, §"Deferred"). `engines.cadre`
    is a semver *range* a package chooses (`packages/protocol/src/plugins.ts:35-36`), not a pin on
    the client, so it cannot be made to gate this either. A client cannot be retrofitted by a
    release it predates: nothing in P1 can make an already-shipped parser produce a new named
    refusal.

  **What P1 must therefore do**, in preference order:

  1. **Refuse at the roster boundary, on the daemon.** `MachinePluginsResult` is the daemon's own
     message and a daemon *can* choose what it sends: an installed package whose manifest names a
     contribution kind the requesting client's advertised protocol does not carry is reported as
     present-but-unloadable, the same shape `PluginShadowed` (`plugins.ts:348`) already uses for a
     package it will not load. That turns an unparseable roster into one reported line, and it is
     the mechanism the packages spec already established for "Reported, never silently dropped".
  2. **If (1) is not done, say so plainly and gate release order instead**: `panelView` must not
     ship in a release while any supported client/daemon pair can differ, i.e. the kind lands only
     once the relay fleet and the desktop release have no older peer in the support window. That is
     a scheduling constraint, and P1's PR must state which of the two it is doing.

  Either way the *silent* failure — a Store that is simply empty because the roster threw — is the
  defect to test for. `pluginScope.ts`'s bundled-manifest fallback completes only a *missing*
  `scope` on a contribution that parsed (`workbench/pluginScope.ts:21-38`) and cannot recover an
  arm that did not; the earlier draft of this section claimed otherwise and was wrong. Whether the
  two arms should eventually *merge* is **answered — no** in §11.4; nothing here requires it.

  **As landed, it was neither (1) nor (2): `#1101` fixed the reader instead.** The union stays
  closed — the daemon and the registry still refuse a package whose manifest names an arm the
  build does not have — but the **reader of a roster** no longer voids the whole list. A tolerant
  decode runs only when the strict parse refuses; it keeps every entry that reads, drops an
  unreadable contribution while keeping the rest of its package, and drops an entry that cannot be
  read at all **and names it** under *Not loaded* in the Store, with a reason category whose
  field is an **open** enum (`PluginUnreadableReason`) — the opposite trade from the contribution
  union, and deliberately so: a diagnostic a newer daemon invents must degrade to `other`'s
  sentence rather than invalidate the roster the category was added to protect. So the two closed
  things stay closed (the union, the `panel` and permission enums) and the one that must tolerate
  the future is open. **The specific defect the choice was made against** — a client that would
  otherwise be unable to read a newer package's roster — is the one this pair of decisions
  addresses from both ends. So the defect both options existed to prevent — "the Store is silently empty" — is
  fixed without either the daemon-side withholding or a release-order constraint. The lesson worth
  keeping: the design framed the choice as *what the daemon sends*, and the answer was *what the
  client does with what it gets*.
- **A `panelView` is opened with a context, not just a path.** This is the substantive difference.
  The git panel view for session A is not the view for session B, and neither is a file: the input
  is the anchor chain (`{machineId, workspacePath?, sessionId?}`) plus an opaque string the plugin
  defines and the host only round-trips. The anchor chain is what the URI already carries; the
  opaque `input` is new and stays **client-side**, in the persisted ref, never on the wire — the
  same treatment `contextId` gets (`2026-09-07-plugin-scope-model-design.md` §1: "`contextId` … is
  *not* on the wire; it stays client-side and joins the persisted ref").

**What each must carry, and what the host contributes.** Both kinds carry identity a person can
read (`title`), a place (`panel`, or the right panel by kind), a scope (the same gate every other
non-declarative contribution uses, `workbench/pluginScope.ts:53-64`), and a frame document. The
host contributes everything a plugin cannot be trusted to draw: the tab strip entry with its
title and icon and close button, the tab's place in the layout and its restore behaviour, the
section chrome and its collapse, the placeholder for a non-live state, and — §6 — every
affordance that asks the user for permission.

### 3.3 The host has to build the list a section is added to

There is no section registry to append to. P1 therefore makes the Summary card's section list a
list of descriptors — the `TURN_SUMMARY_SECTIONS` shape (`TurnSummary.tsx:37-52`), minus the
`Component` field, which cannot cross a sandbox — with the built-in sections keeping their
components and a plugin section contributing a descriptor whose body is a frame host. The card
draws built-ins first and plugin sections in an order the host owns (§11.4, answered: host-fixed,
install order, no plugin-declared `order`).
`#1063` already introduces one such seam — the card renders `GitSections` through a `git` slot.

---

## 4. D2 — a frame theme and locale contract

Today a frame is a self-contained document with **no design tokens and one locale string**. It is a
`srcdoc` iframe with `sandbox="allow-scripts"` and no `allow-same-origin` — an opaque origin. The
frame runtime's own header states what that costs it: it "can fetch nothing, reach no Tauri global
and read none of the host page" (`plugins/frame-runtime/index.ts:4-6`). **That sentence is about
what the runtime can reach *through the host document*, and it must not be read as a network
guarantee** — see §6.1 and §6.3: whether a sandboxed opaque-origin frame inherits the embedding document's
CSP or gets its own is exactly the question the independent security review left open, and its
stated verdict was "**Treat frame-network reach as unresolved, not as denied**"
(`plugin-api-data.md` §6). What *is* settled is the part this section relies on: CSS custom
properties do not cross a document boundary. Nothing in the host injection path adds a stylesheet
or a `:root` block: the loader document is bare (`packages/client/plugin-frame-loader.html:1-11`)
and `attachPluginBridge` posts the init message and nothing else (`pluginBridge.ts:1172-1191`). So
a frame ships its own CSS, and in practice the bundled ones declare their own `--background`,
`--foreground`, `--card`, `--border` (`gear-zero-shared/style.css`) — a **plugin-side copy of the
host's palette**, which is why plugin frames look like a screenshot of an older CADRE.

On the locale side the host passes exactly one field, `locale` on the init message
(`PluginBridgeInit.locale?`, `pluginBridge.ts:141-143`), filled from the host document's `lang`
attribute (`:1173`), which the i18n module sets on every locale change (`i18n/index.ts:66-69`). The
frame's getter says the rest: *"Host UI locale when this pane opened. **Reopen the pane after
changing the host language.**"* (`frame-runtime/index.ts:101-102`). There is no message that
pushes a change, and no access to the app's catalogs — a frame cannot call `useT`/`i18next`, those
are the host document's modules.

**Decision.**

1. **Send the resolved tokens as data in `init`, and re-send them on theme change.** A `tokens`
   object on the init message, holding the *resolved values* of the tokens the design system
   already defines (`docs/design-system.md` "Where the tokens live"): colours (`background`,
   `card`, `popover`, `muted`, `accent`, `foreground`, `muted-foreground`, `primary`,
   `primary-foreground`, `destructive`, `ok`, `warn`, `border`, `divider`), `radii`, a `spacing`
   base, the three font stacks (`font-display`, `font-sans`, `font-mono`) and the type sizes
   (`text-2xs`…`text-lg`, each with its line height). The host reads them off the document's
   computed style at frame creation — the same values `styles.css` writes and the theme engine
   rewrites (`theme/apply.ts`) — and posts a `cadre-plugin-bridge.tokens` message when the theme
   changes, which also fixes "a theme switch does **not** restyle a running frame".
2. **A host→frame `locale.changed` message.** One field, `locale`, on the same channel; the frame
   re-renders its own strings.
3. **A frame translates from its own bundled catalogs, keyed on the pushed locale.** No access to
   the app's i18n module, and no host-side translation of a frame's strings. The precedent for a
   plugin handing the host translated content is data, not code — `PluginSettingField.labels` /
   `.descriptions` are `Record<string,string>` keyed by BCP 47 (`plugins.ts:254-272`), resolved
   exact-tag-then-primary-subtag (`PluginStorePage.tsx:542-544`). A frame's catalog is the same
   idea inside the frame's own document: it already bundles its strings, and now it bundles a
   second set.

**Explicitly not: widening the CSP, or granting same-origin.** The reasons, from the constraint
list in `/tmp/alpha/plugin-api-prior.md` §9 (the brief pointed at §7, which is the index of dated
specs; the reasons live in §9):

> **§9.1** — "Plugin UI code in the host webview's origin. The webview holds every account secret
> and the loopback token (DESIGN §10, line 398). 'Modify the panel' must mean contributing a
> sandboxed frame, or declarative data the host renders. A plugin must not get a React component
> running in the host page or DOM access to host panels. Themes set the precedent: closed data,
> never CSS."

> **§9.11** — "Breaking browser mode silently. The relay-served client has no Rust and no loopback.
> State which contribution kinds work there."

and, from the tree, the one place `permissions` changes what a frame can do is the sandbox
attribute, and it is "never `allow-same-origin`" (`workbench/pluginFrames.ts:74-75`).

Tokens-as-data is not a widening under any of that. It is a **read** of the host's own palette —
closed names, closed value grammar (a colour string, a length, a font *name*), the same class of
data the `theme` contribution already carries in the other direction — delivered over the port the
frame already holds. It gives the frame no ability to select, apply or override a host rule; it
gives it values to write into its own stylesheet. The frame stays an opaque origin, pagehide still
tears it down (`frame-runtime/index.ts:61-67`), and the CSP is unchanged.

---

## 5. D3 — the data API

A namespaced **`plugin.data.*`** family over the existing bridge. It is **not** added to the closed
protocol unions (§1): no new `PROTOCOL_VERSION`, no new `plugin.call` variant, and the Rust and Go
artifacts do not move.

### 5.1 Two sources, one routing rule

A `plugin.data.*` call is answered from one of two places, and the answer says which:

**Source A — the client.** A new **curated selector layer** in `packages/client/src/plugins/`,
because none exists (§2). It exposes, by hand and under versioned method names:

| method | shape it answers with |
|---|---|
| `plugin.data.machine` | `{ machineId, name, online, capabilities, models? }` — from `machines` (`store/store.ts:465`), `MachineModel` (`packages/protocol/src/binding.ts:196`), `MachineCapability` (`:153`). Absent capability means *unknown*, never *none* (`:145`). |
| `plugin.data.sessions.list` | `SessionSummary[]` for the identity's anchors — `sessionId`, `name`, `title`, `vendor`, `cwd`, `repoRoot`, `worktreeId`, `status`, `state`, `model`, `permissionMode` (`packages/protocol/src/events.ts:272` onward). |
| `plugin.data.sessions.summary` | one `SessionSummary`. |
| `plugin.data.sessions.events` | the session's events, **curated and paged** — see the note below. |
| `plugin.data.sessions.rounds` | the session's rounds, for a pane asking "which rounds did what": the prompt is the point of the list, so its redaction default is inverted relative to every other member. |
| `plugin.data.sessions.subagents` | `subagentsOf(sessions, parentSessionId)` (`store/subagents.ts:59`), plus the folded `SubagentData` (`liveSubagents`, `:104`; `protocol/events.ts`). |
| `plugin.data.presence` | `PresenceViewer[]` (`store/store.ts:488`) and the turn holder (`turns`, `:512`). |
| `plugin.data.vcs.status` | the worktree slice already in the store: `WorktreeInfo` (`packages/protocol/src/vcs.ts:62`), `WorktreeStatus` (`:53`), `FileStatusEntry[]` (`:100`). |
| `plugin.data.vcs.summary` / `.diff` / `.remote` | **forwarded** to the daemon — source B. |

`sessions.rounds` is **not in this table as designed** — it was added during implementation and
kept, and its redaction default is the one place the "redact by default" rule is inverted on
purpose.

The precedent for the layer's *shape* is `DesktopPetStateSource`
(`packages/client/src/plugins/desktopPetBridge.ts:24-27`) — `{ activeSessionId?, sessions, machines,
transcripts }`, four fields chosen by hand, folded into one string (`petStateFor`, `:32-37`).
Generalise that discipline, not that reach: **each method returns a named, versioned shape, never a
store object.** A plugin cannot hold a live `Map`, cannot subscribe to the store, and cannot see a
field the method did not name.

**`plugin.data.sessions.events` is the one method worth arguing about, and the earlier draft of it
was wrong.** The full event stream is the whole session — every prompt, every tool call, every file
path the agent touched. The git panel in §7 does not need it. It is exposed because a plugin that
cannot read a transcript cannot do anything a session-scoped pane is for — but not in the shape
first proposed. Three facts force the real design:

1. **A `seq` window cannot address history.** `session.history` takes an **opaque cursor**, not a
   `seq`, and says why in terms: "A `seq` on the live path is a position in the replay *ring* — it
   counts events the daemon emitted, it restarts with the session rather than with the file, and
   nothing in the transcript records it. Asking a file to seek to one is asking a question the file
   cannot answer." Underneath it is a byte offset (`packages/protocol/src/history.ts:74-83`), and
   the two spaces "are **not** comparable as numbers and must not be merged by sorting on `seq`"
   (`:124-131`), told apart by **provenance** — `BranchSeqSpace = "live" | "history"`
   (`packages/protocol/src/branch.ts:41`, read through `liveEventAt`, `store/store.ts:487`).
2. **The live ring and the file are two pages, not one window.** A plugin asking "the last N
   events" is asking a question with two answers: what the store holds live, and what history has
   paged in. The method must say which it is answering.
3. **64 KiB is the wrong unit for a transcript.** The bridge rejects an oversized result rather
   than paging it (`pluginBridge.ts:766-774`), and a single transcript line on the local corpus is
   up to **1.35 MB** — the measurement behind `HISTORY_MAX_BYTES_MAX = 8 MiB` is precisely that "a
   window sized in messages does not bound bytes" (`packages/protocol/src/history.ts:42-48`). One
   large event can exceed the whole envelope, so a page cannot be defined in events at all.

So the method is specified as: **two sources named explicitly** — `live` (the store's ring, by
`seq`) and `history` (forwarded to `session.history`, by its own opaque cursor) — each returning
`{ seqSpace, events, next }` where `next` is that source's own continuation token, and each
**clamped by bytes**. The cursor is the daemon's and the plugin round-trips it opaquely, exactly as
the store does. None of this is a subscription; P2 is request/response only, which is also why live
updates are the client's own `window`-style notification rather than a push (deferred, see the end
of this document). **Answered (§11.1): the paged read is what ships**, with the redaction kept per
method and `skipped` kept honest.

**An event larger than the envelope is dropped, and that is stated rather than worked around.**
The earlier draft promised a `plugin.data.sessions.event` single-event fetch for one; it would hit
the same 64 KiB result bound (`pluginBridge.ts:766-774`), because the bound is on the *result*, not
on the page. Making it work needs either a binary-result exception on this one method — which is
bulk transfer over the bridge, exactly what P2 defers for third-party methods — or a chunked
continuation, which is a second paging protocol on top of the first. Neither is worth building for
a method the git panel does not call, so: a page whose next event does not fit returns
`{ seqSpace, events, next, skipped: n }`, `skipped` counting the events the byte clamp passed over,
and the plugin renders "…" or a count. An event of 1.35 MB is invisible to a plugin in P2, and that
is a limitation the method's own doc comment names rather than a promise the transport cannot
keep.

**Source B — the daemon.** A `plugin.data.*` method the client does not answer is forwarded to the
session's or the machine's daemon. This is **not** the existing forward: `forwardingRegistration`
(`pluginBridge.ts:553-566`) turns an unregistered method into a `plugin.call` to the plugin's **own
service**, and only when the roster entry declares a `service`. A plugin with no service cannot
reach the daemon at all today, and a plugin must never be the thing that answers a question about
the host's data.

So the data API adds a second forward, host-owned: a table mapping `plugin.data.*` method →
daemon command, resolved client-side, sent over the identity's own connection for that machine. The
methods and their upstreams:

| plugin method | daemon command |
|---|---|
| `plugin.data.vcs.summary` | `vcs.summary` |
| `plugin.data.vcs.diff` | `vcs.diff` |
| `plugin.data.vcs.remote` | `vcs.remote` |
| `plugin.data.sessions.list` | `session.list` |
| `plugin.data.sessions.events` | `session.history` |
| `plugin.data.sessions.task_output` | `session.taskOutput` — **listed, not shipped:** nothing consumes it (§"What shipped") |
| `plugin.data.files.read` | **not in P2** — needs a new daemon command, not a forward; see §5.1 item 3 |

**As landed, the table is four rows**, not seven: `session.history`, `vcs.summary`, `vcs.diff` and
`vcs.remote`. `session.list` is answered from the client's own store rather than forwarded (a
session list is state the client already holds), and the bottom two rows were never built. The
eleven members a plugin can actually call are `machine`, `sessions.list`, `sessions.summary`,
`sessions.subagents`, `sessions.rounds`, `sessions.events`, `presence`, `vcs.status`, `vcs.summary`,
`vcs.diff` and `vcs.remote`.

**The routing rule, stated once and enforced in three places.**

1. **A call always targets a machine.** `PluginContextRef` requires `machineId`
   (`packages/protocol/src/plugins.ts:394`) and an `app`-level frame has none; a `plugin.data.*`
   call from an unbound frame is refused with the reason the tab machine already has
   (`workbench/pluginRestore.ts:29-71`).
2. **The identity is host-bound and never taken from the payload.** The bridge's identity guard
   already refuses a request whose *envelope* anchors do not match the session's
   (`pluginBridge.ts:698`, `guard` at `:860-874`), and the handler receives that identity, not the
   request's copy of it (`PluginBridgeMethodHandler(params, identity, context)`, `:62-66`). That
   guard covers the envelope only — it says nothing about a `params.machineId`, which is a field a
   plugin can write freely and which no existing check reads. So the rule for `plugin.data.*` is stated as
   one contract, not a pair that half-agree: **a data method may not carry an anchor key in
   `params` at all.** `machineId`, `sessionId` and `workspacePath` are reserved names in a data
   `params` object; one that appears is refused outright, whether or not it would have matched,
   because the upstream command's anchors are rebuilt from the identity unconditionally and a
   `params` field that could never be read is a field whose only purpose is to mislead the next
   reader of the handler. `params` for a data method carries *plugin* fields and nothing else — a
   path, a commit sha, a cursor. The P2 acceptance test asserts both halves: a mismatched anchor is
   refused, and a **matching** one is refused too.
3. **The daemon applies the caller's share role — and the reply says what was actually checked.**
   Not a new gate: the one that is already there, whose strength differs per family, and the design
   must not flatten that into one sentence:

   - **`session.history` and `session.taskOutput`** are refused for a relay principal with no role,
     in one decorator (`crates/cadred/src/history.rs:504-521`).
   - **`session.list` is not gated in that decorator at all.** The relay chain forwards it onward,
     and the manager answers it from `publishable_all` with no role check
     (`crates/cadre-daemon/src/manager.rs:1083-1093`); the no-role guard above it covers *writes*
     (`:981-993`). A local socket resolves to `Owner` unconditionally
     (`crates/cadre-fs/src/authorizer.rs:539-551`, wired at `crates/cadred/src/fs.rs:190`).
   - **`fs.*` reads are any role, writes collaborator+**, and — the part that matters here —
     containment is **not** enforced for an owner's read. Production sets
     `.with_unscoped_owner_reads(true)` (`crates/cadred/src/fs.rs:240`), whose own comment says
     "path containment stops being enforced for an owner's read" (`:201-204`). The daemon's state
     directory is held back by `with_protected_roots` (`:230-240`), and that is the one exclusion
     that is absolute. `FsReadFileCmd` takes a **path** (`packages/protocol/src/fs.ts:201`), so a
     forward that passed a plugin-named path through would be handing a frame the owner's whole
     readable disk.
   - **`session.search`** is its own relay host (`crates/cadred/src/search.rs`, wired at
     `crates/cadred/src/daemon.rs:1502`) and does gate: `(self.role_for)(caller).is_none()` refuses
     (`crates/cadred/src/search.rs:696`).

   **The consequence for `plugin.data.files.read` is a new daemon command, not a forwarding
   rule.** The first draft had the *client* resolve the root and check the path before forwarding,
   and that does not work: a path inside the session directory can traverse a **symlink** to a file
   outside it, and a browser — which is a real client, §"Deferred" — cannot canonicalize a remote
   machine's filesystem at all. `asset_studio/authz.rs:107-119` selects a workspace *on the
   daemon*; it is not a client-side containment primitive and this design will stop treating it as
   one. So `data:files` is **deferred out of P2** unless the daemon grows a root-bound read:

   - **the shape that would work** is a daemon command taking a *session id* plus a path relative
     to that session's checkout, resolving both on the machine, canonicalizing the result, and
     refusing anything that escapes the resolved root — the same discipline `vcs.diff`'s `target`
     already gets (`packages/protocol/src/vcs.ts:250-259`: the path is untrusted, validated before
     `git` runs, and refused a leading `-`), and the same "the session decides its own directory"
     rule as `asset_studio/authz.rs:107-116`. That is a **new protocol command**, not a forward,
     and it belongs with `fs.*`'s own authorizer rather than beside it;
   - **the cheap alternative** is to drop `data:files` from P2 entirely, which is what the git
     panel needs — it reads `vcs.summary`/`vcs.diff`/`vcs.remote`, and a diff arrives as patch text
     inside `vcs.diff.result` (`packages/protocol/src/vcs.ts:277-288`), so no file read is
     involved at all.

   P2 takes the second unless the first is scheduled with it. It cannot be left as "`fs.readFile`,
   under a root resolved by the daemon", because for an owner that clause is not what the daemon
   does — and a plugin-named path forwarded to it would be the disk.

   The client's own comment on this pattern is the one to keep for the *gated* families: the
   client-side check "is a courtesy check for a clear message, not the gate: the daemon resolves
   the requester's real share role on every call and answers a read-only role with its own refusal"
   (`plugins/hostInstall.ts:55-67`).

Per-machine routing is not optional. `#1007` — a local package's `iconFile` read through the
workspace engine instead of this computer's connection, so relay workspaces show the fallback — is
the bug class, and its fix direction is stated as "a routing change, not a patch"
(`plugin-api-prior.md` §5). Every data method resolves its connection from the identity's
`machineId` and `contextId`.

### 5.2 Permissions: new values in the closed enum, shown at install

`PluginPermission` is `z.enum(["network", "storage", "downloads"])` (`plugins.ts:46`) and its doc
comment is emphatic: "a permission is enforced, not merely displayed, so a value this build does
not recognise must be refused rather than carried through" (`:36-43`). Four values are added —
`data:files` is named here because it is the one this design defers rather than ships (§5.1 item 3),
and leaving it out of the enum would make the deferral invisible to a manifest author:

```ts
export const PluginPermission = z.enum([
  "network", "storage", "downloads",
  "panel",          // may contribute a `panelSection` or a `panelView`
  "data:sessions",  // may read sessions, transcripts, subagents, presence
  "data:git",       // may read a session's vcs state — status, summary, diff
  "data:files",     // declared only; the method it would gate is not shipped (P2)
]);
```

**All seven shipped exactly as written** (§"What shipped"), and the enum's own doc comment now
carries the deferral in the code rather than only here. They are shown on the install screen. The
fixed sentence there when this was designed was the release's whole security disclosure, by its own
comment — *"`packageConfirmPermissions` is the release's whole security disclosure at this point:
there is no per-permission prompt, so it is said here every time"*
(`packages/client/src/i18n/catalogs/en/workspace.ts:429-433`), and the sentence itself was "This
release grants every permission a plugin declares; a service runs with the same access as the
daemon" (`:442-443`). §10.2 says what it had to become — **and it has been rewritten**, in both
locales, to name the data permissions, the gesture rule and its limit, and the fact that the
confirmations can be turned off.

### 5.3 What is enforced *now*

The owner deferred permission enforcement, so the design must be honest about what actually
happens. Three things are enforced, and they are enforced in code that already exists:

1. **The scope chain.** A contribution declares `scope: {min, max}` (`plugins.ts:66-72`) and the
   two enablement layers are checked on every open (`workbench/pluginScope.ts:53-64`). A
   `panelSection` is not exempt: it declares a scope like an editor, so "may this plugin stand at
   this level" is answered once, by the rule that already answers it, rather than by a second gate.
   (`plugin-api-data.md` §4.1 states the rule a new data path must respect: "Which gate. A plugin
   data path must sit **on the far side of an authorization**"; "declare, don't special-case" is the
   scope model's own D2, `2026-09-07-plugin-scope-model-design.md` §2.)
2. **Per-machine routing.** §5.1.
3. **The daemon's role gate.** §5.1.

What is **not** enforced is the declared permission itself: a plugin that never declared
`data:git` and calls `plugin.data.vcs.summary` gets the answer, exactly as a plugin that declares
`network` and uses it is indistinguishable from one that declares nothing
(`plugin-api-data.md` §3.3: "`network` and `storage` have no enforcement site in the client or the
daemon"). The permission list is therefore **an install-screen disclosure and a scheduling
commitment**, and the design says so in the spec, in the manifest field's comment, and in the
consent string — the same packages-spec posture for `permissions` as a whole.

**The one thing a deferral cannot defer: a permission change the user was shown must take effect.**
If a package's declared permissions are the install screen's whole disclosure, then installing a
version that adds `data:sessions` must not leave the old grant silently in force. The Store already
has the machinery — *Add from file…* / *Add from URL…* are deliberately named apart from the
app-wide Install/Uninstall (`2026-09-08-plugin-packages-design.md:496-500`), and the daemon records
provenance per package — `PluginInstalled` carries `version`, `source`, `url?`, `sha256?` and
`installedAt` on the roster entry (`packages/protocol/src/plugins.ts:338-347`). P2 therefore states
the rule: **the install screen is shown again, as a confirmation and not a prompt, whenever the
incoming version's `permissions` set is not a subset of the installed version's — and the plugin is
left disabled on the machine until the person answers.** That is not enforcement of a permission; it
is the disclosure staying true, which is the only thing the deferral promised.

**A withdrawal is not a revocation, and the design must not imply one.** Removing `data:sessions`
from a manifest changes the declaration and re-raises the install screen; it does **not** take the
capability away, because §5.3's preceding paragraph is explicit that nothing enforces a declared
permission in the first place. A user who wants a plugin to stop reading a session disables it on
the machine, which does tear its frames down — that is the control that exists, and it is the one
the consent text should point at.

**Idempotence is not enforced, and must not be claimed.** A read is an independent request every
time; dispatch does not compare one against another, and the bridge has no transaction to hang a
replay on. A nonce reused inside its 30 s TTL is a **replay refusal**
(`pluginBridge.ts:205,221`), which is a different thing from a read being repeated legitimately.
Repeated host-side **effects** are the confirm's problem, not the data path's: an
`effect: "confirm"` method is never auto-retried, and the person answering a confirm is shown the
call that is about to run, so a replay is a second confirm.

#### 5.3.1 Amendment — the **empty** declaration is enforced (#1113)

Added 2026-10-01, after the independent plugin-API security review
(`docs/reviews/2026-10-01-plugin-api-security-review.md`, P1-01). **This is not a reversal of the
deferral above; it is the one case the deferral cannot cover.**

§5.3 stands for every manifest that declares a `data:*` permission. It does **not** stand for one
that declares none: the paragraph above reasons that a declared permission is a *disclosure*, and a
disclosure works by being shown. A plugin with `"permissions": []` shows no data chip at all — the
install screen's list says, by omission, that this plugin does not read — while the family answered
it exactly as it answered `cadre.git-panel`. That is not an incomplete disclosure but a false one,
and a list that is wrong is worse than a list that is absent.

So: **a manifest declaring no `data:*` permission is refused every `plugin.data.*` method.** The
check is at dispatch, once, ahead of the registration lookup (`pluginBridge.ts`, beside the
namespace check), so it covers the registry arm, the host family and the service fallback alike —
and it tests the *method the frame named*, because the permission is a property of the caller rather
than of whichever arm would have run. The refusal names the missing declaration, which the opaque
failures on this path cannot: it is the host's rule about the caller's own manifest and carries
nothing the frame did not send. It is also the only reason there a plugin author can *change* — the
others describe the host's state or the caller's framing.

One limit that is worth stating here rather than leaving to be discovered: **the gate covers the
`plugin.data.*` namespace, not every way a package reads something.** A bundled plugin whose frame
calls host methods this build compiles for it — the Desktop Pet reading the active chat, the 3D
previewer reading a model file out of the checkout — is not going through this API at all. Those are
the host's own code, registered for that one plugin's `(pluginId, contributionId)` and reachable by
no other, so this is a boundary of the rule rather than a hole in it. It is stated in
`docs/known-limitations.md` for the same reason.

Three things this deliberately does **not** change, and they are the residual:

- **No member-level enforcement.** A plugin declaring only `data:git` still reaches
  `plugin.data.sessions.*`. The rule is about an *absence*, and narrowing it to per-member checks
  would be the enforcement §5.3 defers, arriving through a rule written about the empty case.
- **No principal change.** A plugin still acts as the signed-in user — the owner's deferral — with
  no per-plugin identity and no consent flow.
- **`panel` is not a data permission.** It is about rendering, carries no data reach
  (`PluginPermission`'s own comment), and a manifest declaring it and nothing else is refused the
  family exactly like one declaring nothing.

`data:files` counts as a declaration, because by a manifest that declares it, a data permission
*was* declared. No method consumes it yet (§5.1 item 3), which is why it is not listed in the
refusal's own wording.

---

## 6. D4 — the delegation rule

This section is the reason the owner's deferral is honest, and it is not skippable.

The owner's decision is *"give it the permission the current client (user) have."* The research
identified the operations that decision does **not** make safe, because the risk is not privilege
— the user has the privilege — but **delegation**: a third-party plugin can see, copy or act on the
user's data without the user's knowledge or consent (`plugin-api-data.md` §7). Seven were listed.
`sendInput` is the first, and it is not hypothetical:

```ts
// packages/client/src/plugins/hostInstall.ts:277-278 — inside `targetSession`
if (identity.sessionId) return canSend(identity, identity.sessionId) ? identity.sessionId : undefined;
```

For a session-bound frame there is **no picker and no confirmation**: the frame names no target
because its identity already is one. The delivery check that remains (`canSend`, `:268-275`) asks
whether the machine is connected, the target writable, the session accepting plugin input, and the
viewer not an observer — every one of which can be true for a widget the user mounted once a week
ago. `runtime.sendInput` (`:311-316`) reaches `controller.sendInput` (`main.tsx:236`).

Two daemon refusals are often conflated here, and they are different ones. The observer refusal for
an input is `crates/cadre-daemon/src/ops.rs:1587`; the block at
`crates/cadre-daemon/src/manager.rs:981-993` is the **no-share-role write guard** — "this machine is
not shared with you" — which applies to a relay principal holding no role at all. Neither is
per-plugin, and neither is what this section adds. **`sendInput` is the only existing method that
already types into a session with no gesture**, and it is the precedent a data API would multiply.

**Decision: any plugin action that types into a session, writes to the machine, or sends data off
the machine requires an explicit user gesture in host-owned UI. A plugin-rendered button is not a
gesture.**

### 6.1 What the rule covers, and what it cannot

**The rule binds the plugin API. It does not bind a `node` service, and the spec must not pretend
otherwise.** A service with `runtime: "node"` is a **child process of the daemon** that runs as the
daemon's OS user with a cleared environment and no filesystem or network sandbox
(`crates/cadred/src/asset_studio/supervisor.rs:157-178`, `filtered_service_env` at `:27-39`), and
it does its work with Node's own `fs` and `net` — "the service performs **no authorization**, holds
no session table and has no way to ask who is calling" (`crates/cadre-plugin-ipc/src/lib.rs:55-64`).
A service can write to the machine and send data off it with nothing crossing this bridge. The
packages spec says the same thing in its own words: every declared permission is granted and "a
service runs as the daemon's user exactly as today" (`2026-09-08-plugin-packages-design.md:25-28`),
and permission enforcement is on its "Deferred, on purpose" list (`:917-918`).

So the honest statement of the guarantee is:

| path | covered by the gesture rule? |
|---|---|
| a frame's call over the bridge to a **host-registered** method (this API) | **yes** — §6.2 |
| a frame's call forwarded to the plugin's **own service** (`pluginBridge.ts:553-566`) | **no** — the daemon applies the caller's role and the manifest's `methods` whitelist, and nothing else |
| the service's own process, doing anything at all | **no** — no sandbox, no gate |

**As landed, the first row is wider than "host-registered methods", and that is the improvement.**
The rule is enforced **once, at the `PluginHostRuntime` seam** — where the host *performs* the
action — rather than at each registration. A gate per registration is a gate the next caller
forgets; a gate at the seam covers every caller by construction, including a caller that does not
know the gate exists. The gated methods as they stand are `host.sendAgent`, `host.sendImage`,
`host.bytes.put` and the machine-write pair.

For the git panel this is academic: it is a read-only frame with no `service` contribution at all.
For the platform it is not, and it is the reason the SDK and the security review in §10.1 come
before third-party reach. The alternatives are worse than saying so: a per-method declaration that
claimed to cover a service would be a promise the process cannot keep, and the packages spec
already rejected containment for v1 in favour of "curated set, install-time consent, pinned
versions, off by default" (`plugin-api-prior.md` §2).

### 6.2 The mechanism

Until now the bridge could not express this: `requiresWrite` is a boolean read live at dispatch
(`pluginBridge.ts:714-722`) and every failure collapses to one string
(`PLUGIN_BRIDGE_GENERIC_FAILURE`, `:229`). The data API adds a narrower class of registration —
stricter than `requiresWrite`, since a writable machine is not a person who has read anything:

```ts
export interface PluginBridgeMethodRegistration {
  handler: PluginBridgeMethodHandler;
  inputBytesLimit?: number;
  retainOnReload?: boolean;
  requiresWrite?: boolean;
  /**
   * The class of effect this method has. A `"confirm"` method is never executed on the strength of
   * the frame's word: the host posts a request to its own confirm surface and calls `handler` only
   * once a person has answered it. See D4.
   */
  effect?: PluginEffectClass;          // "read" | "confirm"
}
```

**Every forwarded-to-daemon data method is classified, too.** The generic forward
(`forwardingRegistration`, `pluginBridge.ts:553-566`) builds a registration with no `effect` at
all, so a rule expressed only on host-registered methods would leave a hole the width of the
forward path. `effect` is therefore **required** on a `plugin.data.*` registration — a data method
whose class the host cannot name is refused at dispatch rather than defaulted, the same way an
unrecognised permission is refused rather than carried through (`plugins.ts:36-43`).

For an `effect: "confirm"` method the host does **not** run the handler on dispatch. It renders, in
the **host document** — ordinary React in the host's tree, using the design tokens and the app's
i18n, not something the frame draws — a confirmation that names:

- the **plugin**, by its display name and id (`plugin.name`, `packages/protocol/src/plugins.ts:289`;
  the same name the Store and the install dialog use);
- the **exact effect**, in one sentence, from a closed template per method class — "send this text
  into the chat ‹session name› on ‹machine name›", "write ‹n› bytes to ‹path›";
- the **payload**, verbatim where it is short enough to read (the `sendInput` text), and a summary
  where it is not;
- the **machine**, because a plugin acting on another person's machine is a different sentence from
  one acting on yours.

The user's answer is the gesture. The host then calls the handler with the identity it already
holds. A refusal is a normal outcome, not an error.

**A pending confirmation is cancellable, and the handler it gates is re-authorised before it
runs.** The existing dispatch authorises *before* the handler and its post-await check only
suppresses the *response* (`pluginBridge.ts:714-722`, `:740-742`) — which is sound while the handler
is called synchronously after the gate, and is not sound once a wait is inserted between them. So:

- every pending confirm is registered against its `(pluginId, contributionId, instanceId)` and is
  **cancelled** — the handler never runs — when the frame is torn down (`replaceRevokedFrame`,
  `pluginPane.tsx:606`), the tab/pane is disposed, the plugin is disabled on the machine, or the
  contribution's anchors change;
- immediately before calling the handler the host **re-reads the authorization it recorded when
  the confirm was raised and refuses if it moved**;
- the confirm's nonce is single-use, and a second answer to it is refused rather than replayed.

**"The authorization it recorded" is a new thing, and the existing predicates are not it.**
`canWrite` returns a boolean and `anchorState` reports machine/session availability
(`hostRuntime.ts:69`, `:82`; `pluginBridge.ts` consults the first at `:721-722`) — and neither
changes when a viewer moves from **owner to collaborator on the same machine**. That is precisely
the move a confirmation window makes reachable, because the confirm is the only place a wait is
inserted between the gate and the effect. So the confirm records, at raise time, the tuple the
answer actually depends on — the machine's `MachinePermission` (`none | read | write`,
`packages/protocol/src/relay.ts:801`), the session's effective role, and the identity's anchors —
and re-reads **that tuple**, refusing on any change rather than on the two booleans. The store
already holds the first as `machineAccess: Map<string, MachinePermission>` (`store/store.ts:466-467`,
fed by share events, with `machineAccessStatus` beside it at `:473`). `plugins/hostInstall.ts:55-67`
is the precedent for reading writability this way — "a role change arrives as a `presence` event"
— and this is the same event, read for a stricter purpose.

None of that is visible if a confirm is answered inside the same tick it was raised; all of it
matters in the case that actually happens, which is a person walking away from a dialog while the
machine's role changes underneath it.

**Refused outright** — no gesture can authorise these, because a gesture is not the missing check:

| refused | why | anchor |
|---|---|---|
| `machine.plugins.install` / `uninstall` | plugin A installs plugin B: new code the user never chose, i.e. privilege escalation laundered through a data path | owner-only today (`crates/cadred/src/plugins/mod.rs:1660`, #902) |
| account secrets (`secretKey`, `usk`, `recoverySecretKey`, `refreshToken`) | the webview already holds them; handing them to a frame upgrades a sandbox escape into account takeover | `plugin-api-data.md` §4.4; `DESIGN.md:398` |
| relay key material and anything deciding *which* key a grant is sealed to (#924) | a plugin that steers it turns "read data" into "receive everyone's session keys" | `plugin-api-data.md` §7.6 |
| the machine's identity/attestation records (`user.json`, binding records) | same class | `plugin-api-data.md` §4.4 |
| `machine.providers.probe` and model discovery | writes for role purposes even though they read | `crates/cadred/src/provider_probe.rs:487-503` |
| `shell.*` | not in the relay chain at all; local-only by construction | `plugin-api-data.md` §2, #902's table |
| the ability to widen a share grant | #120 §5.1: "whether they can cause a plugin to load and whether a plugin can widen a grant" | `plugin-api-prior.md` §2 |
| **off-machine destinations offered by this API** | see below | §7.3 |

That last row is a design commitment, not a gate: **the data API provides no method whose purpose
is to send data anywhere.** There is no "post to a webhook", no "upload to a service", no
GitHub-write. That does not mean a plugin cannot exfiltrate — a frame's own network reach is
**unresolved**, and `permissions: ["network"]` has no enforcement site (§5.3); the research says
plainly, "**Treat frame-network reach as unresolved, not as denied**" (`plugin-api-data.md` §6).
What the API can refuse to do is *be* the exfiltration primitive.

### 6.3 Attribution, because a gate being open must be visible

The product's own posture is that silent action is the defect: `Event::PermissionGateDisabled` is
emitted into a session so that *"a session where nobody is being asked has to look different in
every window"* (`DESIGN.md` §10). A plugin API inherits it.

**The earlier draft of this section named the wrong field, and the correction is the useful part.**
`origin: "local"` is `AttributionOrigin` (`packages/protocol/src/events.ts:705`), and it is about
*who decided* — a permission approval, where "the identity is whatever that connection's
`client.hello` claimed: nothing on this machine checks it", rendered *"(local, unverified)"*
(`:698-704`). It rides `ApprovalResolvedData` (`:707-716`) and the other decision records, not a
message. A typed turn instead lands as `UserMessageData`, whose attribution fields are `userId` /
`name` and whose `origin` is **`AutomationOrigin`** — an *open* enum of
`["goal_continuation", "loop_fire"]` (`:639`), for "a turn CADRE's own automation composed"
(`:685-693`). And `SessionInput` itself carries `sessionId`, `userId`, `text`, `clientMsgId`,
`mentions`, `queueWhenBusy` and nothing else (`packages/protocol/src/commands.ts:247-287`; the
queue flag is at `:286`).

So "the transcript entry names the plugin" is **not** something the confirm UI can bring about, and
the design must say what it actually requires:

1. **A new `AutomationOrigin` member**, e.g. `"plugin"`, is the mechanism that fits —
   `AutomationOrigin` is an open enum precisely so a value this build does not know is carried
   through rather than rejected (`packages/protocol/src/open-enum.ts:1-30`), which is the property
   that makes adding a member safe across versions.
2. **The plugin's identity has to travel with the turn**, and today it cannot: `SessionInput` has no
   field for it. Adding one is a protocol change on the session-write path — additive, and the same
   class of change as the twenty-odd the vcs commands join (`packages/protocol/src/vcs.ts:136-140`)
   — and it is what lets the attribution reach *other viewers* and the paged history, not just the
   window that sent it. A confirm that only the sender sees is not attribution.
3. **An archive is a third thing, and (1) and (2) do not reach it.** An archive is the **vendor's
   own transcript file**, sealed and shipped as bytes (`crates/cadre-archive/src/archiver.rs:1-9`,
   reading the JSONL through `TranscriptSource`, `:124`, `:250-251`), and the client renders it by
   normalizing those bytes in the page (`packages/client/src/crypto/archive-reader.ts:378` →
   `normalizeClaudeTranscript`). CADRE's own input metadata is not in that file, so no protocol
   field can put it there. **A plugin-injected turn in an archived session is indistinguishable
   from a typed one, permanently**, and the design says so rather than implying otherwise.

   So the honest statement, until and unless somebody writes attribution into the archive path, is
   the narrow one: a plugin-injected turn is attributable **live** — in every viewer that receives
   the event, and in paged history, once (1) and (2) land — and **not** in an archive. P2 must
   either land the protocol change or say this plainly in the consent text, and either way the
   archive limitation is a named gap rather than a claim.

   **As landed (§11.3, answered): both landed**, so the statement above is now the statement of
   record rather than a choice still open. One refinement the implementation made and this section
   should carry: the *class* of the turn is the open enum (`"plugin"` is a new member of
   `AutomationOrigin`) and the **identity travels beside it in its own field**, `pluginOrigin` —
   because an open enum holding a plugin id is a string an older daemon passes through unread,
   which is exactly the property that makes an open enum safe for a *class* and useless for a
   *who*. The archive gap is now recorded in `docs/known-limitations.md` as well as here, so a
   person using the product learns it without reading a design document.

The **first** send per `(plugin, instance, session)` is confirmed in every case, including when a
standing consent would otherwise cover it (§11.2, answered), so a plugin cannot acquire a
session silently and then act in it.

**Superseded by §11.2's answer, and the difference matters.** The owner's answer moved two of this
sentence's three qualifiers: the grant keys on **`(plugin, chat)` and not on the instance** (a
frame's instance id is minted per reload, and keying on it would make a person who chose "for this
chat" answer again on every reload — so a reload does *not* re-ask), and the **bypass** suppresses
even the first confirmation, for every plugin at once. What survives is the part that was load
bearing: a **refusal never grants**, and a plugin cannot acquire a session by being refused. Read
the sentence above as the design's intent and §11.2 as the decision it became.

---

## 7. D5 — the git data the panel needs, and where it comes from

The panel in `#1063` needs: branch/worktree, commits, uncommitted changes, and best-effort issues
and PRs. What exists is a subset, and the subset is larger than it looks.

### 7.1 Already on the wire and already in the store

| wanted | where | status |
|---|---|---|
| Branch / ref | `VcsProvider::current_ref` (`crates/cadre-vcs/src/provider.rs:163`); `WorktreeInfo.ref` (`packages/protocol/src/vcs.ts:65`) | exists |
| Worktree path, `isPrimary`, `lastActivityAt` | `WorktreeInfo` (`vcs.ts:62-92`); `VcsProvider::list_worktrees` (`provider.rs:144`) | exists |
| Ahead / behind | `WorktreeStatus.ahead/behind` (`vcs.ts:56-57`), from `rev-list --left-right` (`git_provider.rs:611`, `divergence` at `:152`) | exists |
| Dirty state, changed-file count | `WorktreeStatus.state` + `.changedFiles` (`vcs.ts:54-55`) | exists |
| Changed-file list with per-file status | `VcsProvider::file_statuses` (`provider.rs:157`), `FileStatusEntry[]` (`vcs.ts:100`), streamed as `WorktreeStatusEvent` (`packages/protocol/src/events.ts:1684`) | exists |
| Merge | `VcsProvider::merge` (`provider.rs:162`), `worktree.merge`, owner-gated as a registry write (`crates/cadred/src/projects.rs:115,323`) | exists |

So a plugin reading `plugin.data.vcs.status` gets branch, worktree, ahead/behind, dirty and the file
list **today**, through the client selector layer, with **no new daemon command at all.**

### 7.2 What does not exist, and the four commands the brief expected

The brief's list was `vcs.summary`, `vcs.log`, `vcs.diff`, `vcs.show`. **Two of the four are
already being built, and the other two are not needed.** The correction is worth stating, because
it changes the size of P3:

- `vcs.summary` and `vcs.diff` **existed in flight** when this was written (`#1063`,
  `summary-git-width` worktree, uncommitted): `VcsSummaryCmd`/`VcsSummaryResult` and
  `VcsDiffCmd`/`VcsDiffResult` in `packages/protocol/src/vcs.ts:219-288`, plus `vcs.remote`
  (`:290-334`), with the reading in a new `crates/cadred/src/git_view.rs`. **Align with it; do not
  design a second spelling** — and that is what happened: they merged as **#1068**, unchanged in
  spelling, so the design's decision not to invent a second name is the reason P3 was a migration
  rather than a reconciliation. `git_view.rs` is where the reading lives today; **no `VcsProvider`
  method was added**.
- **`vcs.log` is not needed.** `VcsRepoSummary.commits` (`vcs.ts:232-234`, capped by the daemon,
  `commitsTruncated`) already carries the newest commits with full sha, short sha, subject, author
  and committer date. A plugin's "recent commits, scrolled and limited" is that field.
- **`vcs.show` is not needed.** `VcsDiffCmd.target` (`vcs.ts:250-259`) is `worktree:<path>` or
  `commit:<sha>`, and `commit:<sha>` *is* `vcs.show` — every file that commit touched, with its
  patch — with the untrusted-input validation already argued and written on that field (leading `-`
  refused, sha 7..40 hex, no NUL/newline, no climb out of the checkout).

What that leaves for P3 (§9) is not a command family but three smaller things:

1. **Un-drop `pr-link` in both Claude normalizers.** This is the cheapest first correlation and the
   only GitHub datum anywhere in the tree: the vendor's transcript carries
   `{sessionId, prNumber, prUrl, prRepository}` and CADRE **drops it** — listed under "dropped:
   metadata about a PR the session opened" in both halves of the adapter
   (`packages/adapter/src/claude-tail/normalize.ts:51,126`;
   `crates/cadre-adapter/src/claude_tail/normalize.rs:34,66`). Un-dropping it to a normalized event
   gives a session its own "opened PR #N" fact with no network call, no credential and no rate
   limit. That is the honest version of "issues and PRs — best-effort".
2. **`vcs.remote`'s PR list is the second best-effort.** In flight, and its contract is already the
   right one: `prs` is present only when `gh` is installed **and** authenticated, `unavailable` is
   "not an error — the client hides the section" (`vcs.ts:313-330`), and `github: {owner, repo}` is
   parsed from the origin remote. The plugin reads the same two fields; it does not grow a GitHub
   client.
3. **The `VcsProvider` question, answered.** `crates/cadre-vcs/src/provider.rs:133-164` is the
   provider trait, and its complete method set is `kind`, `ref_kind`, `capabilities`, `detect_root`,
   `default_ref`, `health`, `list_worktrees`, `add_worktree`, `remove_worktree`, `status`,
   `file_statuses`, `merge`, `current_ref` — no `diff`, no `log`. The in-flight work **does not add
   them**, and gives its reason in `git_view.rs`'s own header: *"`cadre-vcs` is a **provider**
   crate — worktrees, merges, detection, operations a project has — and this is a **view** of one
   session's checkout, which is a different question. When that stops mattering the file moves."*
   This design accepts that placement and names the trigger for the move: the second consumer that
   needs a diff at the *project* level rather than the session level — the Review tab
   (`components/diff/ReviewView.tsx`, `diff/reviewTarget.ts`), or a plugin asking for a diff of
   something other than a session's checkout — is when `diff` (and only then `log`) belongs on the
   trait. Until then one implementation of "run git and parse it" lives in `git_view.rs`, which is
   the property that actually matters: *"Two implementations of 'run git and parse it' is how the
   two come to disagree about a path with a space in it."*

### 7.3 Out of scope, with the reason

- **Staging, unstaging and committing.** `VcsCapabilities.stage` (`vcs.ts:13`) is a *declaration
  with no implementation* — git's `capabilities()` sets it (`git_provider.rs:207`) but the trait has
  no stage method and no `git add`/`git commit` call exists anywhere. These are writes to the
  user's repository, so they need the D4 gesture *and* the role gate `fs.*` writes take
  (collaborator+, owner-only roots, `crates/cadre-fs/src/authorizer.rs`), and they need a decision
  the panel does not force: whether CADRE stages in a worktree an agent is mid-edit in. Deferred to
  its own design.
- **Full GitHub integration** — issues, PR bodies, comments, reviews, and anything that writes to
  GitHub. There is no GitHub credential anywhere in the product (no `GITHUB_TOKEN`, no `octokit`,
  no `api.github.com`; the one real datum is the dropped `pr-link` above), and the hard question is
  not HTTP: it is **whose token**. A plugin holding the user's PAT is indistinguishable from the
  user; a plugin holding its own app identity is a different product, and there is no per-plugin
  identity anywhere in the tree (`plugin-api-data.md` §6 item 1, §7.3). Shipping a GitHub surface
  now would answer that question by accident. The broker shape that would answer it deliberately
  already exists as a precedent — a per-call credential handed to a service only where the manifest
  said `secrets: true` (`crates/cadred/src/plugins/node_service.rs:335-341`).

---

## 8. D6 — dogfooding: the git panel is the first consumer

The plugin-system research is emphatic about the order of work: *"Build consumers first, because
designing an extension API with zero real consumers is how you get extension points nobody can
use"* (`plugin-api-prior.md` §2, the 2026-08-18 correction). The consumer is the owner's own case.

**Decision: the git/session panel becomes the first consumer of this API, built as a plugin in
`AlayaGear/gear-cadre-plugins`** — not as a bundled built-in, and not as a `packages/client`
feature with a plugin-shaped seam. It ships in P3, after P1 and P2, and its existence is the
acceptance test for both.

This is deliberately the *easier* kind of dogfood. An outside author today has **no supported build
path**: plugins compile against gear-cadre `main`'s workspace packages, there is no
`@cadre/plugin-sdk`, and `engines.cadre` is the only compatibility field and nothing ties it to the
protocol version (`plugin-api-prior.md` §4). Building the first consumer in the official plugin
repository sidesteps all of it: that repo already builds against `main`, already pins a commit,
already publishes through the registry, and already has CI. So the API is proven where an author
would struggle **before** the SDK has to exist — and the SDK is then written from a real
integration rather than from a design.

**What the host must ship first, for P3 to be a move rather than a rewrite:**

1. `panelSection` and `panelView` in the client *and* in the daemon's package loader —
   `crates/cadred/src/plugins/packages.rs` matches every arm exhaustively and decides which files a
   contribution names, so a kind the loader does not know is a package it will not load. Any new
   file name also needs `PluginEntry`'s grammar and `PluginAssetPath`
   (`packages/protocol/src/plugins.ts:610`) widened, or `asset.read` refuses it.
2. The theme and locale contract (§4). A plugin section that looks foreign inside the Summary card
   is not a shipped feature.
3. `plugin.data.*` with `data:sessions` and `data:git`, the delegation rule (§6, including its
   stated limit for a `node` service and the `cadre-plugin-bridge.open` primitive), and the P3
   consumer's open path.
4. The six client kind-switches the research enumerated (`plugin-api-ui.md` §6 item 3):
   `workbench/pluginScope.ts:21-25`, `workbench/pluginFrames.ts:87-95`, `workbench/pluginPane.tsx:134`
   and `:186-193`, `workbench/pluginBridge.ts:557`, `components/pluginHeaderActions.ts:23-33` and
   `:51-60`, `workspacePages/PluginStorePage.tsx:71,1218-1227,1766-1773`, and the kind-fallback icon
   in `components/pluginIcon.tsx:70-74`.
5. The install consent text (§10.2) — a first-party consumer ships through the same install screen
   as any other package, and testing the consent is part of testing the API.

**As landed, and what the first consumer found.** The plugin shipped as `cadre.git-panel` in
`AlayaGear/gear-cadre-plugins` **#5**, with the host half registering its frame in **#1095** (the
two cannot go green alone — gear-cadre cannot install without the package, and the package cannot
build without the frame registration — so #1095 merged first and pinned the submodule to the
plugin PR's head). It is a `panelSection` on the summary card, `sizeHint: "full"`, declaring
`panel`, `data:git` and `data:sessions`, reading through `vcs.summary`, `vcs.remote` and
`sessions.events`.

The dogfood did what §8 said it was for: **it found the API's gaps by being a real consumer**, and
they are tracked on **#1103** rather than left in a PR thread. The three worth naming here, because
each is a statement about this design rather than about the plugin:

1. **A frame cannot open a URL, and — as it turned out — cannot open a view either.** The
   `cadre-plugin-bridge.open` primitive §3.1 specified was **not built**, so the first consumer
   shows every PR and issue link as copyable text and has no "click a commit, open it" path. The
   design's own reasoning for that primitive still holds and is recorded below; the *URL* case is a
   new surface #1103 proposes solving with a gestured host method rather than a wider sandbox, and
   the two are separate decisions. Either way this is now a known gap with a named shape instead of
   an unbuilt primitive that read as shipped.
2. **The frame registry's own invariant skipped the new kinds.** `pluginFrames.test.ts` counted
   only `editor` and `widget`, so the first real `panelSection` was reported as an *orphan frame* —
   "a frame nothing declares" — for a frame that was declared. Fixed in #1095; it is the kind of
   defect that only a real consumer surfaces, which is the argument for the phase order.
3. **The registry's manifest schema is deployed separately from the client and daemon that define
   it** — see §10's note. A new contribution kind or permission can ship in both and still be
   unpublishable, with the failure appearing only in a plugin repo's CI.

**And one of the design's own claims did not survive contact.** `#1095` had to count the frame
kinds in a test that the design treated as an invariant of the loader; the design said the loader
"matches every arm exhaustively", which was true of the loader and not of every check that reads
the same union. The general lesson is in §3.2's as-landed note, and it is the same one: the union
was closed on purpose, and *everything that walks it* has to be, too.

---

## 9. Phasing

### P1 — kinds and the theme/locale contract — **shipped, #1080**

**Adds.** §3 (both arms, plus whichever of §3.2's two version-skew options is taken), §3.3 (the
Summary card's section list), §4 (tokens, `tokens` message, `locale.changed`), the Rust loader
arms, `PluginBridgeOpenRequest`, and the six client kind-switches.

**Unblocks.** A package can put a sandboxed, correctly-styled, correctly-translated section inside
the Summary card and open a full-size tab in the right panel. That is "modify the panel", complete.

**Depends on.** Nothing new. The loader (`plugins/frameLoader.ts`), the sandbox
(`pluginFrames.ts:69-79`), the bridge, the pane resolver (`pluginPane.tsx:690`) and the placeholder
state machine (`pluginRestore.ts`) all ship today.

**Size.** Medium: one protocol arm ×2 plus regeneration and the Go/Rust conformance tests; the
loader's exhaustiveness arms; roughly eight client call sites, each small; two new bridge messages;
a section descriptor list in `SummaryCard.tsx`.

**Falsifiable acceptance.** A test that fails without the change, per the repo's rule: a manifest
declaring a `panelSection` on a panel the build does not draw is refused rather than silently
dropped; a frame receives `tokens` in `init` and a `tokens` message on theme change with the values
the document actually has; a frame's strings follow `locale.changed` without a reopen — which is a
test of the *defect* the current getter's doc comment names (`frame-runtime/index.ts:101-102`); a
`cadre-plugin-bridge.open` naming a `panelView` in **another** plugin, or one the identity's anchors
cannot satisfy, is refused; and a `panelView` manifest reaching a client built before the arm is
handled by whichever of §3.2's two options P1 takes — a daemon-side roster refusal that reports the
package present-but-unloadable, or a stated release-order constraint — with a test for that option.
"The Store is silently empty" is the failure both exist to prevent.

### P2 — the data API and the selector layer — **shipped, #1069 + #1082** (attribution: #1090)

**Adds.** §5 (the `plugin.data.*` family, the curated client selector layer, the daemon forward
table), §5.2 (the permission values), §6 (the delegation rule, the confirm surface, and — if the
protocol change is taken — the `AutomationOrigin` member and the `SessionInput` field), and the
consent string (§10.2).

**Unblocks.** A plugin can read a session's summary, its subagents, its machine, its vcs status,
and its events, live and paged; and — where a host-registered method exists for it — it can act on a
session with the user's knowledge, per the table in §6.1. (A `node` service is outside both promises;
that is §6.1's whole point.)

**Depends on.** P1 only as a consumer. Technically independent: the selector layer and the forward
table do not need a single new contribution kind. Sequence it second because the delegation rule
(§6) must exist before any method that types into a session is offered, and because the review in
§10.1 is one review of one data path, not two.

**Size.** Large — it is the biggest phase. The selector layer does not exist and every shape in
§5.1 is new code with a test. The forward table is small but touches routing, and `#1007` is the
precedent for getting it wrong. Add the §6.2 authorization-snapshot machinery and the §5.3
widening rule. Three things are **not** in it: `data:files` (§5.1 item 3), `task_output` (nothing
consumed it), and — **as answered**, §11.3 — the `AutomationOrigin`/`SessionInput` protocol change
§6.3 needs for live attribution, **which landed separately as #1090** rather than riding this
phase's client release, because it crosses the daemon's session-write path and has its own review
surface.

**Falsifiable acceptance.** A `plugin.data.*` call from a frame whose identity has no `machineId`
is refused; a call whose `params` carry an anchor key at all — a **matching** `machineId` as well as
a mismatched one — is refused and does not reach the daemon (§5.1 item 2); **`plugin.data.files.read`
is absent from the build entirely**, so a call to it is an unregistered method and gets the bridge's
ordinary `no handler registered` refusal (`pluginBridge.ts:707`); a confirm left pending when its
frame is torn down, when the plugin is disabled on the machine, or when the recorded authorization
tuple moves — **including an owner-to-collaborator change, which `canWrite` does not report** —
never runs its handler; an `effect: "confirm"` method does not run its handler until the confirm is
answered; a plugin calling a method it did not declare a permission for is answered today and the
spec says so (§5.3) rather than a test pretending otherwise; a refused confirm leaves no trace in
the session.

### P3 — the git data and the git plugin — **shipped, #1071 + #1095 + plugins#5; the migration is NOT done**

**Adds.** §7.2 items — the `pr-link` un-dropping in both normalizers, the plugin author-facing
reading of `vcs.remote`, and the git/session panel built in `AlayaGear/gear-cadre-plugins` (§8).

**Depends on.** P2 (the data API is how the plugin reads), and on `#1063`'s daemon work, which is
in flight today.

**Size.** Medium. `pr-link` is a small adapter change in two languages plus their tests; the plugin
itself is a frame and a manifest in another repository; the interesting work is the migration.

**Relationship to the work in flight.** `#1063` builds the built-in version, and it should — the
API does not exist yet, the owner asked for the git sections now, and a feature that waits for an
API is a feature that ships late. The plan is that it **migrates**: `components/git/GitSections.tsx`
already takes a session id and nothing from the card, already reads through `useGitView.ts`, and
already declares itself a boundary in `docs/design-system.md` ("moving the whole feature into a
plugin later … is a **move** rather than a rewrite"). When P3 lands, the card's `git` slot is filled
by the plugin section instead of the built-in component, and the built-in component is deleted. If
the migration turns out to be a rewrite, that is a finding about the API, and it belongs in P3's
review.

**As landed, the migration has not happened, and the two coexist.** The plugin shipped (`plugins#5`,
frame registered in `#1095`) and reads through the public API — which is what P3 actually proves,
and it is worth saying plainly that **that part succeeded**: the API was sufficient for the real
consumer, with the gaps #1103 lists as the exceptions rather than as the story. But the *second*
half of this phase — the built-in component deleted and the card's `git` slot filled by the plugin —
**is not done.** `SessionPanel.tsx` still passes `<GitSections sessionId=… />` into the card, the
card still renders it as a built-in section, and the plugin's section is appended **beside** it. So
a session with the plugin installed shows git twice, once from each, and disabling the plugin does
not remove the built-in one. The migration is a **remaining item**, not a shipped one; it is also
the honest answer to "did the seam hold?", because moving the component is the step that would
prove it and nobody has taken it yet. `docs/known-limitations.md` states the user-visible half of
this, since a person who turns the plugin on will otherwise wonder why there are two.

---

## 10. What must be true before shipping

1. **A security review of the new data path and the delegation rule.** The pattern is EPIC `#757`
   §3E — `docs/alpha/README.md:131` ("The independent security review in EPIC §3E is done, and its
   findings are filed"), with `docs/reviews/2026-09-25-independent-security-review.md` as the
   worked example, including its finding table format and its "Checked and found sound" /
   "Not verified" distinction. The review must cover, at minimum: the identity guard on a data
   call; the per-machine routing; the confirm surface (can a frame render, spoof, or suppress it?);
   the confirm's own payload (the text of a `sendInput` is attacker-influenced and is rendered by
   host UI); the cancellation and re-validation window §6.2 opens between the gate and the handler;
   `cadre-plugin-bridge.open` (can a frame open a surface it should not?); the root resolution
   `data:files` will depend on if it is ever scheduled (§5.1 item 3); and **the boundary §6.1 draws
   — the review should be
   asked to attack the statement "this rule binds the bridge, not a `node` service", because that
   sentence is load-bearing for the whole deferral.** `#1063`'s git reading, if it lands before P3,
   is in scope too — it is the same data path with one consumer removed.

   **Status 2026-10-01: not done, and this is the one item on this list that still blocks
   third-party reach.** Everything it must cover is now *in the tree* rather than in flight, which
   makes the review cheaper than it would have been and does not make it optional: P1, P2 and P3
   all landed ahead of it on the owner's "implement the plan as part of the goal" instruction, so
   the code being reviewed exists and is live for a first-party consumer. The delegate the
   reviewers were told to attack is §6.1's sentence, and that is still the right target.

   Two scope corrections since this was written. **`cadre-plugin-bridge.open` was never built** —
   a frame has no way to ask the host to open a view — so there is no such surface to review. The
   gap it leaves is #1103's first item, and its proposed fix (a gestured host method for an external
   URL) **is** a new surface, so it belongs in this review when it exists rather than being reviewed
   here as though it had shipped. And **`#1063`'s git reading has landed** (#1068), so it is
   unconditionally in scope rather than conditionally.
2. **The install consent text updated.** The fixed sentence is `packageConfirmPermissions`
   (`packages/client/src/i18n/catalogs/en/workspace.ts:442-443` and its `zh-CN` twin), and its own
   comment says it "is the release's whole security disclosure at this point"
   (`:429-433`). It must name the new data permissions and do three things it does not do today:
   state the delegation rule's existence — that a plugin's actions on a session go through a
   confirmation the host draws; state **its limit** — that a plugin with a `node` service runs as
   the daemon's user and is *not* covered by that confirmation (§6.1), which the current sentence's
   second clause already half-says and a reader cannot be expected to infer; and state the
   attribution rule's actual reach (§6.3) rather than implying a plugin-injected turn is labelled
   everywhere. A permission shown at install that the consent sentence does not mention is a
   disclosure that did not happen. Both locales, and both the package-add dialog and the Store's
   card.

   **Partly done, 2026-10-01.** `packageConfirmPermissions` was rewritten — in `#1082`, not in the
   docs PR — and now names the session and git data permissions, says they are not enforced, states
   the gesture rule and **its limit** for a `node` service, and states that the person can turn the
   confirmations off, which is §11.2's third consequence and the reason the sentence changed twice.

   **The third thing this item demanded is missing: attribution.** The requirement above says the
   sentence must state "the attribution rule's actual reach (§6.3) rather than implying a
   plugin-injected turn is labelled everywhere", and the shipped sentence says **nothing about
   attribution at all** — not that a turn is stamped, not that an archive loses it, not that an
   older engine loses it. A reader of the install screen therefore learns less about attribution
   than a reader of the previous version learned about nothing, because the subject is not raised.
   `docs/known-limitations.md` does cover it, which is why this is a gap in one surface rather than
   in the product's disclosure as a whole — but the install screen is the one surface the item
   names, and this stays open until it says so.
3. **The registry's integrity-only verification stated honestly.** The registry is an **integrity**
   boundary that is enforced and not an authenticity one: the digest is the whole of the trust, the
   registry computes and serves both the digest and the bytes, and **there is no package signature
   anywhere** (`plugin-api-prior.md` §5; the packages spec's "Deferred, on purpose"). That is
   tolerable while a plugin gets `network|storage|downloads`, and it is worth restating before a
   plugin gets the session data plane — because a compromised registry serving a matching digest
   pair now has a package that can read every transcript on the machine. `SECURITY.md` does not
   mention the registry or plugins today, and should.

   **Status 2026-10-01: not done.** One thing landed that a reader could mistake for the missing
   authenticity check, so it is worth naming rather than leaving to be misread: the registry gained
   **trusted publishing** (2026-09-27), the scheme PyPI and npm use, where a GitHub Actions workflow
   publishes under a namespace with the short-lived OIDC token GitHub mints for that run and
   verifies the repository, ref and workflow file it names. That is a statement about **who may
   publish** — an authorization on the write path — and says nothing about what a **consumer**
   verifies on the way in, which is still the digest alone. The daemon's own check is the digest:
   it hashes the bytes it read and refuses a mismatch (`crates/cadred/src/plugins/install.rs`).
   `SECURITY.md` still does not mention the registry or plugins.
4. **An SDK, or a documented way for an outside author to build.** There is none today
   (`plugin-api-prior.md` §4): plugins compile against gear-cadre `main`'s workspace packages, there
   is no `@cadre/plugin-sdk`, and `engines.cadre` is the only compatibility field with no tie to
   `PROTOCOL_VERSION`. An API that only `AlayaGear/gear-cadre-plugins` can build against satisfies
   the owner's ask and no one else's; D6 (§8) buys time by dogfooding inside the official repo
   first, but the SDK is a shipping requirement for "an extension API", not a nicety.
5. **The four documents that still say third-party install is disabled corrected.** They were stale
   by one day of merges and are the first thing an author reads: `docs/known-limitations.md:58`
   ("Installing third-party plugins. Only the plugins bundled with the app are available"),
   `docs/alpha/known-issues.md:26` ("no third-party plugin install … #752, #651, #667"),
   `docs/alpha/onboarding.md:93` ("Third-party plugins cannot be …"), and issue `#120`'s checklist
   (all boxes unchecked, and its first one describes the park as still in force). `#651`/`#667`
   merged 2026-09-27 and the owner reversed `#752` §3 the same day, quoted in `plugin-api-prior.md`
   §3. `CHANGELOG.md:78` is the only correct one. This is housekeeping that must precede a document
   telling people how to build plugins.

   **Corrected 2026-10-01, in a PR of its own that is not yet merged.** All three documents are
   fixed together, and the fix states the limits that remain rather than only deleting the stale
   sentence: a third-party install works; permissions are **declared and not enforced**; a plugin
   runs with the signed-in user's permissions; the gesture rule does not bind a `node` service; and
   the registry verifies a package's **integrity but not who published it**. **The `main` this
   document is read against still carries the stale sentence** until that PR merges, so a reader who
   finds `known-limitations.md:58` saying third-party install is unavailable is reading the
   pre-fix tree rather than a contradiction.

   One correction to the paragraph above, found while doing it: **`packageConfirmPermissions` was
   not changed by that PR.** The docs PR changes three documentation files; the consent sentence
   moved in **#1082**, where the gesture rule landed.

**What the implementation added to this list, and nobody had listed:** `AlayaGear/gear-cadre-plugins`
**#5** found that the **registry's manifest schema is deployed separately from the client and daemon
that define it.** The hosted registry refused `cadre.git-panel@0.1.0` because its validator predated
`panelSection` and the `panel`/`data:*` permissions — while the same package passed `cadre plugin
pack` and the daemon's loader, both reading `manifest.schema.json` from `main`. So a new contribution
kind or permission can ship in the client and the daemon and still be **unpublishable**, with the
failure surfacing only in a plugin repo's CI. Tracked on #1103; it wants either a schema-version
handshake or a deploy-ordering rule, and it is the kind of gap §10 exists to catch.

**Not required, and deliberately so:** a `PROTOCOL_VERSION` bump (§1), a signed registry (deferred in
the packages spec), and permission enforcement (the owner's deferral — stated plainly in §5.3 and in
the consent string, rather than promised).

**And one thing the consent text must not overstate.** §6.3's archive finding is a permanent
limitation of the archive format, not a P2 gap: a plugin-injected turn is not distinguishable in an
archived session, and no field added to `SessionInput` changes that, because an archive is the
vendor's own transcript bytes (`crates/cadre-archive/src/archiver.rs:1-9`). Whatever the consent
string says about attribution has to be true of the archive too.

---

## 11. Answered for the owner, on 2026-10-01

The four questions were answered by the owner on 2026-10-01, in the PR's own thread
(`#1067`). Each is **resolved**, and the answer is recorded here as a decision rather than as a
comment that a later reader has to go and find. Where an answer has a consequence the design had
not drawn, the consequence is stated.

### 11.1 How deep may a plugin read a transcript? — **answered: the paged, byte-bounded read**

**The proposed shape is what was approved:** `plugin.data.sessions.events` as a **two-source,
byte-bounded** read of a session's events (§5.1), named `live` or `history` per answer, with the
daemon's own opaque cursor and an honest `skipped` count. The owner added two conditions, and both
are consequences of the design's own number rather than new scope:

1. **Keep the redaction per method.** Absolute paths and user-typed prompts are redacted by
   default, and a method may opt out per call. The implementation inverts the default for
   `sessions.rounds`, whose entire purpose is the prompt.
2. **Keep `skipped` honest.** The 64 KiB envelope makes a large event **invisible** — a single
   transcript line reaches 1.35 MB — and a plugin must be able to tell a clamped page from a short
   session. A `skipped` that undercounts is worse than no page at all.

The narrow options the question offered (folded summary only; assistant text without prompts) were
**not** taken. Nothing about this answer licenses a bulk method: P2 stays request/response, and an
event too large for the envelope is still skipped rather than fetched.

**Three corrections to the shape above, found by reading the shipped code rather than the design.**

- **It is not a two-source read.** The method answers from **`session.history` only.** The design's
  `live`/`history` distinction — the store's ring by `seq`, the file by cursor, each named in the
  answer — **did not ship**: there is one reader, it always calls the daemon, and there is no
  `seqSpace` discriminator on the result. The *reason* the design gave for separating them is still
  the reason it is worth doing (the two spaces are not comparable as numbers), so this is an
  unbuilt half rather than a wrong one, but a consumer must not write code against a source
  selector that is not there.
- **Redaction does not cover this method.** "Keep the redaction per method" was answered and
  implemented, but it applies to the **client-sourced** projections. The events method is
  daemon-forwarded and returns the daemon's page as it comes; nothing redacts paths or prompts out
  of a transcript event on the way through. So the owner's condition 1 is honored where it was
  written and **not** honored on the largest disclosure in the design.
- **The default is opt-in, not opt-out.** Paths are redacted by default and prompts are **not** —
  `redactPrompts` is a flag a caller sets to *get* redaction, and only `sessions.rounds` inverts
  that. Reading the answer as "prompts are redacted unless asked otherwise" is backwards, and the
  shipped doc comment says so in terms.

### 11.2 How often is a gesture required — and does the rule reach a service? — **answered, in two halves**

**(a) Confirm once, plus a bypass setting.** The first gated action for a `(plugin, chat)` asks,
with an explicit second choice ("Allow for this chat") that grants a standing consent. **Separately
and at the user level, a Settings switch suppresses the confirmations entirely.** The owner named
the consequences, and all three are implemented:

- the setting is **named and explained for what it is** — *"Let plugins act without asking"*, with a
  hint that says what it covers and what it cannot;
- **attribution is still recorded when the confirm is bypassed.** The bypass skips the question,
  not the record: the turn is still stamped with the plugin's identity (§6.3), which is the whole
  reason the bypass is tolerable. **A bypass that also dropped the attribution would not have been
  the same decision**, and this sentence is where that is recorded;
- **the install screen states that a bypass is possible**, so a person learns it before installing
  rather than after (§10.2).

**(b) A `node` service: accept it, and disclose it at install.** The rule does **not** reach a
service, and §6.1 says so in as many words. The owner's answer keeps the packages spec's fixed
sentence — *"a service runs with the same access as the daemon"* — and requires the install screen
to say plainly that **the gesture rule does not bind a service**. Containment for a service stays
deferred, as the packages spec deferred it.

This is the one answer in this section that accepts a known hole rather than closing it. It is
recorded that way on purpose: the disclosure is the mitigation, and §10.1 asks the security review
to **attack the sentence** rather than take it on trust.

### 11.3 Is a plugin-injected turn worth a protocol change? — **answered: land it**

**Both halves land:** the new `AutomationOrigin` member and the `SessionInput` field, so that a
plugin-injected turn is attributable **everywhere except an archive**, which carries the vendor's
own bytes and has nowhere to record who called CADRE's plugin API.

**Three exceptions, and the headline sentence above is only true of the first case.** The answer the
owner gave was "attributed everywhere except archives" and that is what the protocol reaches; the
qualifier belongs here rather than in a footnote, because a person reading this section will
otherwise believe a claim the code does not make:

1. **An archive** — as above, and permanent. The vendor's bytes have nowhere to put it.
2. **An older engine** — the stamp rides the message, so an engine that predates the field drops it
   and records an ordinary turn. Attribution needs both ends updated. `docs/known-limitations.md`
   now records both of these, where the design only recorded the first.
3. **`host.sendImage` did not attribute its turn — fixed, and the fix is structural.** The image
   path staged its bytes and then called `sendInput` **without** the `pluginOrigin` argument that
   the text path built from the bridge's identity (`hostInstall.ts`, the two `sendInput` calls in
   the same file). So an image-send turn was unattributed whether or not a confirm was shown, and
   whether or not the bypass was on. No bundled plugin calls it today, which is why it was never
   seen. **The one-argument repair was not the one taken.** It is the *shape* that failed — the
   origin was an argument each send site had to remember, and one did not — so both senders now go
   through a single `sendPluginTurn`, which builds the origin from the bridge's own identity and is
   the only way a turn leaves that module. A third sender would have nothing to pass and nothing to
   omit, which is what stops this from recurring on the next message path. **The design's claim was
   about the protocol, and the protocol was right — the caller was what was wrong.**
4. **Four more paths lost it, and one destination is now *refused* instead.** Appendix A of the
   audit behind the image fix found the same class on four paths the design never enumerated — a
   message waiting in the send queue (`QueueEntry` carried no origin, so a plugin's wait was drawn
   under the person's name; #1110 item 1), a *refused* plugin turn handed back as a composer draft,
   where resending it would have recorded a **human** turn (#1110 item 2), `spawnTo`'s first
   message, which had no channel for an origin at all (#1110 item 4), and — found by the independent
   security review this spec's §10.1 required — the held `@`-mention turn, which built its
   `user_message` from scratch and skipped the stamp entirely (#1114). All four are fixed, and the
   daemon's three **plugin-capable** input emitters now go through one
   `automation::user_message_author`, which writes the two keys together or not at all. That is a
   funnel rather than a type-level guarantee — `automation_ops.rs` builds its own `user_message` for
   a loop's fire and does not come through it — so what it buys is that an omission is now *visible*
   at the call site rather than that it is impossible; see the helper's own doc comment.
   The fifth is **not** a loss but a refusal, and it is stated here because it narrows the owner's
   "attributed everywhere": **a plugin cannot send into a `pty` session.** This was #1110 item 3 —
   the `pty` branch parked no origin and returned before the SDK attribution — and the honest
   reading is that it *cannot* express one. A send there is a byte write into the vendor's terminal,
   so the CLI reads it as keystrokes and the turn that comes back is the vendor's own; the
   tail-derived `user_message` it would be stamped onto records only text, matched exactly, which
   for a byte write is not reliably that plugin's turn. Carrying the claim anyway was the dishonest
   option. **What is refused is plugin input *delivered into the terminal*** — an attributed command
   that names a colleague is held and logged, on a `pty` binding as much as any other, because it is
   never typed into the CLI and so has no terminal turn for the stamp to be missing from.
   The product already excluded `pty` as a plugin destination
   (`hostInstall.ts`'s `acceptsPluginInput`) — that is the *sending client's own view*, so a T1
   rebind landing after the check could have passed an attributed command into a mode that cannot
   express it. The daemon now refuses it, above both `drain_*` calls (a refusal placed below them
   would consume a pending held exchange on behalf of a send it then threw away) and before the
   turn lease, so the refusal costs the person nothing.
   **What the *plugin* is told is a separate limit, and it predates this section.** The refusal
   reaches the person; it does not reach the plugin's call, because `runtime.sendInput` answers
   `true` once the app has *dispatched* the command — the frame is acknowledged before any engine
   sees it, which is true of every `session.input` refusal and not only this one. Closing that is
   giving the plugin API a way to correlate the engine's `clientMsgId` answer back to the call that
   produced it: a host-contract change, named here so a reader does not infer a promise this
   section does not make.

   **One correction to the four above as first stated:** "a *refused* plugin turn" is the shortest
   of three ways a message fails to land, and the fix had to cover all three — the daemon refusing a
   delivered send, a transport that never carried it, and a queue a disconnect stranded. The refusal
   and transport paths share `controller.ts`'s `undelivered`; the stranded path composes its own
   notice, because one disconnect can strand a person's message and a plugin's at once and that
   notice carries both. What is shared across all three is the **sentence** (`pluginNote`) and the
   **displacement rule** (`mayDisplace`, the one `send` has always applied: a notice with no text
   must not destroy one that has it), which is the same structural answer as §11.3 item 3 for the
   same reason — a path cannot get the wording or the precedence wrong if there is one place they
   live.

   **And a limit this section has to record rather than imply.** The guarantee it describes is
   "attributed to that plugin for every viewer", and what actually holds it up is narrower than "a
   live session": it is **the events CADRE still holds**. A second viewer, a re-attach, a rebind and
   a queued wait all read our own event, so the stamp is there. Anything that rebuilds a turn from
   the **vendor's transcript** is not: an archive (already recorded), a cold rediscovery after the
   daemon has forgotten the session, and — the case worth catching, because the daemon is still
   running — **paging older history than the replay ring retains**, where `loadOlderHistory` reads
   the same vendor-backed window and normalizes the prompt with no place for either key. `session
   .history` and a rediscovered mirror both go through that normalizer. Making it survive means
   persisting our own events rather than re-deriving them; it is a change of its own and it is
   tracked rather than claimed here.

Three consequences the design had left open, now closed:

- **The archive gap is recorded in two places, not one**: in this spec (§6.3) and in
  `docs/known-limitations.md`, so it is visible to a person using the product and not only to
  someone reading the design.
- **A turn is attributed by its own field, not by the open enum.** `AutomationOrigin` gained
  `"plugin"` — it is an open enum, which is what makes adding a member safe across versions — and
  the *who* travels beside it in `pluginOrigin`, because an open enum holding a plugin id would be
  a string an older daemon passes through unread. The design proposed this split in §6.3 and it is
  what shipped.
- **A refused plugin turn is dropped, not handed back.** The `draft` slot exists to preserve the
  reader's own words, and it returns them through the human composer — whose `sendInput` passes no
  origin. A plugin's refused turn put there would therefore be resubmitted as a **human** turn:
  misattribution arrived at from the other end. The refusal now names the plugin and drops the text.
  A plugin that still wants to send calls again, and that call is a **fresh attributed turn** — not
  necessarily a fresh approval, since §6's delegation rule already lets a person grant standing
  consent for a plugin's chat, or switch the confirmations off entirely. What the retry restores is
  the attribution, which is the thing this section is about.

Option (c) — refusing plugin input into a session entirely — was **not** taken. The `sendInput`
gesture path (§6, `hostInstall.ts`) is live and attributed. **Option (c) *was* taken for one
destination**, and only for the reason above: `pty`, where there is no turn of ours to attribute.

### 11.4 Do plugin sections get an order number? — **answered: no, and the two arms stay separate**

**The conservative default is the answer:** a **host-fixed** rule — plugins after every built-in, in
install order — and no plugin-declared `order` field. A third party cannot claim the top of a host
panel; a plugin with a real need can be given an `order` later, which is an additive change to the
same arm. **`editor` and `panelView` stay separate arms** rather than merging, and §3.2's reason for
keeping them separate is the one that holds: the difference is **default input versus
plugin-supplied input**, not "file versus context" — an `editor` is already contextually bound
(`PluginPaneRef extends PluginScope`) and can stand at any of the four levels. A later reader
should know that the shipped `PluginContributionPanelView` doc comment calls `editor` "this kind's
**file-backed case**", which is the shorthand the section this spec replaced was careful to reject;
the *decision* it accompanies is unaffected, and the input distinction is the one to reason from.

---

## Rejected and deferred, on purpose

**Rejected.**

- **Plugin UI code in the host webview's origin** — a React component in the host tree, a mounted
  node, or DOM access to a host panel. The webview holds every account secret and the loopback
  token (`DESIGN.md:398`; `plugin-api-data.md` §4.4). This is `plugin-api-prior.md` §9.1 and it is
  the first entry because it is the failure mode every other decision here is shaped around.
- **Adding plugin data messages to the closed protocol unions.** A minor `PROTOCOL_VERSION` bump is
  `incompatible` and refuses every peer still on the previous version (close 4426). Plugin data
  traffic rides the bridge, namespaced (`plugin-api-prior.md` §9.2).
- **A second gate beside `scope`.** "May this plugin stand at this level" already has one answer
  (`workbench/pluginScope.ts:53-64`); a `panelSection` declares the same field rather than
  inventing a parallel rule. `plugin-api-prior.md` §9.5 is the same constraint from the data side —
  "Every call carries anchors… Data access must key on the same anchors, not on client-supplied
  paths" — and the scope model's own D2 is "declare, don't special-case".
- **Giving a frame the host's CSS, or same-origin, to solve the styling gap.** CSS custom
  properties do not cross a document boundary, and the answer is to send the *values* as data — not
  to dissolve the boundary they were chosen for. §4.
- **A per-plugin identity or a separate consent flow.** The owner's decision defers it. Note what
  is *not* deferred because of it: §6's delegation rule, which is what keeps the deferral honest.
- **Re-implementing git inside a plugin's Node service.** The git data comes from the core VCS data
  plane; a plugin consumes it through the data API. Two implementations of "run git and parse it"
  is how they come to disagree about a path with a space in it (`plugin-api-prior.md` §9.12;
  `git_view.rs`'s header says the same thing from the other side).
- **`vcs.log` and `vcs.show` as new commands.** `vcs.summary`'s capped commit list and
  `vcs.diff`'s `commit:<sha>` target already are those two things (§7.2).
- **Staging/committing and full GitHub integration.** §7.3.
- **A new `panelSection` per panel we might want.** The `panel` field is a closed enum with one
  member; a second panel is an added enum value, not an added kind.
- **A per-method `effect` classification that is optional.** An unclassified data method is refused
  at dispatch rather than defaulted, because the generic service forward
  (`pluginBridge.ts:553-566`) is an unclassified registration and would otherwise be the hole the
  rule leaks through (§6.2).
- **Claiming the gesture rule covers a `node` service.** It cannot — the service is a child process
  with the daemon user's full reach and no authorization of its own
  (`crates/cadre-plugin-ipc/src/lib.rs:55-64`). §6.1 states the limit instead, and the consent text
  says so.
- **A plugin-named path handed to `fs.readFile` for `data:files`** — including the variant where the
  *client* resolves the root first. For an owner, containment is not enforced
  (`crates/cadred/src/fs.rs:201-204, 240`), so the "root" would be the disk; and a client-side check
  cannot see a symlink on the machine's filesystem. §5.1 item 3.
- **Silently ignoring an anchor field in `params`.** A mismatch is refused, not dropped: an ignored
  anchor is how the next method forgets to check (§5.1 item 2).
- **`cadre-plugin-bridge.open` as it was written — and it was never built, so there is nothing to
  reject, only a note.** §3.1 specified a bridge→host message that lets a frame open a `panelView`
  of its own plugin, scope-checked, refusing a `contributionId` outside the calling plugin's own
  manifest. **It did not ship**, so a frame cannot open a view today: the git panel shows its PR
  links as text and has no "click a commit, open that commit" path. #1103 lists both. The §3.1
  design is recorded as **unbuilt, not as withdrawn** — a reader should not assume it exists
  because it is written here — and its own confinement reasoning (identity from the calling
  identity, `input` beside the anchors rather than among them) is what a future implementation
  should start from.

**Deferred.**

- **An external-URL open, and the panel-view open above, and whether either needs a gesture.**
  Neither is in the shipped build, and the sandbox stays `allow-scripts`, so the honest statement is
  that two host methods do not exist. **They are not the same problem, and this note deliberately
  does not decide either:**
  - An **external URL** is a new surface — a frame asking the host to hand a destination to the
    user's browser — and #1103 proposes a **gestured** method that shows the destination first,
    because the naive alternative is a wider sandbox. That shape is §6's gesture rule extended to a
    case it was not written for; whether it should be is a design decision this amendment does not
    make.
  - A **panel view of the same plugin** was never proposed as a gestured action. §3.1's message was
    a scope-checked open with no user confirmation, and §6's rule covered *typing, writing and
    sending off the machine* — opening one's own read-only tab is none of those. So the panel-view
    open does **not** inherit a gesture requirement from this document, and a future PR that adds
    one should decide that on its own merits rather than by analogy to the URL case.
- **Declarative panel sections** — closed data the host renders, the theme precedent. A better fit
  for a simple list than a frame, and cheaper (no new trust at all), but it needs its own grammar
  and its own answer for "how does a row's click reach the plugin". Add it to the same arm after
  the frame form has proven the seam (§3.1).
- **Permission enforcement** — the owner's deferral. The manifest field, the closed enum and the
  install screen are the format; enforcement is a policy change later, not a format change
  (packages spec, "Deferred, on purpose").

  **The widening rule is NOT part of this deferral, and it is not implemented.** §5.3 says in terms
  that this one "cannot wait" and that it is "not enforcement of a permission … it is the disclosure
  staying true", and P2 was scoped to include it: **the install screen is shown again — as a
  confirmation, not a prompt — whenever an incoming version's `permissions` set is not a subset of
  the installed version's**, and the plugin stays disabled until the person answers. No code does
  this. So a plugin can ship an update that adds `data:sessions` and the person is never asked,
  which is the one failure the deferral's own paragraph said would make it dishonest. **Required,
  not shipped** — it belongs on the pre-ship list above, and it is there.
- **`data:files`, and the root-bound read command it needs.** Deferred out of P2 on containment
  grounds (§5.1 item 3); the git panel does not need it, because `vcs.diff` returns patch text.
  **It shipped as declared-but-reserved**, so the permission is visible to a manifest author and
  no method consumes it.
- **`task_output`.** Listed in §5.1's forward table and never built, because nothing consumed it.
- **A sandbox for a `node` service** — the packages spec's deferred containment, and the reason
  §6.1's table has three rows instead of one. Out of scope here; it is the thing that would make
  the gesture rule mean what a reader assumes it means.
- **The SDK and a public build path** (§10.4).
- **A subscription or live-push data method, and any method returning bulk bytes.** P2 is
  request/response only; the bridge's 64 KiB envelope (`pluginBridge.ts:202`) and the transcript's
  1.35 MB worst-case line (`packages/protocol/src/history.ts:42-48`) make a push design its own
  question, not an extension of this one.
- **`panelView` replacing `editor`.** Both arms stay; they shipped as two arms (§11.4, answered),
  and `editor` is the arm that only ever gets the default input (§3.2).
- **Browser mode is an open question, not a settled exclusion.** The earlier draft of this entry
  said the daemon-sourced methods "have no answer there" because the relay-served client has no Rust
  and no loopback. The premise is wrong: a browser tab reaches a **remote daemon through the relay**
  — `MultiMachineTransport` is constructed for exactly that, with the loopback token read skipped
  where "there is no host to ask (a browser tab)" and a per-machine `clientFactory` reserved for the
  one loopback machine (`packages/client/src/store/controller.ts:4805-4837`). What a browser does
  *not* have is a local daemon, so the honest split is **local-only operations** (a loopback
  machine's `fs.*`, anything needing the local token) versus **relay-reachable operations**, which
  a browser does have. `plugin.data.*` should work in a browser for every method that is
  relay-reachable, which is most of §5.1's table; P1 and P2 must each state per-kind and per-method
  which side of that line they are on, as `plugin-api-prior.md` §9.11 requires, and P2 must add a
  test for at least one relay-reachable data method driven from the browser build.
