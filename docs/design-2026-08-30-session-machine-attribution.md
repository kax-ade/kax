# Session machine attribution (design, 2026-08-30, rev 2)

> **Rev 2 reverses rev 1's central decision.** Rev 1 proposed stamping a spawned session with the
> *creating binding's* machine id. An independent review killed it; §8 records why. The short version:
> that provenance does not survive a daemon restart, so it could not fix the very defect it targeted,
> and it broke archive routing on relay failover. The field is overloaded, and the fix is to stop
> asking one field three questions.

## §1 The defect

A session **spawned over a relay** is stored with the requesting client's `machineId`, verbatim:

```rust
// crates/cadre-daemon/src/ops.rs:311, inside SessionManager::spawn
machine_id: command.machine_id.clone(),
```

Nothing validates it. `command.machineId` is required on the wire
(`packages/protocol/src/commands.ts:44-48`) and is whatever the caller sent:

| caller | what it sends |
|---|---|
| `crates/cadre-cli/src/verbs/session_client.rs:596`, `run_wrapper.rs:468` | the literal `"cli"` |
| `packages/client/src/store/controller.ts:2887` (`spawnTo`) | `machineId ?? "local"` |
| the GUI draft panel (`DraftPanel.tsx:66` → `draftSpawn.ts:299`) | the roster row id — over a relay, that relay's per-binding id |

Discovered (mirrored) sessions are stamped differently: the daemon's own `stamped_machine_id`
(`crates/cadred/src/daemon.rs:239,652`).

**The field means two incompatible things.** Discovered row: "the daemon that owns this session".
Spawned row: "a string the client sent". The local GUI adopts the daemon's stamped id for its single
roster row (`controller.ts:2517-2528`), so a spawned row whose stamp differs lands in
`unknownSessions` and is drawn as a phantom off-roster machine
(`machine-overview.ts:213-216,230-245`) with `known: false` — "CADRE does not know what you may do on
this machine", about the box you are sitting at.

This is the mirror image of #530. That one is closed: the forwarder re-stamps the two summary
carriers per uplink (`forwarder.rs:2436`). What remains is the locally visible half.

### §1.1 It is transient, and that is a clue

A restart reconstructs these sessions from transcripts as **discovered** rows, stamped
`stamped_machine_id` — which is also what the local roster row adopts. So the local phantom
disappears on restart and returns only for sessions spawned since.

That is the whole diagnosis in one line: **local display is correct exactly when a session carries
the daemon's own identity**, and the only rows that don't are ones a client named.

## §2 The rule

> `SessionSummary.machineId` is **the daemon's own identity** — always, for spawned and discovered
> rows alike. It is a local handle, not a relay address.

Everything relay-facing is derived elsewhere, from the connection rather than from this field:

| question | answered by | status |
|---|---|---|
| which machine should a viewer *on this relay* see | the uplink's own id, re-stamped at the forwarder | **done** (#530) |
| which relay tenancy owns the archive, and which client uploads it | the session's `binding_id` | §4 |
| which machine should the *local* GUI group this under | `SessionSummary.machineId` | this change |

`ops.rs:311` becomes the daemon's stamped id instead of `command.machine_id`, making spawn symmetric
with discovery (`ops.rs:483,515`). `command.machineId` stays on the wire — it is still meaningful to
the transport, which routes a spawn to a machine — but stops becoming durable state.

### §2.1 Why this survives what rev 1 did not

The decisive property is **restart-stability**. A discovered row is stamped `stamped_machine_id`; if a
spawned row is too, then a session's stored id is the same before and after a restart, and the same
whichever relay is connected. Rev 1's per-binding stamp had neither property: reconstruct the same
session after a restart and it silently changed identity (§8, finding 5).

The arbitrariness of `stamped_machine_id` — `bindings.first()`, lexicographic — is a real wart, and
it is the one #530 already neutralised: nothing relay-facing reads it any more. Confining it to a
*local* handle is what makes its arbitrariness harmless rather than load-bearing. Changing it is out
of scope (§7).

## §3 What this does not fix, deliberately

A session created over relay A and one created on loopback are now indistinguishable by this field.
That is intentional — provenance is `binding_id`'s job (§4) — but it means this field can no longer
answer "where did this come from", and §4 must not be skipped, or archive tenancy loses its only
input.

## §4 The archive path must read `binding_id`, not `machineId`

Today five consumers read `summary.machine_id`, and four are the archive:

