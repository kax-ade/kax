import { useMemo } from "react";
import type { IDockviewPanelProps, DockviewApi } from "dockview";
import { SessionPanel } from "../components/SessionPanel.js";
import { EditorPanel } from "../components/EditorPanel.js";
import { useSessionState } from "../react/context.js";
import { createLocalFileSystem } from "../fs/local.js";
import type { DockHost, DockPanelRef } from "./host.js";

function FilePanelBody({ sessionId, path, onDirty }: { sessionId: string; path: string; onDirty: (d: boolean) => void }) {
  const session = useSessionState((s) => s.sessions.get(sessionId));
  const mode = useSessionState((s) => s.themeMode) === "light" ? "light" : "dark";
  const fs = useMemo(() => (session ? createLocalFileSystem(session.cwd) : null), [session]);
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
    };
  };
  return {
    addPanel: ({ id, component, params, position }) => {
      api.addPanel({
        id,
        component,
        params,
        ...(position?.direction
          ? {
              position: {
                ...(position.referencePanel ? { referencePanel: position.referencePanel } : {}),
                direction: position.direction,
              },
            }
          : {}),
      });
      return wrap(id)!;
    },
    removePanel: (id) => {
      const p = api.getPanel(id);
      if (p) api.removePanel(p);
    },
    getPanel: (id) => wrap(id),
    toJSON: () => api.toJSON(),
    fromJSON: (layout) => api.fromJSON(layout as Parameters<DockviewApi["fromJSON"]>[0]),
  };
}
