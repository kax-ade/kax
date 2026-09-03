import { useState } from "react";
import type { Vendor } from "@cadre/protocol";
import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { GeneralSection } from "../machine/GeneralSection.js";
import { NodeRuntimeSettings } from "../settings/NodeRuntimeSettings.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { LocalFoldersSection } from "../machine/LocalFoldersSection.js";
import { ProvidersSection } from "../machine/ProvidersSection.js";
import { PermissionsSection } from "../machine/PermissionsSection.js";
import { ViewSection } from "../machine/ViewSection.js";
import type { MachineSettingsRoute, MachineSettingsSection } from "./route.js";

/**
 * Keys, not labels, and for the reason `SettingsModal` gives: the array is module scope, so
 * resolving the text here would translate it once at import and pin the rail to the launch language.
 */
const SECTIONS = [
  // First, and it carries the folders as well as the name (design 2026-09-02): "what is this
  // machine called" and "what do I work on there" are the two halves of what a machine *is*, and a
  // rail that split them put the substantive half third and left the first entry a place nobody
  // arrived at. Every caller lands here.
  { id: "general", labelKey: "machine.settings.general" },
  // Then who may use it, then how it signs in to each agent -- the order somebody setting a machine
  // up for other people reads them in. View last: it is the machine's own list order and horizon,
  // reached from here only because the row's `...` is gone.
  { id: "permissions", labelKey: "machine.settings.permissions" },
  { id: "providers", labelKey: "machine.settings.providers" },
  { id: "view", labelKey: "machine.settings.view" },
] as const satisfies readonly {
  id: MachineSettingsSection;
  labelKey: MessageKey;
}[];

/**
 * The agents, in the order the rail lists them — and *all three* even where a machine cannot run
 * one, for the reason `ProvidersSection` gives: configuration is exactly what somebody does before a
 * vendor has ever run here.
 */
const PROVIDER_VENDORS: readonly Vendor[] = ["claude", "codex", "gemini"];

/** Product names, spelled the same in every language. `SessionPanel` keeps the same map. */
const VENDOR_LABELS: Record<Vendor, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * Per-machine settings, as a page in the editor area.
 *
 * # Why it stopped being a dialog
 *
 * It was an 820x560 `Modal` opened from a gear on a machine row, sized to match `SettingsModal` so
 * the two scopes read alike. The machine row lost its `...` (design 2026-08-30), which took the gear
 * with it and left the machine's *name* as the way in - and a name is a link to a place, not a
 * button that summons a box over the conversation you were reading. So this is a workspace page:
 * same `WorkspacePageHost` frame as Search, Workspace settings and Members, with the same Escape,
 * the same close button, and the same rule that going to a conversation dismisses it.
 *
 * The app-level `SettingsModal` is still a dialog, and the family resemblance survives that: the
 * rail, the `aria-current="page"` marking and the Providers group are unchanged. What changed is
 * the frame around them, which is the part that was making a claim about the machine's importance
 * that it could not keep.
 *
 * # The route says where to *land*; the rail moves on its own
 *
 * `section` and `vendor` are local state seeded from the route, not read from it every render. The
 * alternative -- a rail click being an `openMachineSettings` with a new section -- is tempting
 * because it deletes this state, and it is wrong: it would make the rail work only while something
 * is publishing a route, so this component could not be rendered on its own. The scenario registry
 * renders it on its own seventeen times, and so does every case in `MachineSettingsPage.test.tsx`.
 * A component whose navigation only works inside one particular host is a component you cannot
 * photograph or test without standing the host up first.
 *
 * Re-seeded when a **caller** opens the page again, which is what {@link MachineSettingsRoute.nonce}
 * is for. Two of the four callers land on a section other than the rail's default, so "already open
 * on Providers, asked for Permissions" is a real sequence and the local copy has to yield to it.
 * Done during render rather than in an effect -- React's documented answer for adjusting state when
 * a prop changes -- because an effect can only correct the position *after* the render it missed has
 * been committed, so the page would paint once on the wrong section and then swap.
 *
 * The machine itself is not handled here: `WorkspacePageHost` keys this component on `machineId`, so
 * a different machine is a different mount and `useState` seeds it correctly by construction.
 */
