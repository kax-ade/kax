import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod } from "../workbench/pluginBridge.js";
import { machinePlugin } from "../workbench/pluginRegistry.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";

/** Check the native reply in the trusted host; opaque plugin frames have no SubtleCrypto.
 * GLBs use the existing transferred-byte channel, whose JSON metadata floor is only 64 KiB.
 */
export async function modelPreviewBytes(raw: unknown): Promise<unknown> {
  const reply = raw as {ok?: boolean; value?: {base64?: unknown; size?: unknown; sha256?: unknown; clips?: unknown}};
  if (reply?.ok !== true) return raw;
  const value = reply.value;
  if (!value || typeof value.base64 !== "string" || value.base64.length > 5592408 || !Number.isSafeInteger(value.size) ||
    (value.size as number) < 20 || (value.size as number) > 4194304 || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error("Invalid in-memory model preview.");
  const binary = atob(value.base64);
  if (binary.length !== value.size) throw new Error("The model preview was truncated.");
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.buffer))].map(byte => byte.toString(16).padStart(2,"0")).join("");
  if (digest !== value.sha256) throw new Error("The model preview fingerprint changed.");
  return pluginBridgeBinaryResult(bytes, {ok:true,value:{size:value.size,sha256:value.sha256,clips:value.clips}});
}

async function checkedFbxBytes(base64: unknown, size: unknown, version: unknown): Promise<Uint8Array> {
  if (typeof base64 !== "string" || base64.length > 5592408 || !Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > 4194304 || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)) throw new Error("Invalid FBX snapshot bytes.");
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes.buffer))].map(byte => byte.toString(16).padStart(2,"0")).join("");
  if (bytes.length !== size || hash !== version) throw new Error("The FBX snapshot size/fingerprint changed.");
  return bytes;
}

/** One binary transfer with bounded offsets for the FBX and its exact sibling snapshots. */
export async function fbxSourceBytes(raw: unknown): Promise<unknown> {
  const reply = raw as {ok?: boolean; value?: {gameId?:unknown;path?:unknown;sourceVersion?:unknown;size?:unknown;base64?:unknown;resources?:unknown}};
  if (reply?.ok !== true) return raw;
  const value = reply.value;
  if (!value || typeof value.gameId !== "string" || value.gameId.length > 160 || typeof value.path !== "string" || value.path.length > 512 || !Array.isArray(value.resources) || value.resources.length > 8) throw new Error("Invalid FBX snapshot metadata.");
  const source = await checkedFbxBytes(value.base64,value.size,value.sourceVersion), parts = [source];
  const resources: {path:string;version:string;offset:number;size:number}[] = [];
  let total = source.length;
  for (const rawResource of value.resources) {
    const resource = rawResource as {path?:unknown;version?:unknown;size?:unknown;base64?:unknown};
    if (!resource || typeof resource.path !== "string" || resource.path.length > 512 || resources.some(row => row.path === resource.path)) throw new Error("Invalid FBX sibling snapshot.");
    const bytes = await checkedFbxBytes(resource.base64,resource.size,resource.version);
    resources.push({path:resource.path,version:resource.version as string,offset:total,size:bytes.length});
    total += bytes.length; if (total > 4194304) throw new Error("FBX and sibling snapshots exceed 4 MiB.");
    parts.push(bytes);
  }
  const bytes = new Uint8Array(total); let offset = 0;
  for (const part of parts) { bytes.set(part,offset); offset += part.length; }
  return pluginBridgeBinaryResult(bytes,{ok:true,value:{gameId:value.gameId,path:value.path,sourceVersion:value.sourceVersion,size:source.length,resources}});
}

function fbxBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at=0;at<bytes.length;at+=8192) binary += String.fromCharCode(...bytes.subarray(at,at+8192));
  return btoa(binary);
}

/** The viewer's narrow access to the existing Game Design file service. */
export function registerGameModelBridge(): () => void {
  const disposers = ["model.read", "model.library", "model.preview", "model.apply", "model.replace", "model.rollback", "model.fbx.source", "model.fbx.import", "model.fbx.history"].map(method =>
    registerMachinePluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", method, {
      requiresWrite: method === "model.apply" || method === "model.replace" || method === "model.rollback" || method === "model.fbx.import",
      effect: method === "model.apply" || method === "model.replace" || method === "model.rollback" || method === "model.fbx.import" ? "confirm" : "read",
      ...(method === "model.fbx.import" ? {inputBytesLimit:4194304} : {}),
      async handler(params, identity, context) {
        if (!machinePlugin(identity.machineId, "cadre.game-design")?.enabled) throw new Error("Enable Game Design for file-backed model actions.");
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid model action parameters.");
        const input = params as Record<string, unknown>;
        // The viewer is bound to one workspace. Subfolder redirection belongs to the catalogue.
        if (input.game !== undefined && input.game !== "") throw new Error("Open the game itself as this viewer's project.");
        let forwarded: unknown = params;
        if (method === "model.fbx.import") {
          const bytes = context.bytes;
          if (!bytes || bytes.length < 20 || bytes.length > 4194304) throw new Error("Transfer one bounded converted GLB.");
          const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256",new Uint8Array(bytes).buffer))].map(byte => byte.toString(16).padStart(2,"0")).join("");
          forwarded = {...input,base64:fbxBase64(bytes),size:bytes.length,sha256};
        }
        const result = await requirePluginHostRuntime().call({ ...identity, pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets" }, method, forwarded);
        return method === "model.preview" ? modelPreviewBytes(result) : method === "model.fbx.source" ? fbxSourceBytes(result) : result;
      },
    }));
  return () => { for (const dispose of disposers) dispose(); };
}
