import type { Asset } from "@cadre/gear-zero-assets-plugin/contract";
import { registerGearZeroAssetsBridge } from "../plugins/gearZeroAssetsBridge.js";
import { pluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
import { pbrAnimationExampleFiles } from "./pbrAnimationExamples.js";
import { fixturePng } from "./threeDPreviewerFixture.js";

declare global { interface Window { __gearZeroAssetsFixture?: { mode: string; calls: string[]; generationAutomatic?: boolean; generationFundingReads?: string[]; generationUncertain?: boolean; generationRefund?: boolean; generationPosts?: number; purchases?: number; purchased?: boolean; walletFailure?: boolean; purchaseUncertain?: boolean; imported?: string; revealed?: string; holdDetail?: boolean; releaseDetail?: () => void; holdRead?: boolean; releaseRead?: () => void } } }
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
  // One red triangle whose joint moves away from its bind-pose bounds at animation time zero.
  const parts = [new Float32Array([-1,0,0, 1,0,0, 0,2,0]), new Uint8Array(12), new Float32Array([1,0,0,0, 1,0,0,0, 1,0,0,0]), new Float32Array([0,1]), new Float32Array([10,0,0, 10,0,0])];
  let byteOffset = 0;
  const bufferViews = parts.map(part => { const view = {buffer:0,byteOffset,byteLength:part.byteLength}; byteOffset += part.byteLength; return view; });
  const binary = new Uint8Array(byteOffset);
  parts.forEach((part, i) => binary.set(new Uint8Array(part.buffer),bufferViews[i].byteOffset));
  const skinned = new TextEncoder().encode(JSON.stringify({
    asset:{version:"2.0"},scene:0,scenes:[{nodes:[0,1]}],nodes:[{mesh:0,skin:0},{}],skins:[{joints:[1]}],
    meshes:[{primitives:[{attributes:{POSITION:0,JOINTS_0:1,WEIGHTS_0:2},material:0}]}],
    materials:[{doubleSided:true,pbrMetallicRoughness:{baseColorFactor:[1,0,0,1],metallicFactor:0,roughnessFactor:1},emissiveFactor:[1,0,0]}],
    buffers:[{byteLength:binary.length,uri:`data:application/octet-stream;base64,${btoa(String.fromCharCode(...binary))}`}],bufferViews,
    accessors:[{bufferView:0,componentType:5126,count:3,type:"VEC3",min:[-1,0,0],max:[1,2,0]},
      {bufferView:1,componentType:5121,count:3,type:"VEC4"},{bufferView:2,componentType:5126,count:3,type:"VEC4"},
      {bufferView:3,componentType:5126,count:2,type:"SCALAR",min:[0],max:[1]},{bufferView:4,componentType:5126,count:2,type:"VEC3"}],
    animations:[{samplers:[{input:3,output:4}],channels:[{sampler:0,target:{node:1,path:"translation"}}]}],
  }));
  const rows: [string, Asset["assetType"], string, string, string][] = [
    ["genasset_model", "3d_model", "glb", "model/gltf-binary", "星环引擎 · 双动画模型"],
    ["genasset_image", "2d_image", "png", "image/png", "林间精灵 · 透明贴图"],
    ["genasset_audio", "audio", "wav", "audio/wav", "清脆提示音"],
    ["genasset_material", "pbr_material", "png", "image/png", "森林地表 · PBR 贴图"],
    ["genasset_missing", "3d_model", "gltf", "model/gltf+json", "缺少外部资源的模型"],
  ];
  const assets: Asset[] = rows.map(([assetId,assetType,format,mime,prompt]) => ({assetId,assetType,format,mime,prompt,filename:`${assetId}.${format}`,
    downloadCoinCost:0,ownedAs:"made",tags:["forest", "game-ready"],provider:"tripo",gameRole:"prop",sizeBytes:files[assetId].length,sha256:"a".repeat(64),createdAt:"2026-09-13T08:30:00Z",animated:assetId === "genasset_model",clipCount:assetId === "genasset_model" ? 2 : 0,rigType:null,hasThumbnail:assetType === "2d_image" || assetType === "pbr_material",hasPreview:assetType === "2d_image" || assetType === "pbr_material"}));
  let nextView = 0;
  const views = new Map<string, number>();
  const quotes = new Map<string,{assetId:string;cost:number}>();
  type GenerationReceipt={requestId:string;cost:number;phase:string;status:string;jobId?:string};
  const purses=new Map<string,{active:boolean;limit:number;requests:GenerationReceipt[]}>();
  const grants=new Map<string,{key:string;owner:string;limit:number}>();
  const tokens = new Map<string, { bytes: Uint8Array; mime: string; filename: string; owner: string }>();
  setPluginHostRuntime({
    ...previous!, canWrite: (...args) => previous?.canWrite(...args) ?? true,
    async call(identity, method, raw) {
      if (identity.pluginId !== "cadre.gear-zero-assets") return previous!.call(identity, method, raw);
      const params = raw as Record<string, unknown>;
      fixture.calls.push(`${method}:${String(params.assetId ?? "")}:${String(params.environment ?? "")}`);
      const ok = (value: unknown) => ({ok:true,value});
      const owner = JSON.stringify(identity);
      if (method === "view.open") { if (fixture.mode === "open-error") return {ok:false,error:{code:"LOCAL_MAC_REQUIRED",message:"Test: local connection unavailable"}};
        const view = ++nextView; views.set(owner, view); tokens.forEach((file, token) => { if(file.owner === owner) tokens.delete(token); }); return ok({viewGeneration:view}); }
      if (fixture.mode === "view-lost") { views.delete(owner); fixture.mode = "normal"; }
      if (params.viewGeneration !== views.get(owner)) return {ok:false,error:{code:"REQUEST_CHANGED",message:"View is closed."}};
      if (method === "status" && ["status-error","revoked"].includes(fixture.mode)) return {ok:false,error:{code:fixture.mode === "revoked" ? "desktop_login_required" : "NETWORK",message:"Test: connection temporarily interrupted"}};
      if (method === "status") return ok({connected:fixture.mode !== "logged-out",accountId:"admin",name:"Staging Admin",server:params.environment || "https://zero-staging.alayalab.ai",canBrowseGeneratedAssets:!["denied", "generator"].includes(fixture.mode),canGenerateAssets:fixture.mode === "generator" || !!identity.sessionId,capabilities:fixture.mode === "old-server" ? {} : {generatedAssets:1,...(fixture.mode === "coins" || !!identity.sessionId ? {coinBilling:1,assetGenerations:1} : {})}});
      const buildRows=[{id:"10000000-0000-4000-8000-000000000001",title:"Forest game",phase:"working",admitting:true},{id:"20000000-0000-4000-8000-000000000002",title:"Ocean game",phase:"working",admitting:true}];
      if (method === "generation.builds") return ok({builds:buildRows});
      if (method.startsWith("generation.") || method.startsWith("cadre-plugin-bridge.gearZero.allowance.")) {
        const selected=typeof params.buildId==="string"?buildRows.find(row=>row.id===params.buildId):undefined;
        if(params.buildId!==undefined&&!selected)return{ok:false,error:{code:"BUILD_ALLOWANCE_UNAVAILABLE",message:"Unknown native build."}};
        if (!identity.sessionId&&!selected) return {ok:false,error:{code:"SESSION_REQUIRED",message:"Open from a native chat or select a build."}};
        const build=selected?{id:selected.id,title:selected.title,owner:"native-owner",machineId:identity.machineId,project:"/native/forest-game"}:null;
        const sessionId=build?`build:${build.id}`:identity.sessionId;
        const automaticId="66666666-6666-4666-8666-666666666666";
        const automatic=!!params.automaticId || !!fixture.generationAutomatic && params.originalFinite!==true;
        const key=JSON.stringify([params.environment,sessionId,automatic?automaticId:"finite"]);
        const purse=purses.get(key) ?? {active:automatic,limit:0,requests:[]};purses.set(key,purse);
        const usage=()=>{const spent=purse.requests.filter(r=>r.phase==="accepted").reduce((n,r)=>n+r.cost,0),held=purse.requests.filter(r=>r.phase==="dispatched").reduce((n,r)=>n+r.cost,0);return{spent,held,remaining:purse.active ? Math.max(0,purse.limit-spent-held):0};};
        const history=()=>[...purses.entries()].filter(([k])=>{const parsed=JSON.parse(k) as unknown[];return parsed[0]===params.environment&&parsed[1]===sessionId;}).flatMap(([k,p])=>p.requests.map(r=>({...r,funding:(JSON.parse(k) as string[])[2]==="finite"?{originalFinite:true}:{automaticId}})));
        const answer=()=>{const all=history(),offset=Number(params.historyOffset??0),rows=[...all].reverse().slice(offset,offset+8).reverse();return{accountId:"admin",sessionId,build,server:params.environment,automaticId:automatic?automaticId:null,authorizationCurrent:purse.active,history:rows,historyOffset:offset,historyTotal:all.length,historyNext:offset+rows.length<all.length?offset+8:null,allowance:{...purse,requests:purse.requests.slice(-8),...usage(),unlimited:automatic}};};
        if(method==="generation.allowance")return ok(answer());
        if(method==="generation.capabilities")return ok({cost:10,coins:100,operation:"gemini.generate"});
        if(method==="cadre-plugin-bridge.gearZero.allowance.quote") {const token=crypto.randomUUID().replaceAll("-","");grants.set(token,{key,owner,limit:Number(params.limit)});return ok({token,limit:params.limit,...usage(),remaining:Math.max(0,Number(params.limit)-usage().spent-usage().held),coins:100,server:params.environment,sessionId,build,accountId:"admin"});}
        if(method==="cadre-plugin-bridge.gearZero.allowance.confirm"){const grant=grants.get(String(params.token));grants.delete(String(params.token));if(!grant||grant.key!==key||grant.owner!==owner)return{ok:false,error:{code:"QUOTE_EXPIRED",message:"Review expired."}};purse.limit=grant.limit;purse.active=true;return ok(answer());}
        if(method==="generation.revoke"){purse.active=false;return ok(answer());}
        if(method==="generation.submit"){
          const prior=purse.requests.find(r=>r.requestId===params.requestId);if(prior)return ok({request:prior,state:answer()});
          if(!purse.active||!automatic&&usage().remaining<10)return{ok:false,error:{code:"ALLOWANCE_REQUIRED",message:"Review a finite chat allowance first."}};
          fixture.generationPosts=(fixture.generationPosts??0)+1;
          const receipt:GenerationReceipt={requestId:String(params.requestId),cost:10,phase:fixture.generationUncertain?"dispatched":"accepted",status:fixture.generationUncertain?"uncertain":"queued",...(fixture.generationUncertain?{}:{jobId:`genjob_${String(params.requestId)}`})};purse.requests.push(receipt);
          return fixture.generationUncertain ? {ok:false,error:{code:"GENERATION_UNCERTAIN",message:"Reply lost. Reservation retained. Cadre will not submit it again."}} : ok({request:receipt,state:answer()});
        }
        if(method==="generation.job"){(fixture.generationFundingReads??=[]).push(automatic?automaticId:"finite");const r=purse.requests.find(r=>r.requestId===params.requestId);if(r?.jobId&&fixture.generationRefund){r.phase="refunded";r.status="failed";}return ok({request:r,state:answer()});}
      }
      if (method === "wallet.read") return fixture.walletFailure ? {ok:false,error:{code:"NETWORK",message:"Wallet unavailable"}} : ok({coins:30-(fixture.purchased ? 6 : 0),policyRevision:4,prices:{image:2}});
      if (method === "wallet.ledger") return ok({entries:fixture.purchased ? [{id:2,amount:-6,occurredAt:"2026-11-07T10:00:00Z",reason:"generated_asset_purchase",castleTitle:null}] : [{id:1,amount:30,occurredAt:"2026-11-07T09:00:00Z",reason:"admin_top_up",castleTitle:null}]});
      if (method === "cadre-plugin-bridge.gearZero.purchase.quote") {
        if (fixture.purchases && !fixture.purchased) return {ok:false,error:{code:"PURCHASE_UNCERTAIN",message:"Prior submit uncertain"}};
        const token=crypto.randomUUID().replaceAll("-",""); const cost=fixture.purchased ? 0 : 6;
        quotes.set(token,{assetId:String(params.assetId),cost});
        return ok({token,assetId:params.assetId,cost,coins:30,server:params.environment,accountId:"admin",accountName:"Staging Admin",expiresIn:90});
      }
      if (method === "cadre-plugin-bridge.gearZero.purchase.confirm") {
        const quote=quotes.get(String(params.token));quotes.delete(String(params.token));
        if (!quote) return {ok:false,error:{code:"QUOTE_EXPIRED",message:"Quote expired"}};
        fixture.purchases=(fixture.purchases ?? 0)+1;
        if (fixture.purchaseUncertain) return {ok:false,error:{code:"PURCHASE_UNCERTAIN",message:"Reply lost"}};
        fixture.purchased=true;return ok({assetId:quote.assetId,charged:quote.cost,reconciled:false});
      }
      if (method === "auth.start") return ok({userCode:"GEAR-ZERO",expiresIn:600});
      if (method === "auth.poll") { fixture.mode = "normal"; return ok({status:"approved"}); }
      if (method === "auth.logout") { fixture.mode = "logged-out"; return ok({connected:false}); }
      if (method === "view.reset") { views.delete(owner); tokens.forEach((file, token) => { if(file.owner === owner) tokens.delete(token); }); return ok({reset:true}); }
      if (method === "assets.list" || method === "assets.search") {
        if (fixture.mode === "error") return {ok:false,error:{code:"NETWORK",message:"Connection interrupted. Please try again later."}};
        if (fixture.mode === "loading") await new Promise(resolve => setTimeout(resolve, 3000));
        const visible = fixture.mode === "skinned-model" ? [{...assets[0],format:"gltf",mime:"model/gltf+json",sizeBytes:skinned.length}]
          : fixture.mode === "paged" ? (params.cursor ? assets.slice(2) : assets.slice(0,2)) : fixture.mode === "cloud-model" ? assets.map(a => a.assetId === "genasset_model" ? {...a,hasThumbnail:true} : a) : assets;
        return ok({assets:fixture.mode === "empty" ? [] : visible.filter(a => !params.assetType || a.assetType === params.assetType),nextCursor:fixture.mode === "paged" && !params.cursor ? "2" : null,reuseEnabled:fixture.mode !== "paused",...(method === "assets.search" ? {searchMode:"keyword",limit:20} : {})});
      }
      if (method === "assets.reveal") {
        if (fixture.mode === "reveal-error") return {ok:false,error:{code:"REVEAL_FAILED",message:"The file was moved or deleted. Import it again."}};
        fixture.revealed = `${identity.workspacePath}/${params.path}`; return ok({done:true});
      }
      const asset = assets.find(a => a.assetId === params.assetId)!;
      if (method === "assets.detail") {
        if (fixture.holdDetail) await new Promise<void>(resolve => {fixture.releaseDetail = resolve;});
        if (!asset) return {ok:false,error:{code:"NOT_FOUND",message:"Asset is not accessible to this account."}};
        return ok({...asset,ownedAs:fixture.purchased ? "bought" : ["paid","coins"].includes(fixture.mode) ? null : asset.ownedAs,downloadCoinCost:["paid","coins"].includes(fixture.mode) && !fixture.purchased ? 6 : fixture.mode === "unknown-price" ? null : 0,reuseEnabled:fixture.mode === "unknown-reuse" ? undefined : fixture.mode !== "paused"});
      }
      if (method === "assets.read") {
        if (fixture.mode === "read-error" && asset.assetId === "genasset_model" && !params.thumbnail) return {ok:false,error:{code:"NETWORK",message:"Connection interrupted."}};
        if (params.thumbnail) fixture.calls.push(`thumbnail:${asset.assetId}`);
        if (fixture.holdRead && asset.assetId === "genasset_model" && !params.thumbnail) await new Promise<void>(resolve => {fixture.releaseRead = resolve;});
        const token = crypto.randomUUID().replaceAll("-", ""), bytes = params.thumbnail ? png : fixture.mode === "skinned-model" ? skinned : files[asset.assetId];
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
      if (identity.pluginId !== "cadre.gear-zero-assets") return previous!.download(identity,token);
      const file=tokens.get(token.token);
      if (!file || file.owner !== JSON.stringify(identity)) throw new Error("Preview token expired");
      tokens.delete(token.token);return file;
    },
    upload: (...args) => previous!.upload(...args), sendInput: (...args) => previous?.sendInput(...args) ?? false,
  });
  registerGearZeroAssetsBridge({isLocal:()=>true,workspaceFor:identity=>identity.workspacePath});
}
