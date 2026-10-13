# Plugin composition and agent providers

Date: 2026-10-13
Status: proposal for discussion; no implementation, commit, PR, or merge

## Decision

Add versioned extension contracts to CADRE's plugin system. A plugin can publish a contract
and declare the extension points it owns. Other plugins can contribute typed data, actions,
and native UI content at those points. The host validates and composes those contributions.

Use that foundation for two concrete families:

- A base Git plugin, extended by GitHub, GitLab, and other forge plugins.
- Agent provider plugins, registered against a provider contract owned by CADRE.

Plugins extend explicit public contracts, not each other's implementation or rendered DOM.
This is a proposal for the existing system, not a claim that these APIs already exist.

## Starting point

Native panel documents already let CADRE own layout, typography, folds, overflow, and actions.
The controller still runs in a sandboxed frame. Services currently use `node` or compiled
`daemon` runtimes; ordinary bridge calls route to the calling plugin's own service.

There is no manifest dependency graph or plugin-to-plugin extension contract today. Git's
forge reads are implemented with GitHub-specific `gh` commands in `cadred/src/git_view.rs`.
Session PR provenance includes Claude records and Codex command-completion evidence.

Agent support is deeper than a panel: `Vendor` is a closed Claude/Codex/Gemini enum. Rust
adapters, model identity rules, configuration, discovery, branding, and browser archive
normalizers all contain provider-specific choices. Renaming that enum alone would not make
providers pluggable.

## Shared foundation

### Contracts, extension points, and registration

Keep these as distinct concepts:

| Concept | Purpose | Example |
| --- | --- | --- |
| Contract | Versioned methods, events, and schemas | `cadre.git.context@1` |
| Extension point | Where an owner accepts additional behavior or content | `cadre.git.reviewRequests@1` |
| Registration | One plugin's implementation of a host-owned contract | `cadre.agentProvider@1` |

Contracts are public package artifacts with TypeScript types, Zod/JSON Schema definitions,
documentation, and compatibility fixtures. Rust/Go types derive from schema where needed.
Each names its owner, API major/minor, input/output limits, scope, and allowed effects.
Plugin package versions and contract versions are separate.
Exports must use the exporting plugin's namespace unless the host explicitly delegates a
reserved contract name. A package cannot register itself as another contract's owner.

Proposed manifest vocabulary, illustrative rather than a shipping schema:

```json
{
  "id": "cadre.github",
  "requires": { "cadre.git-panel": "^1.0.0" },
  "uses": [{ "contract": "cadre.git.context", "version": "^1.0.0" }],
  "contributions": [{
    "kind": "extension",
    "id": "cadre.github.reviews",
    "target": "cadre.git.reviewRequests",
    "version": "^1.0.0",
    "handler": "github.reviews"
  }]
}
```

`handler` resolves to an endpoint declared by that same package, not an arbitrary method or
executable. Registration adds no access by itself. A contribution must separately declare
the data/services it consumes and the permissions those calls need.

The Store resolves dependencies before installing. Missing or incompatible requirements
produce a clear blocked state. Installing a dependency does not silently enable it or accept
its permissions. Disabling Git leaves its forge extensions installed but inactive.
Dependency and contract-call cycles are refused.
An incompatible contributor is blocked independently; it does not prevent the base plugin
or other compatible contributors from operating. An owner update that would orphan enabled
contributors is identified before installation and requires an explicit upgrade decision.
Owners keep the previous contract major through a documented migration release where practical.

### Host-mediated composition

Add a contract broker rather than general direct plugin messaging. Conceptual SDK calls:

```ts
const git = await bridge.contract("cadre.git.context", "^1.0.0");
const subscription = await git.subscribe("context.changed");
bridge.handleExtension("cadre.github.reviews", async (context) => {
  return lookupReviewRequests(context);
});
```

