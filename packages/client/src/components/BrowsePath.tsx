import { useEffect, useRef, useState } from "react";
import { usePlatform } from "../platform/context.js";
import { useSessionState, useStoreApi } from "../react/context.js";
import { hasTauriBridge } from "../store/credentials.js";
import { selectBoundLocalMachineId, selectLocalMachineId } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { useT } from "../i18n/index.js";
import { PathPicker, type PathPickerProps } from "./PathPicker.js";
import { FileManager } from "#bundled-plugins/fileManager";
import { RemotePathPicker } from "./RemotePathPicker.js";
import { remoteFilesEnabled } from "../plugins/remoteFileManager.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.js";

type BrowsePathProps = PathPickerProps;

function localBrowseMachine(state: SessionState): string | undefined {
  // A local-mode connection can still be configured with a non-loopback daemon URL.
  try {
    const url = new URL(state.daemonUrl);
    if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return undefined;
  } catch {
    return undefined;
  }
  const kind = state.contexts.get(state.active.contextId)?.kind;
  if (kind === "local") return selectLocalMachineId(state);
  if (kind === "relay") return selectBoundLocalMachineId(state);
}

/** Desktop-native for this machine; keep the daemon-backed picker for remote and browser use. */
export function BrowsePath(props: BrowsePathProps) {
  const { onCancel } = props;
  const platform = usePlatform();
  const store = useStoreApi();
  // Snapshot the target when Browse opens. A roster update must not swap pickers mid-selection.
  const [origin] = useState(() => {
    const state = store.getState();
    return {
      scope: state.active,
      daemonUrl: state.daemonUrl,
      machineId: props.machineId,
      select: props.select,
      plugin: FileManager !== undefined && remoteFilesEnabled(state, props.machineId),
      native: props.select !== "both" && platform.kind === "tauri" && hasTauriBridge()
        && localBrowseMachine(state) === props.machineId,
    };
  });
  const current = (state: SessionState) =>
    state.active.contextId === origin.scope.contextId && state.active.workspaceId === origin.scope.workspaceId
    && state.daemonUrl === origin.daemonUrl && props.machineId === origin.machineId && props.select === origin.select
    && (origin.plugin ? remoteFilesEnabled(state, origin.machineId)
      : !origin.native || localBrowseMachine(state) === origin.machineId);
  const valid = useSessionState(current);
  useEffect(() => {
    if (!valid) onCancel();
  }, [valid, onCancel]);
  if (!valid) return null;
  const accept = (path: string) => {
    if (current(store.getState())) props.onSelect(path);
    else onCancel();
  };
  if (origin.plugin && FileManager) return <RemotePathPicker {...props} Manager={FileManager} onSelect={accept} />;
  return origin.native && origin.select !== "both"
    ? <NativePathDialog select={origin.select} onSelect={accept} onCancel={onCancel} />
    : <PathPicker {...props} onSelect={accept} />;
}

function NativePathDialog({ select, onSelect, onCancel }: Pick<BrowsePathProps, "onSelect" | "onCancel"> & { select: "file" | "directory" }) {
  const t = useT();
  const request = useRef<Promise<string | null> | undefined>(undefined);
  const callbacks = useRef({ onSelect, onCancel });
  callbacks.current = { onSelect, onCancel };
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    // StrictMode replays effects. Reattach to the first dialog rather than opening a second one.
    request.current ??= import("@tauri-apps/api/core").then(({ invoke }) =>
      invoke<string | null>("pick_local_path", { directory: select === "directory" }));
    void request.current.then((picked) => {
      if (disposed) return;
      if (typeof picked === "string" && picked.length > 0) callbacks.current.onSelect(picked);
      else callbacks.current.onCancel();
    }, () => {
      if (!disposed) setFailed(true);
    });
    return () => { disposed = true; };
  }, [select]);

  return failed ? (
    <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("project.pathPicker.nativeFailed")}</DialogTitle>
          <DialogDescription>{t("project.pathPicker.nativeFailedDescription")}</DialogDescription>
        </DialogHeader>
      </DialogContent>
    </Dialog>
  ) : null;
}