export function MachineSettingsPage({
  route,
  fetchImpl,
  onOpenSettings,
}: {
  route: MachineSettingsRoute;
  /** A test seam, forwarded to the one section that talks to the relay over REST. */
  fetchImpl?: typeof fetch;
  /** Open the app's own settings. Forwarded to General, which links there for *this* box only. */
  onOpenSettings?: (section: "connection") => void;
}) {
  const t = useT();
  const { machineId, machineName } = route;
  const localMachineId = useLocalMachineId();
  const [section, setSection] = useState<MachineSettingsSection>(route.section);
  /**
   * Which agent's page is open under Providers.
   *
   * Kept **beside** `section` rather than folded into it, and that is what makes the read lazy *and*
   * singular: `ProvidersSection` stays at the same position in the tree while this changes, so React
   * keeps the one instance -- and with it the one `machine.providers.read` the whole group needs.
   * Encoding the vendor in `section` would remount on every rail click and ask the machine again
   * each time, which is the regression a nested rail invites. Fenced by "asks the machine once,
   * however many agent pages are visited".
   */
  const [vendor, setVendor] = useState<Vendor>(route.section === "providers" ? route.vendor ?? "claude" : "claude");
  /** The last open request this component has adopted. See the note on re-seeding above. */
  const [seen, setSeen] = useState(route.nonce);
  if (seen !== route.nonce) {
    setSeen(route.nonce);
    setSection(route.section);
    /*
      Only when the caller named one **and asked for Providers**.

      The first half is because a caller that opens Providers without saying which agent is asking
      for "wherever I was", and jumping back to Claude would undo a rail click.

      The second half is because `vendor` is the Providers group's own position, and the route can
      carry one alongside any section -- `{ section: "general", vendor: "gemini" }` is a legal
      object. Adopting it there would park a hidden selection that only appears later, when the rail
      is clicked into Providers and lands somewhere the caller never asked to be. Nothing does that
      today; this is what stops it being a latent trap rather than a documented one.
    */
    if (route.section === "providers" && route.vendor !== undefined) setVendor(route.vendor);
  }

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const providers = current.id === "providers";

  return (
    <div className="flex h-full">
      <nav
        aria-label={t("machine.settings.navAria")}
        className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2"
      >
        {/* No machine name at the top of the rail any more: the page header above says it, and it
            says it in chrome that does not scroll. The dialog needed its own copy because a `Modal`
            titles itself "Machine settings" and nothing in it named the box. */}
        {SECTIONS.map((s) =>
          /*
            **Providers is a group, not a destination.** Each agent gets its own rail entry and its
            own page, because "how does this machine sign in to Claude" and "…to Codex" are two
            settings rather than two tabs of one. A parent that were *also* clickable would have to
            invent a fourth thing to show, so the heading is a label and the three children carry
            `aria-current`.
          */
          s.id === "providers" ? (
            <div key={s.id} className="pt-1">
              <div
                id="machine-settings-providers-group"
                className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {t(s.labelKey)}
              </div>
              <div
                role="group"
                aria-labelledby="machine-settings-providers-group"
                className="flex flex-col gap-0.5"
              >
                {PROVIDER_VENDORS.map((candidate) => {
                  const here = providers && candidate === vendor;
                  return (
                    <button
                      key={candidate}
                      type="button"
                      aria-current={here ? "page" : undefined}
                      // Indented rather than badged, which is the whole of the nesting cue: seven
                      // rows at `w-44` in a full-width page leave the rail well short of scrolling,
                      // so the structure can be spatial rather than a disclosure.
                      className={cn(
                        "w-full rounded-md py-1 pl-5 pr-2 text-left text-xs",
                        here ? "bg-background font-medium" : "hover:bg-background/60",
                      )}
                      onClick={() => {
                        setSection("providers");
                        setVendor(candidate);
                      }}
                    >
                      {VENDOR_LABELS[candidate]}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <button
              key={s.id}
              type="button"
              aria-current={s.id === current.id ? "page" : undefined}
              // `bg-background` for the selected row, like `SettingsModal`: this column is
              // itself `bg-accent`, so accent on accent would make the selection invisible.
              className={cn(
                "w-full rounded-md px-2 py-1 text-left text-xs",
                s.id === current.id ? "bg-background font-medium" : "hover:bg-background/60",
              )}
              onClick={() => setSection(s.id)}
            >
              {t(s.labelKey)}
            </button>
          ),
        )}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 px-4 py-2">
          {/*
            No way back in here any more. `WorkspacePageHost` puts one `<` on the left of the page
            header and points it at `returnTo` when a caller supplied one, so a second control in the
            body would be two backs on one page - and the one further from the corner a reader looks
            in. `route.returnTo` is still what decides where it goes; it is just read one level up.
          */}
          {/* A breadcrumb on the provider pages, because "Claude" alone would not say which of
              the three settings scopes this page is. */}
          <span className="min-w-0 truncate text-sm font-medium">
            {providers
              ? t("machine.settings.providerCrumb", { vendor: VENDOR_LABELS[vendor] })
              : t(current.labelKey)}
          </span>
        </div>
        <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
          {/*
            Always cheap to mount: both halves read state this window already holds -- the roster,
            the project list, the chat-list model -- and send no command, unlike the two lazy
            sections below.
          */}
          {current.id === "general" ? (
            <div className="flex flex-col gap-6">
              <GeneralSection machineId={machineId} machineName={machineName} onOpenSettings={onOpenSettings} />
              {/*
                The folders, under the name: two components on one page rather than one component,
                because the rename logic and the registration pipeline are each long enough to want
                their own file, and the page is the thing that decided they belong on one screen.
              */}
              <LocalFoldersSection machineId={machineId} machineName={machineName} />
              {/*
                Which Node that machine's daemon runs plugin services with. For a *remote* machine
                only: this box's lives in Settings › Connection, which the General section already
                points at, and two copies of one setting on one screen would be the pair a reader
                edits in the wrong place.
              */}
              {machineId !== localMachineId ? <NodeRuntimeSettings machineId={machineId} /> : null}
            </div>
          ) : null}
          {current.id === "view" ? <ViewSection machineId={machineId} machineName={machineName} /> : null}
          {/*
            Mounted only while one of its pages is current, which is what makes its read lazy: the
            section fires `machine.providers.read` on mount, and rendering both sections would send
            that command to every machine whose settings anybody ever opened.

            **One element for all three agents, not one per rail entry.** Only `vendor` changes as
            the rail moves inside the group, so React reconciles rather than remounts and the read
            happens once for the whole group -- which is what the tab strip this replaced gave for
            free and a page-per-agent would otherwise have thrown away. The host keys this component
            on the machine alone for the same reason; see its note.
          */}
          {providers ? (
            <ProvidersSection machineId={machineId} machineName={machineName} vendor={vendor} />
          ) : null}
          {/* Lazy for the same reason: this one reads the relay on mount, and an always-mounted
              copy would ask about every machine whose settings anybody ever opened. */}
          {current.id === "permissions" ? (
            <PermissionsSection machineId={machineId} machineName={machineName} fetchImpl={fetchImpl} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
