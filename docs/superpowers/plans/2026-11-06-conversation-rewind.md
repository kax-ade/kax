# G04 original-input recovery prerequisite and rewind transaction design

The existing branch operation is a non-mutating read of the source followed by a new session. A rewind must additionally stop the source, prevent its queue/automation/restart paths from continuing, recover messages for explicit resubmission, and survive a lost reply. Calling export/branch/interrupt from the page does not provide that transaction.

The next slice is intended to implement a daemon-owned, same-machine **rewind into an unsent continuation**. The original conversation is kept as the audit record and durably suspended; the continuation carries only the conversation before the selected prompt. No prompt is automatically resubmitted, and no file is restored. The interface states those semantics before confirmation. The recovery prerequisite in this PR is partial G04. Neither a user-visible rewind nor safe file restoration exists yet.

## This prerequisite

`cadre_adapter::rewind::recover_inputs` takes an already-authorized `PortableSource` and a required user-side anchor. It resolves the cut against that exact canonical transcript, keeps the selected normalized event and subsequent user events intact (including `fullText` and attribution), and joins original user media with the archive's existing rules. Codex echoes fill missing local-file bytes without duplicating deliberate repeated images. Media-only later inputs become empty-text recovered inputs, in transcript order. Tool media is excluded. Missing input media or an unplaceable media-only record refuses the whole recovery.

The original source remains unchanged. Staged paths in text remain exact references; this function does not resolve, fetch, stage or send them. The caller must authorize the transcript **and referenced local media before reading them** through the existing `read_portable_source` reader. This helper provides no new filesystem or wire entry point. Native transcripts can lack Cadre attribution, so the daemon must recover attribution from its delivery audit rather than assume an input belongs to the requesting human.

The complete recovery JSON is limited to 2 MiB, including Unicode/JSON escapes, metadata and base64 expansion. It accepts at most 101 inputs, 32 attachments per input and 200,000 visible text characters per input. Inputs are never silently truncated. Repeated blobs count once per original attachment in this payload. Preflight rejects excessive metadata before cloning it and measures the complete final JSON shape, including metadata and encoded bytes, before base64 allocation; a counting serializer enforces the exact final byte boundary. The user-media metadata needed by the join is separately bounded to 2 MiB across the source, so unusually large metadata in earlier context can also refuse recovery. Tool-media metadata and native source IDs are excluded from this projection. A future response must bound its envelope and carried seed separately.

A selected anchor must exist in the normalized transcript; media-only records omitted by that transcript cannot yet be selected as rewind points. Media-only follow-ups after a selectable prompt are recovered. The returned `Cut` is calculated before those synthetic follow-ups are inserted, so its indices still refer to `source.full.entries`. Claude's DAG reconstruction and the existing prompt/turn-count ambiguity refusals remain the canonical source of truth.

No new command, capability, daemon mutation or GUI behavior is advertised by this prerequisite. The remaining transaction below is a design, not a claim of implemented behavior.

## Planned protocol and lifecycle

1. Preview resolves a required user-side branch point against the canonical transcript, extracts that prompt and later user prompts, reads pending follow-ups, and returns a version token. The response advertises support explicitly; an older peer cannot silently implement rewind as a branch.
2. Apply requires the preview token and stable operation request ID. It rechecks permissions, source ownership/state, selected point and recoverable input bounds before mutation. A managed source only; occupied external sessions and read-only callers are refused.
3. A durable source suspension is published before waiting for rebind, awakening and accepted-delivery gates. All send/flush/restart/automation paths must observe this barrier. Stop the agent and await its event pump before claiming work stopped. Stop failures or persistence failures remain explicit.
4. The selected prompt, later sent prompts and pending follow-ups are retained in a durable recovery payload. Other humans' queued messages are never silently removed or relabelled. The original source and its event log remain available. An operation retry returns the same recovery rather than stopping again or starting another session.
5. The client saves a frozen continuation draft in the initiating workspace. Original prompt/media references and returned follow-ups are editable; sending is a separate action through deferred branch/input acceptance. A workspace change or a lost reply cannot automatically send the recovered message.
6. Native vendor plan permissions remain unchanged on the source and are preserved for the continuation. Approval bypass cannot be escalated through rewind.

## Bounds and unavailable cases

Use the existing bounded transcript reader and branch seed budget. Refuse ambiguous message anchors and recovery payloads that cannot fit the wire/persistence budget rather than truncating a user's draft. Cadre attachments are staged paths already contained in the original message; keep those exact references, and show unavailable media honestly. Native inline media requires recoverable source metadata; never silently replace it with text-only success.

Optional file restoration must remain visibly unavailable in the transaction slice. No reset, stash, restore or cleanup command is run. The prerequisite must capture per-turn file state, bind it to the working tree and HEAD, refuse unexpected dirty state/foreign commits, support reviewable restoration, and preserve both recovery data and the audit before it is connected to rewind.

## Planned transaction verification

Cover role/identity gates; old-peer refusal; selected/live/history and repeated-text anchors; busy/idle/dead sources; stop, persistence and transcript failures; rebind/awakening/delivery/queue races; automation barriers; duplicate/lost replies; recovered media and follow-ups; workspace changes; confirmation/cancel; failed and ambiguous sends; permission preservation; and restart recovery. Falsify essential barriers and explicit-send guards. Render wide/narrow browser scenarios and inspect screenshots. Self-review precedes an independent Claude review, with a fresh Codex session as fallback.