The broker authenticates the actual plugin and live instance from its existing port or
service connection. It derives machine/project/session anchors, validates both schemas,
and checks the caller's role and each plugin's explicitly granted contract access. A callee
does not lend the caller its general authority. A read-only extension cannot invoke a write
endpoint through another plugin. Every hop retains the original caller attribution.

Broker requests carry an opaque context handle, owner-generated context revision, request
ID, deadline, and cancellation. Handles are scoped capabilities, not proof of permission;
the host revalidates their current binding and grants on every use. A revision change cancels
old work and rejects stale replies. Subscriptions are reference-counted so two views can
share a machine-side read without sharing their UI instance or action routes.
Caches include the extension's connection profile and authorization principal/grant generation;
shared raw reads are projected and reauthorized separately for each subscriber. A shared cache
must not turn one user's credentials or broader visibility into another user's access.

Define endpoint effects explicitly: `read-local`, `read-remote-credentialed`, and `write-remote`.
Host policy authorizes the originating user for that exact endpoint and selected connection
profile, then checks the callee's service grants. Sharing a machine does not automatically
share private forge access. An owner can explicitly share read-only review metadata from a
profile with specified grantees; they can then see PR state without receiving credentials.
Creating a PR with an owner's profile remains owner-only in V1. Credentialed probes/model
discovery retain their existing owner-only policy. Delegation applies to this one effect,
never to arbitrary calls made under the callee's identity.

Activation is demand-driven: the owner opens a bound extension point, the broker discovers
compatible enabled contributors, and activates their declared handlers for that context.
Machine reads and provider drivers use daemon-supervised services; they do not require a
visible iframe or an extra iframe for every forge. Frame-local handlers are available only
while their declared controller is mounted. Releasing the last subscription stops its watch;
the service's idle policy can retain a bounded cache. Receipt extractors are a separate
background subscription to eligible session execution evidence; they are active while their
plugin is enabled even without an open panel. The evidence index and extracted receipts belong
to session/history storage, so closing the Git panel does not lose session provenance.

The owner defines three useful extension modes:

| Mode | What an extension can do | Conflict rule |
| --- | --- | --- |
| Collection | Add records to an owned list | Namespaced IDs; owner merges domain duplicates |
| Decoration | Add allowed metadata, badges, or actions to an entity | Namespaced fields; base fields stay owned |
| Strategy | Implement a replaceable operation | Exactly one selected implementation per binding |

An owner explicitly permits replacement where appropriate; arbitrary replacement is not the
default. V1 uses complete bounded snapshots. It does not expose JSON patches into another
plugin's document or let one extension edit another's rows.

### UI and actions

Native UI slots use the current panel renderer, expanded only when a real consumer needs a
primitive. Slot owners decide layout, density, headings, fold behavior, and supported item
shapes. Contributors supply data, labels, allowed icons, and action references. Plugins with
custom workflows can still open their own editor panes.

Each composed action retains its contributor identity and live instance generation. A
GitHub action goes back to GitHub, a Git file action goes to Git. Callers cannot select the
action's principal. Disabled/uninstalled extensions lose their actions immediately; late
replies cannot resurrect them. Revalidate context revisions before actions with repository
effects, and keep write confirmations/role checks at the machine that performs the operation.

Failures are isolated: a failed forge lookup cannot replace working local Git rows. Each
extension reports `loading`, `ready`, `partial`, `unavailable`, or `error`, with freshness and
coverage. Empty data means none were found only when the corresponding search was complete.

## Git and forge plugins

### Ownership

| Base Git | Forge plugin |
| --- | --- |
| Repository, worktree, branch, HEAD, and remote context | Matching a remote to a forge instance/project |
| Changed files, diffs, commits, and session commit evidence | PR/MR lookup and session creation evidence |
| Existing Review navigation and local Git actions | Issues, CI/checks, review state, forge links/actions |
| One native Git group and its presentation slots | CLI/API discovery, connection profiles, authentication |

Git works fully offline and without a forge plugin. GitHub and GitLab do not fork or replace
the base UI. Forge-specific reads move out of the base daemon Git view into their packages'
services. Local Git operations stay on the Rust machine side.

