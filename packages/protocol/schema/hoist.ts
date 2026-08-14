import type { Artifact } from "./emit.js";

const deepClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * Export names that are aliases of an already-named schema, mapped to the name the
 * artifact should point at. `AuthKeyRole = RedeemableRole` and
 * `RecoveryWrapPostRequest = RecoveryWrapEntry` are the same zod *instance* under two
 * export names, so the emitter's `$ref` names whichever it enumerated first — reverse
 * the export order and three unrelated $defs change which alias they cite.
 *
 * Instance identity is the only sound signal here, which is why this takes the schemas
 * rather than deriving groups from the artifact: two genuinely distinct schemas can
 * have byte-identical bodies (several do), and collapsing those would erase a
 * distinction a Go generator needs. The winner is the lexicographically smallest name
 * in the group, so the choice does not depend on enumeration order either.
 */
export const canonicalAliases = (schemas: Record<string, unknown>): Record<string, string> => {
  const winner = new Map<unknown, string>();
  for (const name of Object.keys(schemas).sort()) {
    const instance = schemas[name];
    if (!winner.has(instance)) winner.set(instance, name);
  }
  const aliases: Record<string, string> = {};
  for (const [name, instance] of Object.entries(schemas)) {
    const canonical = winner.get(instance)!;
    if (canonical !== name) aliases[name] = canonical;
  }
  return aliases;
};

/**
 * JSON with object keys sorted, so two schema bodies are compared and ordered by
 * content rather than by the key order the emitter happened to produce.
 */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, node: unknown) =>
    node !== null && typeof node === "object" && !Array.isArray(node)
      ? Object.fromEntries(
          Object.entries(node as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : node,
  );

const isDeep = (ref: unknown): ref is string =>
  typeof ref === "string" && ref.startsWith("#/$defs/") && ref.includes("/properties/");

/** Every distinct deep `$ref` pointer reachable in `defs`. */
const collectDeepRefs = (defs: Record<string, unknown>): string[] => {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (isDeep(record["$ref"])) found.add(record["$ref"]);
    for (const value of Object.values(record)) walk(value);
  };
  walk(defs);
  return [...found];
};

