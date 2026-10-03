/**
 * The capability record, and the check a live `system/init` is held to.
 *
 * Ported from the deleted `crates/cadre-claude-sdk/tests/live.rs` (`check_capabilities`, #255),
 * which `fe2c71c3` removed along with the only thing that ran it. The rules are that file's, and so
 * is the reasoning:
 *
 * - **`system/init` is the only place the CLI states its capabilities.** The SDK's
 *   `initializationResult()` carries none — measured 2026-10-03 against claude 2.1.280 through SDK
 *   0.3.287, credential-free: its keys are `commands`, `agents`, `models`, `account` and a dozen
 *   others, and no `capabilities`. And `system/init` is emitted only when a turn starts. So this
 *   check needs a turn; see `live.test.mjs` for why that turn is free where the drift job runs it.
 * - **Removals fail; additions warn.** The SDK's own `sdk.d.ts` calls `capabilities` an open set
 *   whose unknown values are to be ignored, so a new name is reported as a GitHub `::warning` and
 *   the run stays green. A recorded name that is no longer advertised fails, because it is the
 *   direction no offline test can see.
 * - **A build older than a capability's first sighting excuses that capability**, and nothing else
 *   does: an absent or unreadable `claude_code_version` excuses nothing.
 *
 * # The record
 *
 * `observedOn` is the oldest build this record has seen the name advertised on, as `x.y.z` — not a
 * claim about when the vendor introduced it. The first three entries and their dates are carried
 * over from `crates/cadre-adapter/src/claude/wire.rs`'s `CAPABILITIES`; the last two were first
 * seen by this record on claude 2.1.280 (2026-10-03), and what they gate has **not** been examined,
 * which is what `reliance: "unexamined"` says.
 */
export const RECORDED_CAPABILITIES = [
  { name: "interrupt_receipt_v1", observedOn: "2.1.218", reliance: "known-unused" },
  { name: "interrupt_cancel_queued_v1", observedOn: "2.1.233", reliance: "known-unused" },
  { name: "msg_lifecycle_v1", observedOn: "2.1.218", reliance: "known-unused" },
  { name: "mcp_read_resource_v1", observedOn: "2.1.280", reliance: "unexamined" },
  { name: "mcp_tool_ui_meta_v1", observedOn: "2.1.280", reliance: "unexamined" },
];

/** `x.y.z` to a comparable triple, or `undefined`. Strict: nothing is approximated into a version. */
export function versionTuple(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text));
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function older(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/**
 * Hold a `system/init` message to the record.
 *
 * Throws on a removal or on any of the three vacuous-pass shapes; returns the names advertised but
 * not recorded, for the caller to warn about.
 *
 * The three shapes it refuses, each of which would otherwise read as green:
 *
 * - **No `capabilities` array.** Checked before any per-entry reasoning, because on a build older
 *   than every entry the loop excuses them all and an absent field would sail through.
 * - **Elements that are not strings.** Filtering them would read a restructuring of the field as the
 *   removal of everything in it, which an old build then excuses.
 * - **No readable `claude_code_version`.** The version exists only to excuse; without one, every
 *   recorded capability is required.
 */
export function checkCapabilities(init, record = RECORDED_CAPABILITIES) {
  const items = init?.capabilities;
  if (!Array.isArray(items)) {
    throw new Error(
      `system/init no longer carries a \`capabilities\` array (it carries ${JSON.stringify(items)}). ` +
        "That field is the only place the CLI states what it can do, so the record cannot be checked " +
        "against anything. Find where the CLI states its capabilities now.",
    );
  }
  const advertised = items.filter((item) => typeof item === "string");
  if (advertised.length !== items.length) {
    throw new Error(
      `system/init's \`capabilities\` array holds entries that are not strings: ${JSON.stringify(items)}. ` +
        "Filtering them out would read a restructuring of the field as the removal of every capability in it.",
    );
  }
  const build = versionTuple(init?.claude_code_version);
  const missing = record
    .filter((spec) => !advertised.includes(spec.name))
    .filter((spec) => {
      const firstSeen = versionTuple(spec.observedOn);
      const excused = build !== undefined && firstSeen !== undefined && older(build, firstSeen);
      return !excused;
    })
    .map((spec) => spec.name);
  if (missing.length > 0) {
    throw new Error(
      `capabilities the record holds are no longer advertised by this build ` +
        `(${init?.claude_code_version ?? "<version absent>"}): ${JSON.stringify(missing)}. ` +
        `Advertised: ${JSON.stringify(advertised)}. ` +
        (build === undefined
          ? "The build did not state a readable version, so none could be excused as an older CLI."
          : "This build is not older than any build they were seen on, so the vendor has withdrawn them."),
    );
  }
  return advertised.filter((name) => !record.some((spec) => spec.name === name));
}