### Public Git extension points

| Point | Mode | Intended use |
| --- | --- | --- |
| `cadre.git.remoteResolver@1` | Strategy, selected per remote | Identify a forge/project for an HTTPS or SSH remote |
| `cadre.git.reviewRequests@1` | Collection | PRs and MRs on the branch or created by the session |
| `cadre.git.commitDecorations@1` | Decoration | Checks, review links, verified state |
| `cadre.git.branchDecorations@1` | Decoration | Review status, checks, repository links |
| `cadre.git.actions@1` | Collection | Open/create review request, open repository, run a declared workflow |

Expose a typed `GitContext`: repository handle, machine/session association, HEAD revision,
branch, and separately identified remotes. Absolute paths are projected only when the granted
operation needs them. Context is read-only; a Git write remains a separate declared operation.

Plugins declare exact host matchers and configured instance profiles. The host evaluates these
without broadcasting private remotes to every resolver. Only the selected integration receives
a sanitized remote with credentials/userinfo removed and only the fields its contract needs.
Unknown hosts and broad matchers require explicit selection instead of automatic activation.
Resolvers return a forge-instance identity, canonical project identity, and a match explanation.
An explicit per-remote binding wins. A unique exact host match can be selected automatically.
Ambiguous matches require selection; extension install order or a plugin-chosen priority never
silently wins. Self-hosted GitLab/GitHub instances use configured host profiles, not only
`github.com`/`gitlab.com`. Different remotes can select different forge plugins simultaneously.
Bindings are daemon-owned records keyed by machine, stable repository identity, and remote
binding ID, with the credential-free normalized remote URL recorded at selection. A rename can
preserve a binding only when the same URL identifies one unambiguous remote; a URL/project
change invalidates it and needs a fresh selection. Remote names alone are never durable identity.

A shared `ReviewRequest` carries a forge instance/project/number identity, type (`pullRequest`
or `mergeRequest`), title, URL, state, head/base references, and separate provenance:
`observedOnRemote` and `createdBySession`. Unknown current state stays unknown. Deduplicate by
forge instance + project + number, never by number or branch alone. Session-created requests
remain visible after merging/closing. A changed HEAD or remote invalidates cached branch reads.

The rendered result stays one flat Git group:

```text
Git                                      refresh
  branch · repository · ahead/behind

  Commits by this chat
  ...

  Uncommitted changes
  ...

  Pull requests / Merge requests
  ...
```

Use `Pull requests` for GitHub-only results, `Merge requests` for GitLab-only results, and a
combined label when both are present. There are no new tabs, inset cards, or dividers inside
Git. Shared typography remains 12px primary content and 11px metadata. Forge badges appear
only where a mixed result needs disambiguation. Commit decorations should fit in a compact
suffix; richer checks/issues views can open an existing pane or an optional extension slot.

### Evidence independent of agent provider

Introduce a standard execution-evidence projection from live events and normalized history.
It carries the actual individual command/tool input, result/output, success verdict, stable
execution identity, and source coverage. Provider drivers and history readers normalize into
it; Git and forge plugins never branch on Claude/Codex/Gemini or parse `functions.exec` wrappers.

Git extracts commit evidence; each forge extracts its own review-creation evidence (`gh`,
`glab`, or structured creation receipts). An assistant mentioning a URL is not a creation
receipt. Combined outputs, missing pages, and failed chained commands retain uncertainty.
Reads are bounded and paged; forge extensions get only the execution projection they require,
not blanket access to session secrets or every transcript field.

Extractors publish versioned creation receipts referencing stable source execution IDs and
their coverage. The host validates the context/references and persists the receipt with the
extractor plugin, package hash, and parser version. These are attributed interpretations of
recorded evidence, not cryptographic proof of a remote side effect. Retained receipts can be
shown by base Git after a forge is disabled, without live enrichment or plugin actions.
Installing an extractor later can backfill retained history/portable execution evidence and
must report incomplete source coverage. Stage 2 migrates existing GitHub provenance into this
receipt store before withdrawing the compatibility implementation.

