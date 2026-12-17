export const REMOTE_FILES_ID = "kax.remote-file-manager";
export const REMOTE_FILES_EDITOR = "kax.remote-file-manager.editor";

export function hasRemoteFilesEditor(plugins?: readonly {
  enabled: boolean;
  blocked?: readonly unknown[];
  manifest: { id: string; contributions?: readonly { kind?: string; id?: string }[] };
}[]): boolean {
  const plugin = plugins?.find(item => item.manifest.id === REMOTE_FILES_ID);
  return plugin?.enabled === true && !plugin.blocked?.length
    && plugin.manifest.contributions?.some(item => item.kind === "editor" && item.id === REMOTE_FILES_EDITOR) === true;
}
