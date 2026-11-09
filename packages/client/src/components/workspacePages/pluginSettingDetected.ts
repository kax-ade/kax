import type { PluginSettingFieldMsg } from "@cadre/protocol";

/**
 * **Values a plugin setting can start from, found on the machine** (#1384).
 *
 * The daemon reports, per setting, what it found installed (`machine.plugins.config.result`'s
 * `detected` -- today the Godot programs a `godotPath` can name). The form offers each as a choice
 * beside the box, and fills an **empty** box with the one found when there is exactly one: one
 * install is the answer, several are the person's to choose between. A value already set is never
 * replaced, and nothing is saved until the person saves.
 */
export function prefillDetected(
  fields: readonly PluginSettingFieldMsg[],
  values: Readonly<Record<string, string>>,
  detected: Readonly<Record<string, readonly string[]>> | undefined,
): { values: Record<string, string>; filled: ReadonlySet<string> } {
  const next = { ...values };
  const filled = new Set<string>();
  for (const field of fields) {
    if (field.kind !== "text") continue;
    const found = detected?.[field.key] ?? [];
    if ((next[field.key] ?? "").trim() === "" && found.length === 1) {
      next[field.key] = found[0]!;
      filled.add(field.key);
    }
  }
  return { values: next, filled };
}