## Agent providers as plugins

### Provider contribution and identity

Add `agentProvider` as a contribution kind registered against `cadre.agentProvider@1`.
A provider ID identifies an integration, a driver ID identifies how it runs, and a model ID
identifies a model. A credential/endpoint profile is a separate per-machine connection.
For example, Claude's SDK, PTY, and mirror drivers belong to one Claude provider rather than
appearing as three providers in the picker.

New third-party IDs are namespaced and scoped to their owning plugin. Built-in aliases
`claude`, `codex`, and `gemini` remain readable during migration. Sessions persist the provider
ID, driver ID, binding mode, and contract/package versions. Different implementations with
similar branding do not automatically inherit each other's history or credentials.

### Provider contract

| Area | Descriptor or operation |
| --- | --- |
| Branding | Name, localized labels, packaged light/dark icon or monochrome mask, experimental marker |
| Installation | Platform availability, auto-detection/path policy, CLI and driver versions, supported/recommended ranges |
| Connection | Declarative configuration fields, secret field references, authentication methods/status |
| Models | Catalog, aliases, labels, reasoning choices, context limits, model-specific options/defaults |
| Session driver | Start, send, cancel/interrupt, stop, permission/question responses, model/options changes |
| History | Discovery, read windows, canonical thread reconstruction, resume and fork support |
| Events | Shared normalized transcript events and execution evidence; provider details in an explicit namespace |

Capabilities are explicit and can differ by driver, model, current session, and current
permission request. A minimum provider supports session start/send/stop and normalized output;
PTY, mirror, images, resume, branching, archive import, model switching, and session-wide
approval are optional. Advertised capabilities cannot override daemon role/lifecycle policy.
Static descriptions state possibilities; current machine/session replies state availability
and reasons. UI controls follow capabilities rather than `providerId === "codex"` checks.

The host owns the Providers setup page, compact auto-detect/Path choices, connection form,
version hints, model pickers, chat metadata, and working-icon animation. Descriptors supply
the content. The existing selected path remains saved even if invalid; the host presents the
driver's error. Optional provider-specific settings stay in configuration rather than expanding
the appearance/setup tutorial arbitrarily. A provider can contribute a dedicated editor for
an advanced workflow, without substituting its own standard setup controls.

Recommended CLI versions belong to the driver descriptor and its tested SDK/protocol version.
A hard unsupported range is separate from an update recommendation. Model aliases and
context-window options also move out of frontend vendor tables into the provider catalog.

### Driver execution

Use the existing Rust `AgentAdapter`/`AgentSession` operation and event boundary as the starting
contract. Preserve its distinction: operation acknowledgement is not assistant output; output
arrives on the ordered event stream. Keep lifecycle state, history sequencing, role enforcement,
approval records, and encrypted transport owned by the daemon.

First migrate bundled providers onto the registry with their current compiled Rust drivers.
Their packages own descriptors and configuration while a declared `daemon` driver maps to
a compiled registry entry. This proves the generic UI and lifecycle without rewriting working
Claude/Codex drivers. It is an intermediate step, not independently installable third-party
provider code.

Then add supervised native driver workers: platform/architecture-specific executables inside
the provider package, using versioned framed JSON-RPC over private stdio. Machine-side drivers
remain Rust; do not load third-party Rust dynamic libraries into the daemon. A shared Rust driver
SDK adapts this IPC to the current traits. An ACP driver can be a reusable implementation for
providers that use ACP, while vendor SDK/app-server drivers remain supported.

