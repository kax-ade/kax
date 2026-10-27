/**
 * A plugin's Summary-card section: a sandboxed controller and optional host-rendered content.
 *
 * The host owns everything a plugin cannot be trusted to draw -- the seam, the title row and its
 * icon, the collapse control, the placeholder for a state that is not live, the frame's lifecycle --
 * and the frame supplies either its own HTML or a validated native panel document. Native documents
 * reuse the card's presentational kit. A contribution never runs code in the host page.
 *
 * # The frame is the editor frame
 *
 * The iframe, its sandbox, its identity, its bridge, its rebuild budget and its placeholder are
 * `PluginFrameController` -- the same object an editor tab uses. Nothing here re-implements any of
 * that; what it adds is *placement*. That is also why a section and a tab cannot drift apart on
 * security: there is one create-a-frame path in the client.
 *
 * # Collapse
 *
 * The collapse is the panel's, not the section's, and collapsing **tears the frame down** rather
 * than hiding it. A hidden-but-live frame keeps its `MessagePort`, which is the authority to call
 * host methods; a section the reader collapsed is one they are not looking at, so it does not keep
 * that. `sizeHint: "compact"` is what makes the control appear -- a section that asks for `full`
 * room is not collapsible, because collapsing it is the only thing "compact" changes.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown } from "lucide-react";
import type { PluginAnchors } from "@cadre/protocol";
import { truncatePluginAnchors } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useSessionState } from "../../react/context.js";
import { PluginFrameController } from "../../workbench/pluginPane.js";
import { pluginHostRuntime } from "../../plugins/hostRuntime.js";
import { onMachinePluginsChanged, machinePlugin, machineReportingPlugin } from "../../workbench/pluginRegistry.js";
import { contributionScope } from "../../workbench/pluginScope.js";
import { PluginTabPlaceholder, type PluginTabPlaceholderProps } from "../PluginTabPlaceholder.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { PluginSectionIcon } from "./summarySectionIcon.js";
import type { PluginPanelDocumentMsg } from "@cadre/protocol/plugin-panel";
import { PluginPanelContent } from "./PluginPanelContent.js";
import { Tooltip } from "../ui/tooltip.js";

/** The two things a placeholder needs, held together so one `useState` covers both. */
type PlaceholderShown = Pick<PluginTabPlaceholderProps, "state" | "target">;

export interface PluginSectionFrameProps {
  readonly pluginId: string;
  readonly contributionId: string;
  readonly title: string;
  readonly icon?: unknown;
  readonly sessionId: string;
  /** Whether the reader has this section collapsed. Owned by the card, so it survives a re-render. */
  readonly collapsed: boolean;
  /** Ask the card to flip the collapse. */
  readonly onToggle: () => void;
  /**
   * Whether the section may be collapsed at all -- `sizeHint: "compact"` in the manifest.
   *
   * A section that is not collapsible is **never collapsed**, whatever the caller's persisted
   * state says: without the control there would be no way to expand it again, so a section that
   * stayed down would be one the reader could not get back. Read here as well as at the call site
   * so the invariant holds for any caller, not just this one.
   */
  readonly collapsible: boolean;
}

/**
 * The frame host for one contributed section.
 *
 * The machine is resolved the way the widget layer resolves it for an `app`-level frame: the active
 * session's machine when its roster has the package, else any machine's roster that does. A section
 * declared at `machine` level or deeper only ever renders inside a session, so the session's own
 * machine is the answer there; the fallback exists for the `app` case, which is bound to no machine
 * but whose document is still a file somewhere.
 */
