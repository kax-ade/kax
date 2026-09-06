import { t } from "../i18n/index.js";
import {
  ASEPRITE_PLUGIN_ID, ASEPRITE_EDITOR_CONTRIBUTION, ASEPRITE_STATE,
  ASEPRITE_SAVE, ASEPRITE_DOWNLOAD, ASEPRITE_ASK,
} from "@cadre/aseprite-plugin/contract";
import { pluginBridgeBinaryResult, registerPluginBridgeMethod, type PluginBridgeCallContext } from "../workbench/pluginBridge.js";
import { saveAsepriteExport } from "../platform/aseprite-export.js";
import { readAsepriteDraft, writeAsepriteDraft, recoveredAsepriteDraft, retainAsepriteDraft, forgetAsepriteDraft } from "./asepriteDrafts.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { beginPluginSave, finishPluginSave, completePluginExport } from "../workbench/pluginSaves.js";

const MAX_BYTES = 16 * 1024 * 1024;
const BAD_PARAMS = "Pixel Studio received invalid export data.";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(BAD_PARAMS);
  return value as Record<string, unknown>;
}

function fileName(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128
    || /[\x00-\x1f\x7f/\\:]/.test(value) || /^\.+$/.test(value)) throw new Error(BAD_PARAMS);
  return value;
}

function projectName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) throw new Error(BAD_PARAMS);
  return value;
}

function bytesFrom(params: Record<string, unknown>, context: PluginBridgeCallContext): Uint8Array {
  if (typeof params.blobId !== "string") throw new Error(BAD_PARAMS);
  const bytes = context.takeBlob(params.blobId);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) throw new Error(BAD_PARAMS);
  return bytes;
}

function checkDocument(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 128 || bytes.byteLength > MAX_BYTES) throw new Error(BAD_PARAMS);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== bytes.byteLength || view.getUint16(4, true) !== 0xa5e0) throw new Error(BAD_PARAMS);
}

/** Require nonempty dimensions and complete PNG chunks before staging an image. */
function checkPng(bytes: Uint8Array): void {
  if (bytes.byteLength < 57 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) throw new Error(BAD_PARAMS);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sawData = false;
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const size = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const next = offset + size + 12;
    if (next > bytes.byteLength) throw new Error(BAD_PARAMS);
    if (offset === 8) {
      if (type !== 0x49484452 || size !== 13) throw new Error(BAD_PARAMS);
      const width = view.getUint32(offset + 8), height = view.getUint32(offset + 12);
      if (!width || !height) throw new Error(BAD_PARAMS);
    }
    if (type === 0x49444154) sawData = true;
    if (type === 0x49454e44) {
      if (size !== 0 || !sawData || next !== bytes.byteLength) throw new Error(BAD_PARAMS);
      return;
    }
    offset = next;
  }
  throw new Error(BAD_PARAMS);
}

