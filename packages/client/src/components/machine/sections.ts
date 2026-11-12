/**
 * The machine settings sections, defined once (design 2026-09-07).
 *
 * # Why a list and not a page
 *
 * A machine setting has one door: the Machine settings dialog, for any machine (owner, 2026-10-20).
 * App settings › This machine used to be a second door for the local box, with its own copy of the
 * list; that is why the list lives in a module of its own.
 *
 * # `owner`
 *
 * Who stores what a section edits: the **daemon** (its `machine.*` commands), the **relay**
 * (Permissions, a workspace's grant on the machine), or the **gui** (View, this window's list order
 * and horizon). The dialog drops the relay-owned sections without remote workspaces.
 */

import { PROVIDERS, PROVIDER_IDS, type Vendor } from "@cadre/protocol";
import type { MessageKey } from "../../i18n/index.js";

/**
 * Which page of machine settings is open.
 *
 * `view` is the machine's own session-list order and horizon. It is here rather than only on the
 * row's context menu because the `...` that used to open that menu is gone: the menu is a
 * mouse-and-keyboard accelerator now, and this is the route a touch reader has to it.
 *
 * `node` is which Node.js the machine's daemon runs plugin services with -- a page of its own for
 * every machine, this box included, rather than a block on General that appeared only for a remote
 * one (design 2026-09-07 §D2).
 *
 * There is no `folders` any more: the machine's folders are part of `general` (design 2026-09-02),
 * which is where every caller that used to land on them lands now. Deleted rather than aliased,
 * because the route lives in memory and nothing persisted could still name the old value.
 */
export type MachineSettingsSection = "daemon" | "general" | "permissions" | "providers" | "promptEnhancement" | "computerUse" | "node" | "sandbox" | "view";

/** Who stores what a section edits. See the header for why this is what the dialog filters on. */
export type SettingOwner = "daemon" | "relay" | "gui";

export interface MachineSectionDef {
  readonly id: MachineSettingsSection;
  /**
   * A key, not a label: the list is module scope, so resolving the text here would translate it
   * once at import and pin both rails to the launch language.
   */
  readonly labelKey: MessageKey;
  readonly owner: SettingOwner;
  /** Only the desktop's own machine exposes controls for this app's local process. */
  readonly localOnly?: boolean;
}

/**
 * In the order the machine page lists them: what the machine is called and what it works on, who
 * may use it, how it signs in to each agent, what it runs plugin services with, and last what this
 * window shows of it.
 */
export const MACHINE_SECTIONS: readonly MachineSectionDef[] = [
  { id: "daemon", labelKey: "machine.settings.daemon", owner: "daemon", localOnly: true },
  { id: "sandbox", labelKey: "machine.settings.sandbox", owner: "daemon", localOnly: true },
  { id: "general", labelKey: "machine.settings.general", owner: "daemon" },
  { id: "permissions", labelKey: "machine.settings.permissions", owner: "relay" },
  { id: "node", labelKey: "machine.settings.node", owner: "daemon" },
  { id: "providers", labelKey: "machine.settings.providers", owner: "daemon" },
  // Beside Providers (#1001): it picks a model this machine's provider sign-in pays for.
  { id: "promptEnhancement", labelKey: "machine.settings.promptEnhancement", owner: "daemon" },
  // What this machine's agents may do with its screen: a capability every provider gets.
  { id: "computerUse", labelKey: "machine.settings.computerUse", owner: "daemon" },
  { id: "view", labelKey: "machine.settings.view", owner: "gui" },
];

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
