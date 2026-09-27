/**
 * Pinning, for the three things the sidebar hoists above the list: sessions, plugins and projects.
 *
 * All three are **local sidebar preferences** and none of them reaches the protocol. A pin says
 * "this reader wants this near the top of their own window"; it is not a property of the session, a
 * claim about the plugin, or something another member of a shared workspace should inherit.
 *
 * # One key shape for all three
 *
 * A pin is identified by the tuple that identifies the thing, JSON-encoded: `["m1","s7"]` rather
 * than `"m1:s7"`. Separator-joined keys were the obvious alternative and they are ambiguous the
 * moment any component can contain the separator -- a project key is `cwd:/work/cadre` and already
 * holds a colon, so `machineId + ":" + key` could be produced by two different pairs. JSON has an
 * escape for every character, so the encoding is injective by construction.
 *
 * # Why the loaders are this suspicious
 *
 * The settings document is hand-editable, is written by older builds that knew nothing of these
 * fields, and is read at boot before anything can ask the user about it. So a malformed entry must
 * degrade to **not pinned** and never throw: an unreadable preference costs a pin, where an
 * exception here costs the whole window. Each loader re-encodes the key it parsed rather than
 * trusting the stored spelling, which is what makes `["m", "s"]` and `["m","s"]` the same pin.
 */

/** The stored identity of a pinned thing: its parts, JSON-encoded. */
export function pinKey(...parts: string[]): string {
  return JSON.stringify(parts);
}

/**
 * Validate a stored pin map, keeping only entries whose key parses back to `arity` non-empty
 * strings and whose value is exactly `true`.
 *
 * `!== true` rather than falsiness: `false` is what an *unpinned* entry looks like if an older build
 * wrote one, and it must not survive as a pin. Anything else -- a number, an object, a string --
 * is a document we do not understand, and the safe reading of it is "no pin".
 */
export function loadPins(value: unknown, arity: number): Record<string, true> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const pins: Record<string, true> = {};
  for (const [key, pinned] of Object.entries(value)) {
    if (pinned !== true) continue;
    try {
      const parts: unknown = JSON.parse(key);
      if (
        Array.isArray(parts)
        && parts.length === arity
        && parts.every((part) => typeof part === "string" && part.length > 0)
      ) {
        pins[pinKey(...(parts as string[]))] = true;
      }
    } catch { /* Ignore malformed settings entries. */ }
  }
  return pins;
}

/**
 * A pinned plugin, per machine.
 *
 * Keyed on the machine as well as the plugin because a plugin is *installed on a machine* -- the
 * roster carries `MachineInfo.plugins` -- so the same id on two boxes is two installations, and a
 * machine-agnostic pin would light up a row on a machine where the plugin is not present.
 */
export function pluginPinKey(machineId: string, pluginId: string): string {
  return pinKey(machineId, pluginId);
}

export function loadPluginPins(value: unknown): Record<string, true> {
  return loadPins(value, 2);
}

/**
 * A pinned project, keyed by the entry key the chat list already uses -- a daemon project id, an
 * `org:` id, or a `cwd:` directory.
 *
 * Deliberately **not** per machine, unlike a plugin pin. One org project is checked out on several
 * machines on purpose, and a pin that had to be repeated per machine would be a worse answer to
 * "keep this project at the top" than no pin at all. The cost is that pinning a `cwd:` folder pins
 * it on every machine that happens to have the same path, which is the same fold `ProjectEntry`
 * already performs for the list itself.
 */
export function projectPinKey(entryKey: string): string {
  return pinKey(entryKey);
}

export function loadProjectPins(value: unknown): Record<string, true> {
  return loadPins(value, 1);
}