/** Resolve a `#/$defs/...` pointer against `defs`, or undefined if the path is gone. */
const resolve = (defs: Record<string, unknown>, pointer: string): unknown => {
  let node: unknown = defs;
  for (const part of pointer.replace(/^#\/\$defs\//, "").split("/")) {
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
};

/**
 * Follow a chain of lone-`$ref` nodes to the pointer that actually carries a body.
 * The emitter really does chain: `WriterLeaseFields/properties/fenceEpoch` is just
 * `{"$ref": "#/$defs/WriterLease/properties/fenceEpoch"}`, and treating that node as a
 * body would mint a second synthetic $def whose whole content is a ref to the first —
 * so the *number* of hoisted defs, not merely their names, would follow export order.
 * A node with siblings alongside its `$ref` is not followed: those siblings are content.
 */
const terminalPointer = (defs: Record<string, unknown>, pointer: string): string => {
  const seen = new Set<string>();
  let current = pointer;
  for (;;) {
    if (seen.has(current)) return current; // cyclic: stop rather than spin
    seen.add(current);
    const node = resolve(defs, current);
    if (node === null || typeof node !== "object" || Array.isArray(node)) return current;
    const record = node as Record<string, unknown>;
    const ref = record["$ref"];
    if (
      typeof ref !== "string" ||
      !ref.startsWith("#/$defs/") ||
      Object.keys(record).length !== 1
    ) {
      return current;
    }
    current = ref;
  }
};

/** Overwrite the node a pointer addresses. No-op if an ancestor has already gone. */
const replaceAt = (defs: Record<string, unknown>, pointer: string, value: unknown): void => {
  const parts = pointer.replace(/^#\/\$defs\//, "").split("/");
  const leaf = parts.pop()!;
  let node: unknown = defs;
  for (const part of parts) {
    if (node === null || typeof node !== "object") return;
    node = (node as Record<string, unknown>)[part];
  }
  if (node === null || typeof node !== "object") return;
  (node as Record<string, unknown>)[leaf] = value;
};

/**
 * The emitter dedupes shared zod instances by pointing at wherever it first saw
 * them, producing refs like "#/$defs/ArchiveKeyWrapPostRequest/properties/fenceEpoch".
 * That anchor depends on iteration order, so adding one export churns unrelated
 * $defs — and no Go generator can name a type from such a pointer. Replace each
 * with a stable synthetic $def named after the property it describes.
 *
 * Four properties this has to hold, none of which come for free:
 *
 *  - **The anchor is rewritten too.** Hoisting a copy and leaving the anchor inline
 *    would keep the order-dependence: reverse the export order and `ShellOpen.cols`
 *    flips between an inline body and a `$ref`. This needs no special case — an anchor
 *    exists only because something refs it, so the anchor's own path is one of the
 *    pointers discovered below and is rewritten like any other.
 *  - **Ref chains are followed to the body.** See {@link terminalPointer}.
 *  - **Names are assigned by canonical body, not discovery order.** Two distinct
 *    instances really do share the leaf name `cols` (one `exclusiveMinimum: 0`, one
 *    `minimum: 1`), so a suffix is unavoidable; handing it out in discovery order
 *    would swap `Shared_cols` and `Shared_cols_2` when the export order changes.
 *  - **Targets resolve against a pristine copy.** Rewriting mutates the very paths
 *    later pointers travel through, so resolution must not read the mutated tree.
 *
 * Pass `aliases` (see {@link canonicalAliases}) to also settle the one remaining
 * order-dependence hoisting cannot see: which of two alias names a `$ref` cites.
 */
export const hoistDeepRefs = (
  artifact: Artifact,
  aliases: Record<string, string> = {},
): Artifact => {
  const pristine = deepClone(artifact);
  const clone = deepClone(artifact);
  // Reserved before hoisting, so a synthetic name can never shadow a real export.
  // The key *set* is order-independent even though the key order is not.
  const reserved = new Set(Object.keys(pristine.$defs));
  const names = new Map<string, string>(); // [leaf, canonical body] -> $def name
  const replacement = new Map<string, string>(); // deep pointer -> the $ref to cite instead

  // A hoisted body may itself contain a deep $ref, so iterate to a fixpoint. Each
  // pass either resolves at least one pointer or stops, and the pointer set is finite.
  for (;;) {
    const pointers = collectDeepRefs(clone.$defs).filter((p) => !replacement.has(p));
    if (pointers.length === 0) break;
    const sites = pointers
      .map((pointer) => {
        const terminal = terminalPointer(pristine.$defs, pointer);
        const leaf = terminal.slice(terminal.lastIndexOf("/") + 1);
        const body = resolve(pristine.$defs, terminal);
        return { pointer, terminal, leaf, body, key: JSON.stringify([leaf, canonical(body)]) };
      })
      // Sorted so naming depends only on content, never on where the walk found it.
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.pointer < b.pointer ? -1 : 1));

    for (const site of sites) {
      // A chain that lands on a whole $def already has a stable name: cite it rather
      // than inlining a copy, which would erase a named type from the artifact.
      if (!isDeep(site.terminal)) {
        replacement.set(site.pointer, site.terminal);
        continue;
      }
      let name = names.get(site.key);
      if (name === undefined) {
        name = `Shared_${site.leaf}`;
        let suffix = 2;
        while (reserved.has(name)) name = `Shared_${site.leaf}_${suffix++}`;
        reserved.add(name);
        names.set(site.key, name);
        clone.$defs[name] = deepClone(site.body);
      }
      replacement.set(site.pointer, `#/$defs/${name}`);
    }
    for (const site of sites) {
      replaceAt(clone.$defs, site.pointer, { $ref: replacement.get(site.pointer)! });
    }
    const redirect = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(redirect);
      if (node === null || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      const ref = record["$ref"];
      if (isDeep(ref)) {
        const target = replacement.get(ref);
        if (target !== undefined) record["$ref"] = target;
      }
      for (const value of Object.values(record)) redirect(value);
    };
    redirect(clone.$defs);
  }

  // Alias canonicalisation runs last, once no deep pointer is left to travel through
  // a name this pass would rewrite.
  const canonicalise = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(canonicalise);
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const ref = record["$ref"];
    if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
      const target = aliases[ref.slice("#/$defs/".length)];
      if (target !== undefined) record["$ref"] = `#/$defs/${target}`;
    }
    for (const value of Object.values(record)) canonicalise(value);
  };
  canonicalise(clone.$defs);

  // $defs still carries the emitter's insertion order, which follows the export
  // enumeration order — so two artifacts with identical keys and identical bodies can
  // still serialise to different bytes, and a committed artifact would churn on export
  // moves after all. Sorting is what makes the guarantee hold of the file, not just of
  // the object.
  return {
    ...clone,
    $defs: Object.fromEntries(
      Object.entries(clone.$defs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
};
