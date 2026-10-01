/**
 * The Summary card's section registry.
 *
 * The card used to build its sections with hand-written JSX conditionals -- five `if`s pushing into
 * a `ReactNode[]` -- which is a list no feature can add to and no plugin can reach. This is that
 * list as data. The built-in sections are the **first entries**, so the array is what the card
 * really draws and the plugin path is exercised by real consumers rather than by a parallel one; a
 * registry with one consumer would prove nothing about the shape.
 *
 * # Why the two arms are different types
 *
 * A built-in section is a React component running in this page's tree, with hooks and the store. A
 * plugin section must not be: the webview holds every account secret and the loopback token
 * (`DESIGN.md:398`), so a plugin contributes a **sandboxed frame** in host-drawn chrome instead. The
 * union is that difference, stated once, rather than a `Component` field that a plugin section would
 * have to be refused.
 *
 * # Order
 *
 * Lower draws first, with gaps on purpose -- the bargain `TURN_SUMMARY_SECTIONS` makes, so a later
 * section can sit between two without renumbering anybody.
 *
 * A plugin section is **not** offered an order number: the host places every contributed section
 * after every built-in, ordered by plugin id. Letting a manifest claim the top of a host panel is a
 * surprising power for a third party to have for no consumer that needs it (spec §11, question 3).
 */

import type { ReactNode } from "react";
import type { MachinePluginStateMsg, PluginIconMsg, PluginPanelIdMsg, PluginScopeLevelMsg } from "@cadre/protocol";
import { contributionOffered, type InstalledPlugins } from "../../workbench/pluginScope.js";

/**
 * The Summary card's panel id, as `PluginPanelId` names it. Exported so the card and the registry
 * cannot disagree about which panel they are filling -- a section is offered for one panel by name.
 */
export const SUMMARY_PANEL_ID = "summary" as const;

/**
 * An affordance the host draws on a section's behalf, in host-owned UI.
 *
 * The owner's binding answer on gestures (2026-10-01, answer 2) is **confirm once per (plugin,
 * instance, session), plus a user-level setting that bypasses every plugin confirmation** -- so
 * anything the host draws that asks the reader for something has to be meaningful with that
 * setting on *and* off, and the bypass must not silently remove an affordance.
 *
 * This is the seam for it, named and empty until there is a consumer. It is deliberately **not** a
 * second confirm mechanism: P2 owns the confirm surface, and a section chrome button that grew its
 * own would be exactly the second one the brief warns against. What a section may do is *offer*
 * actions here, and the host renders them through the one confirm path -- which is also the only
 * way a plugin's name and the exact effect can be shown, since the frame cannot draw host UI.
 */
export interface SummarySectionAction {
  /** Stable across renders: the host keys the control on it. */
  readonly id: string;
  /** One line, in the reader's language, naming what this does. */
  readonly label: string;
  /**
   * The plugin-declared method this action asks the host to call on the plugin's behalf. Named
   * rather than a closure: a closure would be host code a plugin had chosen, which is the thing the
   * sandbox exists to prevent.
   */
  readonly method: string;
}

/**
 * One section the card draws: a built-in body the card itself rendered, or a plugin's sandboxed
 * frame.
 *
 * A built-in carries its **node**, not a component. That is the difference that keeps the list
 * stable: a `Component` field would have to be a fresh closure per render -- each one closes over
 * this panel's content -- and a fresh function is a new element *type*, so React would unmount and
 * remount the section on every store tick, discarding a "show more" that springs back shut and
 * focus lost mid-keyboard-navigation. A node is reconciled in place.
 *
 * It is also the honest shape. A built-in body is not a contribution, it is this card's own JSX,
 * and `null` is a section with nothing to say -- which is what makes the list conditional without a
 * second mechanism.
 */
export type SummarySection =
  | {
      readonly kind: "builtin";
      /** Stable, and the React key. */
      readonly id: string;
      /** Lower draws first. See the header on the gaps. */
      readonly order: number;
      /** This card's own JSX, in this page's tree with the store and hooks. Never a plugin's. */
      readonly node: ReactNode;
    }
  | {
      readonly kind: "plugin";
      readonly id: string;
      readonly order: number;
      readonly pluginId: string;
      readonly contributionId: string;
      /** The host draws the section's title row, so this is read, not chosen by the frame. */
      readonly title: string;
      readonly icon?: PluginIconMsg;
      /** `compact` lets the host collapse the section to its title row. */
      readonly sizeHint?: "compact" | "full";
      /**
       * Actions the host draws in the section's title row. Empty today: the manifest declares no
       * actions yet, so nothing fills this. See {@link SummarySectionAction}.
       */
      readonly actions?: readonly SummarySectionAction[];
      /**
       * The machine whose package holds this frame's document, once one is known. A plugin section
       * at `app` level has none, and the frame host resolves one the way the widget layer does.
       */
      readonly rosterMachineId?: string;
    };

