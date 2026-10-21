import type { ReactNode } from "react";
import type { Vendor } from "@cadre/protocol";
import { useT, type MessageKey } from "../i18n/index.js";
import { SelectGroup, SelectLabel, SelectSeparator } from "./ui/select.js";
import { groupModelOptions } from "./modelFamily.js";
import type { ModelOption } from "./useAvailableModels.js";

/** Each section's heading. `codex` is OpenAI's family; `other` is what the spelling does not name. */
const FAMILY_KEYS: Record<Vendor | "other", MessageKey> = {
  claude: "machine.providers.models.familyClaude",
  codex: "machine.providers.models.familyCodex",
  gemini: "machine.providers.models.familyGemini",
  other: "machine.providers.models.familyOther",
};

/** A section heading's text, for a family or the unrecognised rest. */
export function familyKey(family: Vendor | undefined): MessageKey {
  return FAMILY_KEYS[family ?? "other"];
}

/**
 * **A model menu's rows, in a section per vendor** (#1373): the engine's own models first, then each
 * other vendor's, then the unrecognised — so a proxy that serves GPT to Claude reads as exactly that,
 * and a person can see which entries are cross-vendor before they pick one. Nothing is hidden here:
 * a translating proxy runs every one of them.
 *
 * A menu whose rows are all the engine's own draws as the flat list it always was, with no heading:
 * one section titled "Claude" in a Claude menu would say nothing.
 *
 * Shared by the new-chat card and the composer, which draw their rows differently; `children`
 * renders one row.
 */
export function ModelMenuGroups({
  options,
  vendor,
  children,
}: {
  options: readonly ModelOption[];
  vendor: Vendor | undefined;
  children: (option: ModelOption) => ReactNode;
}) {
  const t = useT();
  if (vendor === undefined) return <>{options.map(children)}</>;
  const groups = groupModelOptions(options, vendor);
  if (groups.length <= 1) return <>{options.map(children)}</>;
  return (
    <>
      {groups.map((group, index) => (
        <SelectGroup key={group.family ?? "other"} data-model-family={group.family ?? "other"}>
          {index === 0 ? null : <SelectSeparator />}
          <SelectLabel>{t(familyKey(group.family))}</SelectLabel>
          {group.options.map(children)}
        </SelectGroup>
      ))}
    </>
  );
}
