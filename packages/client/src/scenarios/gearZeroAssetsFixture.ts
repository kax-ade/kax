import type { Asset } from "@cadre/gear-zero-assets-plugin/contract";
import { registerGearZeroAssetsBridge } from "../plugins/gearZeroAssetsBridge.js";
import { pluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
import { pbrAnimationExampleFiles } from "./pbrAnimationExamples.js";
import { fixturePng } from "./threeDPreviewerFixture.js";

declare global { interface Window { __gearZeroAssetsFixture?: { mode: string; calls: string[]; imported?: string; revealed?: string; holdDetail?: boolean; releaseDetail?: () => void; holdRead?: boolean; releaseRead?: () => void } } }
let installed = false;
/** Real plugin, bridge and renderer. Only desktop HTTP/file operations are doubled. */
export function installGearZeroAssetsFixture() {
  if (installed) return;
  installed = true;
  const previous = pluginHostRuntime();
  const fixture: NonNullable<Window["__gearZeroAssetsFixture"]> = { mode: "normal", calls: [] as string[], imported: undefined as string | undefined, revealed: undefined as string | undefined };
  window.__gearZeroAssetsFixture = fixture;
  const wave = new Uint8Array(44 + 16000), view = new DataView(wave.buffer);
  const ascii = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF"); view.setUint32(4, wave.length - 8, true); ascii(8, "WAVEfmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, "data"); view.setUint32(40, 16000, true);
  for (let i = 0; i < 8000; i++) view.setInt16(44 + i * 2, Math.sin(i * Math.PI * 880 / 8000) * 2000, true);
  const png = fixturePng();
  const files: Record<string, Uint8Array> = { genasset_model: Object.values(pbrAnimationExampleFiles("/models"))[0], genasset_image: png, genasset_audio: wave, genasset_material: png,
    genasset_missing: new TextEncoder().encode(JSON.stringify({asset:{version:"2.0"},buffers:[{uri:"missing.bin",byteLength:16}]})) };
  const rows: [string, Asset["assetType"], string, string, string][] = [
    ["genasset_model", "3d_model", "glb", "model/gltf-binary", "星环引擎 · 双动画模型"],
    ["genasset_image", "2d_image", "png", "image/png", "林间精灵 · 透明贴图"],
    ["genasset_audio", "audio", "wav", "audio/wav", "清脆提示音"],
    ["genasset_material", "pbr_material", "png", "image/png", "森林地表 · PBR 贴图"],
    ["genasset_missing", "3d_model", "gltf", "model/gltf+json", "缺少外部资源的模型"],
  ];
  const assets: Asset[] = rows.map(([assetId,assetType,format,mime,prompt]) => ({assetId,assetType,format,mime,prompt,filename:`${assetId}.${format}`,
    tags:["forest", "game-ready"],provider:"tripo",gameRole:"prop",sizeBytes:files[assetId].length,sha256:"a".repeat(64),createdAt:"2026-09-13T08:30:00Z",animated:assetId === "genasset_model",clipCount:assetId === "genasset_model" ? 2 : 0,rigType:null,hasThumbnail:assetType === "2d_image" || assetType === "pbr_material",hasPreview:assetType === "2d_image" || assetType === "pbr_material"}));
  let nextView = 0;
  const views = new Map<string, number>();
  const tokens = new Map<string, { bytes: Uint8Array; mime: string; filename: string; owner: string }>();
  setPluginHostRuntime({
    ...previous!, canWrite: (...args) => previous?.canWrite(...args) ?? true,
    async call(identity, method, raw) {
      if (identity.pluginId !== "gear-zero-assets") return previous!.call(identity, method, raw);
      const params = raw as Record<string, unknown>;
      fixture.calls.push(`${method}:${String(params.assetId ?? "")}:${String(params.environment ?? "")}`);
      const ok = (value: unknown) => ({ok:true,value});
      const owner = JSON.stringify(identity);
      if (method === "view.open") { if (fixture.mode === "open-error") return {ok:false,error:{code:"LOCAL_MAC_REQUIRED",message:"Test: local connection unavailable"}};
        const view = ++nextView; views.set(owner, view); tokens.forEach((file, token) => { if(file.owner === owner) tokens.delete(token); }); return ok({viewGeneration:view}); }
      if (fixture.mode === "view-lost") { views.delete(owner); fixture.mode = "normal"; }
      if (params.viewGeneration !== views.get(owner)) return {ok:false,error:{code:"REQUEST_CHANGED",message:"View is closed."}};
      if (method === "status" && ["status-error","revoked"].includes(fixture.mode)) return {ok:false,error:{code:fixture.mode === "revoked" ? "desktop_login_required" : "NETWORK",message:"Test: connection temporarily interrupted"}};
      if (method === "status") return ok({connected:fixture.mode !== "logged-out",accountId:"admin",name:"Staging Admin",server:params.environment || "https://zero-staging.alayalab.ai",canBrowseGeneratedAssets:fixture.mode !== "denied",capabilities:fixture.mode === "old-server" ? {} : {generatedAssets:1}});
      if (method === "auth.start") return ok({userCode:"GEAR-ZERO",expiresIn:600});
      if (method === "auth.poll") { fixture.mode = "normal"; return ok({status:"approved"}); }
      if (method === "auth.logout") { fixture.mode = "logged-out"; return ok({connected:false}); }
      if (method === "view.reset") { views.delete(owner); tokens.forEach((file, token) => { if(file.owner === owner) tokens.delete(token); }); return ok({reset:true}); }
      if (method === "assets.list" || method === "assets.search") {
        if (fixture.mode === "error") return {ok:false,error:{code:"NETWORK",message:"Connection interrupted. Please try again later."}};
        if (fixture.mode === "loading") await new Promise(resolve => setTimeout(resolve, 3000));
        const visible = fixture.mode === "paged" ? (params.cursor ? assets.slice(2) : assets.slice(0,2)) : fixture.mode === "cloud-model" ? assets.map(a => a.assetId === "genasset_model" ? {...a,hasThumbnail:true} : a) : assets;
        return ok({assets:fixture.mode === "empty" ? [] : visible.filter(a => !params.assetType || a.assetType === params.assetType),nextCursor:fixture.mode === "paged" && !params.cursor ? "2" : null,reuseEnabled:fixture.mode !== "paused",...(method === "assets.search" ? {searchMode:"keyword",limit:20} : {})});
      }
      if (method === "assets.reveal") {
        if (fixture.mode === "reveal-error") return {ok:false,error:{code:"REVEAL_FAILED",message:"The file was moved or deleted. Import it again."}};
        fixture.revealed = `${identity.workspacePath}/${params.path}`; return ok({done:true});
      }
      const asset = assets.find(a => a.assetId === params.assetId)!;
      if (method === "assets.detail") {
        if (fixture.holdDetail) await new Promise<void>(resolve => {fixture.releaseDetail = resolve;});
        return ok({...asset,reuseEnabled:fixture.mode !== "paused"});
      }
      if (method === "assets.read") {
        if (fixture.mode === "read-error" && asset.assetId === "genasset_model" && !params.thumbnail) return {ok:false,error:{code:"NETWORK",message:"Connection interrupted."}};
        if (params.thumbnail) fixture.calls.push(`thumbnail:${asset.assetId}`);
        if (fixture.holdRead && asset.assetId === "genasset_model" && !params.thumbnail) await new Promise<void>(resolve => {fixture.releaseRead = resolve;});
        const token = crypto.randomUUID().replaceAll("-", ""), bytes = params.thumbnail ? png : files[asset.assetId];
        const file = {bytes,owner,mime:params.thumbnail ? "image/png" : asset.mime,filename:params.thumbnail ? "thumbnail.png" : asset.filename};
        tokens.set(token,file);return ok({token,filename:file.filename,mime:file.mime,byteLength:bytes.length,expiresAt:new Date(Date.now()+60000).toISOString()});
      }
      if (method === "assets.import") {
        const alreadyImported = fixture.imported === params.path;fixture.imported = String(params.path);
        return ok({path:params.path,assetId:asset.assetId,sha256:asset.sha256,alreadyImported});
      }
      throw new Error(`Unknown assets method: ${method}`);
    },
    async download(identity, token) {
      if (identity.pluginId !== "gear-zero-assets") return previous!.download(identity,token);
      const file=tokens.get(token.token);
      if (!file || file.owner !== JSON.stringify(identity)) throw new Error("Preview token expired");
      tokens.delete(token.token);return file;
    },
    upload: (...args) => previous!.upload(...args), sendInput: (...args) => previous?.sendInput(...args) ?? false,
  });
  registerGearZeroAssetsBridge({isLocal:()=>true,workspaceFor:identity=>identity.workspacePath});
}