1. `archive.rs:404` — `owner_user_id_for(&summary.machine_id, binding_id)`: who the archive is filed under.
2. `archive.rs:406` — `workspace_id_for(...)`: which workspace. **If either returns `None`, archiving is abandoned** (`archive.rs:407-410`).
3. `archive.rs:414` — `client_for(...)`: which relay client uploads it.
4. `archive.rs:420` → `ArchiverInit.machine_id` → persisted on the relay archive row (`archive_pgstore.go:152`).
5. `durability.rs:228→263` → the `artifact` table's `machine_id` (`conversation/store.rs:184,702-715`).

And (4) is **authorization** on the relay:

- `services/api/internal/relay/archive.go:340-352` resolves the archive's machine identity from it, feeding `checkWriterLease` — F1 cross-host writer fencing.
- `archive_routes.go:896-913` — machine-scoped **key-grant** lookup, gating whether a grantee can unwrap session keys.
- `archive_routes.go:596-606` — routes `session.rotate-key` to an uplink by that id.

Under §2 the daemon's local handle must not reach any of these. Fortunately **three of them already
take `binding_id`** (`archive.rs:404,414`) — it is passed alongside as a hint today. This change
promotes it from hint to primary, and the daemon already records it per session
(`state.session_bindings`, `ops.rs:523`). For (4), the value uplinked becomes the binding's machine
id — which is what the relay needs, and what `to_registry_session` already uses (`forwarder.rs:2472`),
so the archive row and the registry row finally agree.

**A loopback-created session has `binding_id: None` and therefore no relay tenancy.** That is the
honest answer, not a gap to paper over: nothing has said which relay it belongs to. Today's code
already handles the unresolvable case by abandoning the upload (`archive.rs:407-410`). Making it
explicit is better than silently filing it under an arbitrary binding — which is what rev 1 would
have done, and what stamping `bindings.first()` into the archive would do.

### §4.1 The suspected latent bug — tested, and **refuted as stated**

Rev 1 and the first draft of rev 2 claimed a CLI spawn stores `machine_id: "cli"`, so owner and
workspace resolution fails and **archiving is silently abandoned for every CLI-spawned session**.
That was tested, and it is wrong.

`cadred` never wires archiving: `deps.archive` stays `None`
(`crates/cadred/src/daemon.rs:316-321`, deliberate — it needs a relay-authenticated `ArchiveClient`
and this crate has no credential flow), and `archive.rs:338` returns before any tenancy resolution
when there is no environment. So nothing is abandoned *because of* the machine id. Nothing is
archived at all in the shipped daemon, whatever the spawn called itself.

What is true, and is now pinned by
`the_archive_tenancy_is_resolved_from_the_name_the_client_sent`
(`crates/cadre-daemon/tests/archive.rs`): **with archiving wired**, the tenancy lookup is asked about
the client's literal. The test observes `workspace_id_for` receiving `"cli"`, and
`ArchiveCreateRequest.machine_id` carrying `"cli"` to the relay — where §4 shows it becomes the
writer-lease and key-grant identity. Only `workspace_id_for` is consulted for a spawn, because the
spawn already carries an owner.

So this is a **dormant hazard, not a live bug**: an authorization input sourced from an unvalidated
client string, invisible until somebody turns archiving on. That lowers its urgency and raises the
cost of getting §2 wrong, since §2 is what decides which id that will be. The test fails if the stamp
changes, so whoever wires archiving cannot miss it.

## §5 Durable history

Rev 1 claimed the only history was in memory. That was wrong: relay archive rows
(`archive_pgstore.go:152`) and local `artifact` rows (`conversation/store.rs:184`) persist
`machine_id`, so `"cli"`, `"local"` and sibling-relay cuids already exist on disk and on the relay.

This design adds no migration, and needs none — but the compatibility behaviour must be stated:

- **Archive/artifact rows already written keep their values.** Reads are by session id or archive id; nothing looks a session up *by* `machine_id`, so a stale value mislabels rather than hides.
- **Writer-lease and key-grant lookups** for those rows continue to resolve against whatever identity they were written with. A row written under `"cli"` matches no fence and no grant today; that is the §4.1 bug, unchanged by this design and fixed by the same work.
- **Local display** self-heals on the next daemon start, since reconstruction stamps the daemon's own id (§1.1).

### §5.1 The client-side fold stays narrow

Rev 1 proposed widening `foldSeedInto` to "any id the roster does not know, when the roster holds one
machine". Rejected — roster cardinality is not proof of a local context (§8, finding 8). Instead:

- gate on `contextKind === "local"`, which `buildChatListModel` already receives, and
- extend the alias set from `{"local"}` to `{"local", "cli"}` — the two literals the shipped code actually sends.

That covers real history without inventing an invariant. Everything else is fixed at the source by
§2, so the fold does not need to grow further. The existing guard — nothing folds with two or more
roster rows (`machine-overview.test.ts:276-283`) — is untouched.