export function PluginSectionFrame({
  pluginId,
  contributionId,
  title,
  icon,
  sessionId,
  collapsed: requestedCollapsed,
  onToggle,
  collapsible,
}: PluginSectionFrameProps) {
  const collapsed = collapsible && requestedCollapsed;
  const t = useT();
  /*
    The machine comes from **this section's own session**, not from whichever chat is in front.
    A section is drawn inside one session's card, and the frame's identity carries that session --
    so the machine it is bound to has to be that session's, or a section would follow the reader to
    another chat and lose its anchors. The roster fallback is the widget layer's, for the one case
    where this is `app`-level: bound to no machine, but its document is still a file somewhere.
  */
  const sessionMachineId = useSessionState((s) => s.sessions.get(sessionId)?.machineId);
  const workspacePath = useSessionState((s) => s.sessions.get(sessionId)?.cwd);
  // The connection the anchors were resolved through, as the pane binds every other frame.
  const contextId = pluginHostRuntime()?.currentContextId?.();
  const rosterMachineId = useSyncExternalStore(
    onMachinePluginsChanged,
    () => (sessionMachineId !== undefined && machinePlugin(sessionMachineId, pluginId))
      ? sessionMachineId
      : (machineReportingPlugin(pluginId) ?? sessionMachineId),
  );

  /*
    What the contribution declares it can use, read from the roster the same way the pane reads
    every other frame's manifest. `undefined` means the registry has no answer yet, and binding the
    full anchors is the safe reading: the pane withholds the frame on its own until the roster
    arrives, so an over-deep anchor is never acted on.
  */
  const scopeMax = useSyncExternalStore(
    onMachinePluginsChanged,
    () => {
      const plugin = rosterMachineId === undefined ? undefined : machinePlugin(rosterMachineId, pluginId);
      return plugin === undefined ? undefined : contributionScope(plugin.manifest, contributionId)?.max;
    },
  );

  const host = useRef<HTMLDivElement>(null);
  const [placeholder, setPlaceholder] = useState<PlaceholderShown | undefined>();
  const [panelState, setPanelState] = useState<{ document: PluginPanelDocumentMsg; onAction: (id: string) => void } | undefined>();
  const panelDocument = panelState?.document;
  const controller = useRef<PluginFrameController | undefined>(undefined);

  useEffect(() => {
    if (collapsed || !host.current) return;
    const frames = new PluginFrameController(() => {}, {
      panel: { render: (document, onAction) => setPanelState(document === undefined ? undefined : { document, onAction: onAction ?? (() => {}) }) },
      // The section is never closed by the host, so its own close request is a no-op: there is no
      // tab to close. The placeholder still reports why a section is not showing, which is the one
      // thing a reader needs when it is blank.
      placeholder: {
        show: (state, target) => setPlaceholder({ state, target }),
        hide: () => setPlaceholder(undefined),
      },
    });
    frames.attachTo(host.current);
    controller.current = frames;
    return () => {
      frames.dispose();
      controller.current = undefined;
      setPlaceholder(undefined);
    };
  }, [collapsed]);

  useEffect(() => {
    /*
      The anchors are **truncated to the contribution's own `scope.max`**, which is the rule every
      other entry point applies (`openPlugin`'s `truncatePluginAnchors(known, minPluginLevel(level,
      scope.max))`). A section is drawn in a per-session panel, but a section that declares
      `max: "project"` wants the *checkout*, not the chat -- and binding it to the chat would tear
      it down when that chat ended, and would hand a project-scoped frame a session id it never
      asked for.
    */
    const anchors: PluginAnchors = sessionMachineId === undefined ? {} : { machineId: sessionMachineId };
    if (sessionId !== undefined) anchors.sessionId = sessionId;
    if (workspacePath !== undefined) anchors.workspacePath = workspacePath;
    const bound = scopeMax === undefined ? anchors : truncatePluginAnchors(anchors, scopeMax);
    controller.current?.setTarget({
      pluginId,
      contributionId,
      // `machineId` is the anchor the frame's identity carries and the scope fence reads; without
      // it the section is an unbound frame and the pane holds it at `machine-unknown` forever.
      // `rosterMachineId` is the *different* question of whose package holds the document.
      ...bound,
      ...(contextId === undefined ? {} : { contextId }),
      rosterMachineId,
      title,
    });
  }, [collapsed, pluginId, contributionId, sessionId, sessionMachineId, workspacePath, scopeMax, contextId, rosterMachineId, title]);

  return (
    <div
      data-summary-section={`plugin:${pluginId}:${contributionId}`}
      data-cadre-plugin-section={`${pluginId}:${contributionId}`}
      role="group"
      aria-label={title}
      className={panelDocument?.blocks.length === 0 ? "hidden" : panelDocument === undefined || collapsible ? "mx-3 border-border/60 py-1.5 [&:not(:first-of-type)]:border-t" : "contents"}
    >
      {/*
        The title row is the host's, and it is the same row a built-in section gets: `text-xs
        font-medium text-muted-foreground`, the icon at `h-3 w-3` beside it. A plugin cannot restyle
        it, which is what keeps two sections from two authors looking like two products.
      */}
      {panelDocument === undefined || collapsible ? <h3 className="flex items-baseline gap-2 py-1 pr-7 text-xs font-medium text-muted-foreground">
        <PluginSectionIcon icon={icon} />
        <span>{title}</span>
        {collapsible ? (
          <Tooltip label={collapsed ? t("summary.section.expand") : t("summary.section.collapse")} anchorClassName="ml-auto -mr-1"><button
            type="button"
            data-testid={`summary-section-toggle-${pluginId}-${contributionId}`}
            aria-expanded={!collapsed}
            aria-label={collapsed ? t("summary.section.expand") : t("summary.section.collapse")}
            onClick={onToggle}
            className={cn("flex items-center justify-center rounded-sm text-muted-foreground hover:text-foreground", HIT_TARGET_24, FOCUS_RING)}
          >
            <ChevronDown aria-hidden className={cn("h-3 w-3 transition-transform", collapsed && "-rotate-90")} />
          </button></Tooltip>
        ) : null}
      </h3> : null}
      {panelState === undefined || collapsed ? null : <PluginPanelContent document={panelState.document} namespace={`${pluginId}:${contributionId}`} onAction={panelState.onAction} />}
      {collapsed ? null : (
        <div className="relative" data-cadre-plugin-section-body="">
          {placeholder === undefined ? null : (
            <PluginTabPlaceholder
              state={placeholder.state}
              target={placeholder.target}
              title={title}
              // The host never closes a section on its own, and a section has no tab to close: the
              // placeholder's close button is for a tab. Nothing to do is the honest answer.
              onClose={() => setPlaceholder(undefined)}
            />
          )}
          <div ref={host} aria-hidden={panelDocument === undefined ? undefined : true} className={panelDocument === undefined ? "min-h-16" : "hidden"} style={{ height: "100%" }} />
        </div>
      )}
    </div>
  );
}
