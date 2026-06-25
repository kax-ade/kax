import { useEffect, useState } from "react";
import type { IDockviewPanelProps, DockviewApi } from "dockview";
import { SessionPanel } from "../components/SessionPanel.js";
import { EditorPanel } from "../components/EditorPanel.js";
import type { FileSystem } from "../fs/types.js";
import { usePlatform } from "../platform/context.js";
import { useSessionState } from "../react/context.js";
import { effectiveMode } from "../theme/bootstrap.js";
import type { DockHost, DockPanelRef } from "./host.js";

function FilePanelBody({ sessionId, path, onDirty }: { sessionId: string; path: string; onDirty: (d: boolean) => void }) {
  const platform = usePlatform();
  const session = useSessionState((s) => s.sessions.get(sessionId));
  const themeMode = useSessionState((s) => s.themeMode);
  const prefersDark = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)").matches : false;
  const mode = effectiveMode(themeMode, prefersDark);
  const cwd = session?.cwd;
  const [fs, setFs] = useState<FileSystem | null>(null);
  useEffect(() => {
    let alive = true;
    setFs(null);
    if (!cwd) return () => { alive = false; };
    platform.createLocalFileSystem(cwd)
      .then((next) => { if (alive) setFs(next); })
      .catch(() => { if (alive) setFs(null); });
    return () => { alive = false; };
  }, [platform, cwd]);
  if (!session || !fs) return <div className="p-3 text-sm text-muted-foreground">Session unavailable.</div>;
  return <EditorPanel fs={fs} path={path} mode={mode} onDirtyChange={onDirty} />;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const dockComponents: Record<string, React.FunctionComponent<IDockviewPanelProps<any>>> = {
  session: (props: IDockviewPanelProps<{ sessionId: string }>) => <SessionPanel sessionId={props.params.sessionId} />,
  file: (props: IDockviewPanelProps<{ sessionId: string; path: string }>) => (
    <FilePanelBody
      sessionId={props.params.sessionId}
      path={props.params.path}
      onDirty={(d) => props.api.updateParameters({ ...props.params, dirty: d })}
    />
  ),
};

export function dockviewHost(api: DockviewApi): DockHost {
  const wrap = (id: string): DockPanelRef | undefined => {
    const p = api.getPanel(id);
    if (!p) return undefined;
    return {
      id,
      params: (p.params ?? {}) as Record<string, unknown>,
      setActive: () => p.api.setActive(),
      update: (params) => p.api.updateParameters(params),
      setTitle: (title) => p.api.setTitle(title),
    };
  };
  return {
    addPanel: ({ id, component, params, title, position }) => {
      type Pos = Parameters<DockviewApi["addPanel"]>[0]["position"];
      let pos: Pos | undefined;
      if (position) {
        if (position.referenceGroup) {
          pos = { referenceGroup: position.referenceGroup, ...(position.direction ? { direction: position.direction } : {}) };
        } else if (position.referencePanel) {
          pos = { referencePanel: position.referencePanel, ...(position.direction ? { direction: position.direction } : {}) };
        } else if (position.direction && position.direction !== "within") {
          // "within" is only valid alongside a reference; bare "within" is a no-op.
          pos = { direction: position.direction };
        }
      }
      api.addPanel({
        id,
        component,
        ...(title ? { title } : {}),
        params,
        ...(pos ? { position: pos } : {}),
      });
      return wrap(id)!;
    },
    removePanel: (id) => {
      const p = api.getPanel(id);
      if (p) api.removePanel(p);
    },
    getPanel: (id) => wrap(id),
    panels: () => api.panels.map((pp) => wrap(pp.id)).filter((x): x is DockPanelRef => !!x),
    groupIdOf: (panelId) => api.getPanel(panelId)?.group?.id,
    groupIds: () => api.groups.map((g) => g.id),
    toJSON: () => api.toJSON(),
    fromJSON: (layout) => api.fromJSON(layout as Parameters<DockviewApi["fromJSON"]>[0]),
  };
}
