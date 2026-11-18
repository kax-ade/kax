/** Machine settings navigation. General comes first; related controls share a labelled group. */

import { PROVIDERS, PROVIDER_IDS, type Vendor } from "@cadre/protocol";
import type { MessageKey } from "../../i18n/index.js";

/** Destinations in the machine settings dialog; list preferences live in the machine switcher. */
export type MachineSettingsSection = "daemon" | "general" | "permissions" | "providers" | "promptEnhancement" | "computerUse" | "node" | "sandbox";

/** Who stores what a section edits. Local permissions displays the sole owner without a relay. */
export type SettingOwner = "daemon" | "relay";

export interface MachineSectionDef {
  readonly id: MachineSettingsSection;
  readonly group: "basics" | "agents" | "system";
  /**
   * A key, not a label: the list is module scope, so resolving the text here would translate it
   * once at import and pin both rails to the launch language.
   */
  readonly labelKey: MessageKey;
  readonly owner: SettingOwner;
  /** Only the desktop's own machine exposes controls for this app's local process. */
  readonly localOnly?: boolean;
}

/** Machine identity and access, agent configuration, then engine and runtime controls. */
export const MACHINE_SECTIONS: readonly MachineSectionDef[] = [
  { id: "general", group: "basics", labelKey: "machine.settings.general", owner: "daemon" },
  { id: "permissions", group: "basics", labelKey: "machine.settings.permissions", owner: "relay" },
  { id: "providers", group: "agents", labelKey: "machine.settings.providers", owner: "daemon" },
  // Beside Providers (#1001): it picks a model this machine's provider sign-in pays for.
  { id: "promptEnhancement", group: "agents", labelKey: "machine.settings.promptEnhancement", owner: "daemon" },
  // What this machine's agents may do with its screen: a capability every provider gets.
  { id: "computerUse", group: "agents", labelKey: "machine.settings.computerUse", owner: "daemon" },
  { id: "daemon", group: "system", labelKey: "machine.settings.daemon", owner: "daemon", localOnly: true },
  { id: "node", group: "system", labelKey: "machine.settings.node", owner: "daemon" },
  { id: "sandbox", group: "system", labelKey: "machine.settings.sandbox", owner: "daemon", localOnly: true },
];

export const MACHINE_SECTION_GROUPS = [
  { id: "basics", labelKey: "machine.settings.groupBasics" },
  { id: "agents", labelKey: "machine.settings.groupAgents" },
  { id: "system", labelKey: "machine.settings.groupSystem" },
] as const satisfies readonly { id: MachineSectionDef["group"]; labelKey: MessageKey }[];

/** Machine settings includes the local daemon and sandbox controls when this is the local machine. */

/**
 * The agents, in the order the rail lists them — and *all three* even where a machine cannot run
 * one, for the reason `ProvidersSection` gives: configuration is exactly what somebody does before a
 * vendor has ever run here.
 */
export const PROVIDER_VENDORS: readonly Vendor[] = PROVIDER_IDS;

/**
 * Product names, spelled the same in every language. Read off the provider descriptors
 * (`@cadre/protocol`'s `PROVIDERS`), which every surface that names a provider now shares.
 */
export const VENDOR_LABELS: Record<Vendor, string> = {
  claude: PROVIDERS.claude.label,
  codex: PROVIDERS.codex.label,
  gemini: PROVIDERS.gemini.label,
};

/**
 * The agents the alpha offers but does not stand behind yet (#752): Claude and Codex are the alpha's
 * vendors, and Gemini (ACP) is drawn with an Experimental chip in the provider settings. CADRE reads
 * none of Gemini's configuration, so it can only ever report that Gemini launches, never who it is
 * signed in as (`setupSteps.ts` `READS_A_REFERENCE`); and the new-chat picker does not offer it at all
 * (`draftSpawn.ts` `DRAFT_VENDORS`).
 */
export const EXPERIMENTAL_VENDORS: ReadonlySet<Vendor> = new Set<Vendor>(
  PROVIDER_IDS.filter((vendor) => PROVIDERS[vendor].experimental),
);