/** Where a contributed section is placed. Every built-in precedes every one of these. */
export const PLUGIN_SECTION_ORDER = 1000;

/** The built-in order numbers, named so a new section can pick a number between two of them. */
export const SUMMARY_SECTION_ORDER = {
  plan: 10,
  /**
   * The loop, directly under the plan and above the subagents, which is the order the composer's
   * strips used to run in and for the reason recorded there: a loop is a *standing instruction to
   * the session*, the plan is the *agent's* checklist, and a reader who cannot tell them apart reads
   * a revised todo list as the goal changing. Two sections that must not be confused are adjacent
   * rather than separated.
   */
  loop: 11,
  subagents: 12,
  shells: 14,
  outputs: 20,
  /** The git sections (#1063), between the session's own work and its tools. */
  git: 30,
  /** MCP servers, last: the tools the session *has*, after everything it produced. */
  sources: 40,
} as const;

/**
 * Every plugin section offered for the Summary card, from the roster, in a stable order.
 *
 * Two rules, the ones every other entry point applies (`contributionOffered`): the plugin must be
 * installed app-wide, and -- unless the contribution is `app`-level, which no machine has a say in --
 * enabled on the machine whose roster it came from, with the panel's level at or above the
 * contribution's `min`.
 *
 * A contribution naming a panel other than this one is skipped: `panel` is a closed enum, so an
 * unknown panel is a manifest this build refuses to parse, and a known panel that is not this one is
 * simply not this list's business.
 *
 * **Ordered by install order**, which is the owner's decided rule (2026-10-01, answer 5): the
 * host fixes where a plugin's section goes rather than letting a manifest claim a position. A
 * bundled package's `installedAt` is the fixed timestamp the loader stamps it with, so this is
 * stable across boots and a person-installed package lands after the bundled ones -- which is what
 * "install order" means here. The id breaks a tie, so two packages installed in the same second
 * cannot swap places between two reads of the same roster.
 */
export function pluginSummarySections(
  plugins: readonly MachinePluginStateMsg[] | undefined,
  panel: PluginPanelIdMsg,
  level: PluginScopeLevelMsg,
  installed: InstalledPlugins,
): SummarySection[] {
  if (!plugins) return [];
  const sections: Extract<SummarySection, { kind: "plugin" }>[] = [];
  for (const plugin of plugins) {
    for (const contribution of plugin.manifest.contributions) {
      if (contribution.kind !== "panelSection" || contribution.panel !== panel) continue;
      if (!contributionOffered(plugin, contribution.id, level, installed)) continue;
      sections.push({
        kind: "plugin",
        id: `${plugin.manifest.id}:${contribution.id}`,
        order: PLUGIN_SECTION_ORDER,
        pluginId: plugin.manifest.id,
        contributionId: contribution.id,
        title: contribution.title,
        ...(contribution.icon === undefined ? {} : { icon: contribution.icon }),
        ...(contribution.sizeHint === undefined ? {} : { sizeHint: contribution.sizeHint }),
      });
    }
  }
  // Install order, with the id as a tiebreak so it is a total order. Read from the roster rather
  // than assumed from its position: the daemon orders its roster by id, which is not install order.
  const installedAt = new Map(plugins.map((plugin) => [plugin.manifest.id, plugin.installed?.installedAt ?? ""] as const));
  sections.sort((a, b) => {
    const at = installedAt.get(a.pluginId) ?? "";
    const bt = installedAt.get(b.pluginId) ?? "";
    if (at !== bt) return at < bt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return sections;
}

/** The whole list, in draw order: the built-ins the caller supplies, then every contributed section. */
export function withPluginSections(
  builtins: readonly SummarySection[],
  contributed: readonly SummarySection[],
): SummarySection[] {
  return [...builtins, ...contributed].sort((a, b) => a.order - b.order);
}