## §6 Tests

Must change (they pin the client's claim onto a spawned summary):

- `crates/cadre-daemon/tests/lifecycle.rs:336` — asserts `machine_id == "m"` after a spawn sending `"m"`; the harness has no bindings, so the daemon's stamp is `"local"`. **The falsifying test** — red before the fix, updated with it.
- `crates/cadre-daemon/tests/archive.rs:121,220` — archive-create payload `Some("m-1")`; becomes the binding's id under §4.
- `crates/cadred/tests/live_bindings.rs:95,118` — sends and asserts `"m-live"`; if that harness binds as `m-live` the value is unchanged. Verify rather than assume.

Must **not** change — they pin attribution-by-arrival for other event types, which §2 extends rather than contradicts:

- `crates/cadre-forwarder/tests/pool.rs:334-370` — `an_attributed_event_names_the_machine_it_arrived_from_not_the_one_it_claims`
- `crates/cadre-forwarder/tests/live_relay.rs:2375`

New coverage, including the cases the review named:

1. A spawn over a binding is stored with the **daemon's** id, not the caller's claim and not the binding's.
2. **Restart stability**: a session spawned over a relay, then reconstructed after a restart, carries the same `machineId` both times. This is §2.1's whole argument and rev 1 fails it.
3. **Failover**: a session created over relay A, archived while only relay B is up, resolves tenancy from `binding_id` and either uploads via A's recorded tenancy or abandons explicitly — never uploads A's identity through B.
4. **Loopback then relay**: a session created with no binding gets no relay tenancy, and that is reported rather than guessed.
5. **Two bindings to one relay**: grant lookup and key rotation target the binding that owns the archive.
6. §4.1: an archive is actually attempted for a CLI spawn.

## §7 Out of scope

- **Changing `stamped_machine_id` itself.** Registered projects are filed by `(machineId, path)` (`crates/cadred/src/host.rs:393`) and would relocate. §2.1 argues its arbitrariness is tolerable *because* it is now local-only; a genuinely stable host id, translated per relay boundary, is the better long-term shape and a separate change (§8, finding 7).
- Restamping `project.*` payloads — that id is the daemon's by definition, which is why #530 excluded them.
- Making `command.machineId` optional on the wire. Deprecating it is a protocol change with no urgency once it is untrusted.
- **Validating `command.machineId`.** Deferred, and rev 1's proposed accept-set was too loose: it would let a command arriving over binding A claim B (§8, finding 12). If added, the check should be against *the connection's own* identity, with `"local"`/`"cli"` accepted only on loopback, and should log before it refuses.

## §8 Review triage

An independent review (Codex, `gpt-5.6-sol`) raised twelve findings against rev 1. Recorded because a
discarded finding is indistinguishable from a missed defect.

**Accepted, and they caused this rewrite:**

- **5 — restart destroys the invariant.** Decisive. A reconstructed session is a discovered row stamped `stamped_machine_id`, so rev 1's per-binding provenance evaporated on restart; rev 1's §5 asserted the opposite. Rev 2's §2.1 makes restart-stability the selection criterion.
- **9 — the field is overloaded.** Five consumers want different facts. Rev 1 audited them and still picked one stamp; rev 2 splits the responsibilities (§2's table).
- **2, 3, 6 — failover, loopback, and two bindings to one relay.** All are cases where a per-binding *stored* stamp becomes unroutable. Dissolved by moving tenancy to `binding_id` (§4) rather than by choosing a cleverer stamp.
- **10 — durable history exists.** Rev 1 was factually wrong; §5 rewritten.
- **8 — roster cardinality is not a local-context proof.** §5.1 now gates on `contextKind`.
- **12 — deferred validation was too permissive.** Recorded in §7 with the corrected accept-set.
- **7 — §2 was overstated.** Rev 1 rejected "daemon-global identity" having only disproved *this* implementation of it. Rev 2 adopts the daemon's own id and confines the wart, and names the stable-host-id shape as the better long-term answer.
- **11 — the tests that decide the architecture were missing.** Added as §6 items 2-5.

**Accepted as restatement:** 1 (ownership vs provenance) is finding 9 in different words; the split
in §2 is the response to both.

**Accepted with a caveat:** 4 — resolving a removed binding through the *live* set is a real race.
Rev 2 is less exposed, since storage no longer resolves anything at spawn time, but §4 still resolves
tenancy from `binding_id` later. The resolver must treat "binding gone" as a stated `None` rather
than fabricate an id; §6 item 3 is the test for it.

**No finding was rejected.** Rev 1 was materially wrong, and the review is the reason rev 2 exists.
