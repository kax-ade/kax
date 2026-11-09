import { verifyImportedModelBytes } from "../plugins/threeDPreviewerBridge.js";
import { fbxSourceBytes, modelPreviewBytes } from "../plugins/gameModelBridge.js";
import { pluginBridgeBinaryResult, registerPluginBridgeMethod } from "../workbench/pluginBridge.js";

/** Test-only host seam. Playwright routes these requests to actual service IPC and temporary files.
 * The explicit service write bit is supplied by the test; this does not prove native authority.
 */
export function installFbxIntakeFixture(calls: {method:string;params:unknown}[]): () => void {
  const disposers: (() => void)[] = [];
  for (const method of ["pbr.list","pbr.read","model.read","model.library","model.preview","model.fbx.source","model.fbx.import","model.fbx.history"]) {
    disposers.push(registerPluginBridgeMethod("cadre.3d-previewer","cadre.3d-previewer.editor",method,{
      requiresWrite:method === "model.fbx.import",effect:method === "model.fbx.import" ? "confirm" : "read",
      ...(method === "model.fbx.import" ? {inputBytesLimit:4194304} : {}),
      async handler(raw,_identity,context) {
        calls.push({method,params:raw});
        let params = raw;
        if (method === "model.fbx.import") {
          if (!context.bytes) throw new Error("Missing converted GLB bytes.");
          const bytes = new Uint8Array(context.bytes);
          const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes.buffer))].map(byte => byte.toString(16).padStart(2,"0")).join("");
          let binary = "";
          for(let at=0;at<bytes.length;at+=8192) binary += String.fromCharCode(...bytes.subarray(at,at+8192));
          params = {...raw as object,base64:btoa(binary),size:bytes.length,sha256};
        }
        const response = await fetch("/__fbx-fixture-rpc",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({method,params})});
        if (!response.ok) throw new Error("The test-local FBX service seam is unavailable.");
        const result = await response.json();
        if (method === "model.fbx.source") return fbxSourceBytes(result);
        if (method === "model.preview") return modelPreviewBytes(result);
        if (method === "pbr.read") {
          const bytes = Uint8Array.from(atob(result.base64),character => character.charCodeAt(0));
          await verifyImportedModelBytes(result.path,bytes);
          return pluginBridgeBinaryResult(bytes,{path:result.path,size:bytes.length});
        }
        if (method === "pbr.list") return {...result,dark:document.documentElement.classList.contains("dark")};
        return result;
      },
    }));
  }
  return () => { for (const dispose of disposers) dispose(); };
}