The supervisor checks the handshake and negotiated capabilities, bounds frames, enforces
deadlines and backpressure, separates stdout protocol from stderr logs, and stamps canonical
event ordering. Worker failure produces a disconnected/error session, not successful completion.
Restart requires a driver-specific recovery handshake; do not blindly replay a user message
that may already have been accepted. Updates pin existing bindings to their worker generation;
new sessions use the new package. Stop/remove an active provider only through an explicit
decision about affected sessions. Graceful shutdown remains available if ordinary operations
are revoked.
Keep immutable package generations, including companion resources and schemas, until their
live bindings release them. Pin a content hash as well as a version; replacing files in place
would otherwise defeat the worker/session version pin.
Persist that generation reference for daemon restart/recovery. Pin executables for active
bindings, not forever for every archived or dormant session. At a safe turn boundary, a newer
driver may migrate a binding only through a negotiated recovery/resume-format handshake.
Dormant sessions resume with a driver that explicitly supports their recorded format; otherwise
retain the old compatible generation or explain that a compatible driver must be installed.
Garbage-collect old packages only when no live binding or explicitly retained recovery depends
on them. Never treat an idle but still attached session as safe to discard automatically.

Native workers are trusted local programs with the OS user's authority, not iframe-sandboxed
code. Installing one must disclose executable access. Bridge/broker checks constrain CADRE
operations but do not pretend to sandbox filesystem or network syscalls. Credentials stay in
the daemon's secret storage and are passed only to the selected driver/approved endpoint;
endpoint and credential selection remain coupled. Browser frames never receive those secrets.

### History and archives

Live execution, mirrored sessions, and archive viewing are separate provider capabilities.
History readers must reconstruct the visible thread, including rewinds/DAG branches, and use
stable source identities and paging. Renaming a provider must not change durable session IDs.

New encrypted archives should contain a versioned portable CADRE transcript projection alongside
the original provider transcript. The projection is the reconstructed visible history, with
explicit revisions when that history changes, not a blind concatenation of raw events. Encrypt
both on the machine before upload. A browser can display that projection without installing or
executing the provider plugin, and no server needs to decrypt or normalize it.

Keep existing Claude/Codex raw-archive normalizers as compatibility readers. Third-party legacy
raw-only archives need an explicitly installed browser-capable reader; a native worker cannot
run in a plain browser. If that later ships, use an isolated pure Wasm reader with no IO imports
and strict memory/execution limits. Never pass archive keys to it. Third-party providers must
export the portable projection before advertising browser archive support; an unavailable reader leaves the
archive retained and clearly unavailable, never guessed through another provider's parser.

The portable archive also includes normalized execution evidence, creation receipts, stable
identities, and coverage markers under the same encryption/access policy. Without those,
provider removal would preserve readable chat text but break Git/forge provenance. Prefer the
stored projection for consistent rendering. A compatible raw reader can explicitly regenerate
a new projection revision to correct parser defects; merely installing a reader must not
silently change the history displayed. Unknown namespaced events get a bounded generic record
with the provider/plugin label, while recognized core events remain readable.

Removing a provider does not delete sessions, credentials, or archives. Recorded descriptors
and portable history retain enough information to display existing chats. Operations show a
reinstall/enable explanation. Credential deletion is a separate explicit operation.

## Compatibility and implementation sequence

| Stage | Concrete outcome |
| --- | --- |
| 1. Composition foundation | Manifest requirements, contracts, broker, revisions/action ownership, and typed native slots |
| 2. First consumer | Split GitHub into a forge plugin; preserve the current Git UI and session provenance |
| 3. Second consumer | GitLab/glab and self-hosted profiles validate that extension contracts are genuinely forge-neutral |
| 4. Provider registry | Dynamic provider descriptors/IDs/capabilities; current compiled drivers behind the contract |
| 5. Portable history | Provider-independent encrypted transcripts/evidence/receipts and explicit raw-reader compatibility |
| 6. Provider packages | Native worker IPC, driver SDK, platform packaging, lifecycle/update recovery; browser archiving requires stage 5 |