export function registerAsepriteBridge(): () => void {
  const disposers: (() => void)[] = [];
  const register = (method: string, requiresWrite: boolean, handler: Parameters<typeof registerPluginBridgeMethod>[3]["handler"], inputBytesLimit?: number) =>
    disposers.push(registerPluginBridgeMethod(ASEPRITE_PLUGIN_ID, ASEPRITE_EDITOR_CONTRIBUTION, method, {
      requiresWrite, handler, inputBytesLimit, retainOnReload: method === ASEPRITE_SAVE,
    }));

  register(ASEPRITE_STATE, false, async (_params, identity, context) => {
    const canAsk = context.canWrite && typeof requirePluginHostRuntime().sendImage === "function";
    try {
      const recovered = recoveredAsepriteDraft(identity);
      const draft = recovered ?? await readAsepriteDraft(identity, async () => {
        const { getService, IDialogService } = await import("@codingame/monaco-vscode-api");
        const dialog = await getService(IDialogService);
        const result = await dialog.confirm({
          type: "question", message: t("workspace.pluginSidebar.restoreLegacyTitle"),
          detail: t("workspace.pluginSidebar.restoreLegacyDetail"),
          primaryButton: t("workspace.pluginSidebar.restoreLegacy"), cancelButton: t("workspace.pluginSidebar.cancel"),
        });
        return result.confirmed;
      });
      if (!draft) return { canAsk, name: "", empty: true };
      projectName(draft.name);
      checkDocument(draft.bytes);
      return pluginBridgeBinaryResult(new Uint8Array(draft.bytes), { canAsk, name: draft.name, empty: false, unsaved: Boolean(recovered) });
    } catch {
      return { error: "Pixel Studio could not restore its saved draft. Reopen the editor to retry; your existing draft has been preserved." };
    }
  });

  register(ASEPRITE_SAVE, false, async (raw, identity, context) => {
    const params = record(raw);
    const saveId = beginPluginSave(identity, context.registerCleanup);
    try {
      const bytes = context.bytes, name = projectName(params.name);
      if (!bytes) throw new Error(BAD_PARAMS);
      checkDocument(bytes);
      // Keep the complete snapshot before any await. It survives a layout reload or quota error;
      // IndexedDB transactions serialize writes in arrival order even after this frame is gone.
      const draft = { name, bytes };
      retainAsepriteDraft(identity, draft);
      await writeAsepriteDraft(identity, draft);
      forgetAsepriteDraft(identity, draft);
      finishPluginSave(identity, saveId, true);
      return { saved: true };
    } catch {
      finishPluginSave(identity, saveId, false);
      return { error: "Pixel Studio could not save this draft. Storage may be full or unavailable. Export the .ase file to keep your work." };
    }
  }, MAX_BYTES);

  register(ASEPRITE_DOWNLOAD, false, async (raw, identity, context) => {
    const params = record(raw), bytes = bytesFrom(params, context), name = fileName(params.name);
    const formats: Record<string, RegExp> = {
      "image/png": /\.png$/i, "application/json": /\.json$/i,
      "application/octet-stream": /\.(ase|aseprite)$/i,
    };
    if (typeof params.mimeType !== "string" || !formats[params.mimeType]?.test(name)) throw new Error(BAD_PARAMS);
    if (params.mimeType === "image/png") checkPng(bytes);
    if (params.mimeType === "application/octet-stream") checkDocument(bytes);
    if (params.mimeType === "application/json") JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    try {
      const result = await saveAsepriteExport(name, params.mimeType, bytes);
      if (result.saved && result.confirmed && params.mimeType === "application/octet-stream") completePluginExport(identity);
      return result;
    } catch {
      return { error: "Pixel Studio could not export the file. Try again and choose a writable location." };
    }
  });

  register(ASEPRITE_ASK, true, async (raw, identity, context) => {
    const params = record(raw), bytes = bytesFrom(params, context), name = fileName(params.fileName);
    if (!/\.png$/i.test(name) || typeof params.prompt !== "string" || !params.prompt.trim() || params.prompt.length > 20_000) throw new Error(BAD_PARAMS);
    checkPng(bytes);
    let prompt = params.prompt;
    if (params.selection != null) {
      const selection = record(params.selection);
      for (const field of ["x", "y", "width", "height"]) {
        const value = selection[field];
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (field === "x" || field === "y" ? 0 : 1) || value > 65535) throw new Error(BAD_PARAMS);
      }
      prompt += `\n\nPixel Studio selection: x=${selection.x}, y=${selection.y}, width=${selection.width}, height=${selection.height}.`;
    }
    try {
      const runtime = requirePluginHostRuntime();
      if (!runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId) || !runtime.sendImage) return { sent: false };
      const abort = new AbortController();
      const off = context.registerCleanup(() => abort.abort());
      try { return { sent: await runtime.sendImage(identity, prompt, { fileName: name, bytes }, abort.signal) }; }
      finally { off(); }
    } catch {
      return { error: "Pixel Studio could not send the image to this session. Check the machine connection and retry." };
    }
  });
  return () => { for (const dispose of disposers) dispose(); };
}