Provider ID migration touches wire schemas, durable bindings, CLI flags, machine capability
advertisements, model profiles, icon resolution, and archives. Introduce additive provider fields
and negotiate support before relying on them. A peer without registry negotiation can operate
legacy providers only. The daemon handles incompatibility rather than relying on already-shipped
clients to acquire a new fallback. New clients can still read legacy `vendor` fields. Regenerate Rust
and Go schema artifacts from Zod; never change only the TypeScript side.
Never put an unknown provider into the legacy `Vendor` enum. Where an older client cannot
represent an unsupported session, refuse the mixed-provider roster request with a compatible
error explaining the required upgrade, rather than silently hiding those sessions or emitting
a frame its decoder rejects. The negotiated new roster shape carries generic provider IDs.

For GitHub extraction, retain the existing `vcs.remote` behavior as a compatibility facade while
new clients use forge contracts. Explicitly migrate existing GitHub-enabled setups so currently
visible PRs do not disappear merely because the provider package split. Network connections and
authentication profiles remain per machine/forge instance, with server secrets unchanged.

Contract upgrades allow additive optional fields in a minor version; incompatible operations or
shapes require a new major. Negotiate versions on registration, not on the first user click.
Keep compatible contract generations available while their live sessions depend on them.

## Acceptance cases for a future implementation

- Git alone renders branch, commits, changes, and diffs entirely offline.
- GitHub adds PRs to that same flat group; GitLab adds MRs using the same native rows.
- Two remotes on different forges produce distinct correctly attributed requests; two resolvers
  claiming a self-hosted remote require an explicit choice.
- Disabling/uninstalling a forge removes its live enrichment/actions while preserving recorded
  creation receipts and local Git behavior.
- Late extension responses after a session/HEAD change cannot appear in the new context.
- A collaborator cannot acquire owner-only writes or credentials through another plugin.
- An explicitly authorized collaborator can see shared PR state without creating PRs through
  the owner's connection; unshared private forge state remains inaccessible.
- A dependency/contract mismatch yields an actionable blocked state and no partial activation.
- Claude/Codex command evidence produces the same commit/review provenance; failed or incomplete
  reads never claim a complete absence.
- Built-in provider plugins reproduce current discovery, paths, versions, auth, icons, models,
  SDK/PTY/mirror behavior, session operations, history, and resume/fork capabilities.
- An unknown third-party provider installs without a new CADRE provider enum or vendor-specific
  frontend branch; unsupported capabilities have explicit reasons.
- Worker crash/update/revocation cannot acknowledge an unsent turn or silently replay a sent one.
- Archived chats remain viewable from their encrypted portable projection after provider removal.

## Scope of this proposal

This design does not choose a universal plugin execution sandbox or replace every existing
contribution kind. It adds a narrow composition layer and a complete provider boundary, with
GitHub/GitLab and the existing providers as the consumers that validate it. No production behavior
or running desktop/daemon was changed during this design task.

## Design review

Self-reviewed, then reviewed through a fresh `claude -p` session with this proposal supplied
inline and no tools. The review evaluates the proposed contract, not tested implementation.

| Finding | Triage |
| --- | --- |
| Delegated forge credentials had no concrete effect policy | Confirmed; added explicit effect classes, per-profile sharing, and an owner-only V1 remote-write policy |
| Older clients cannot implement a new unknown-provider fallback | Confirmed; made negotiation and compatible refusal the daemon's responsibility, never unknown legacy enum values |
| Lazy extraction lost durable review provenance | Confirmed; added background extractors, retained attributed receipts, and migration/backfill coverage |
| Resolver discovery could expose all remotes and lacked binding identity | Confirmed; host evaluates declared matchers, releases a sanitized remote only to its selected resolver, and persists binding identity |
| Native providers preceded readable archives and portable history omitted evidence | Confirmed; portable archives now precede third-party driver packaging and include evidence/receipts. Rejected automatic raw-reader preference: an explicit repair revision preserves consistent history across viewers |
| Contract updates and indefinitely pinned workers could strand integrations | Confirmed; isolated incompatible contributors, added upgrade/deprecation policy, immutable generations, persisted recovery pins, and negotiated migration/garbage collection. Rejected discarding a generation merely because a session is idle: idle sessions can remain attached |
