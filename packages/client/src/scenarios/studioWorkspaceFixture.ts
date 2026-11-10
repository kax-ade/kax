import type { PluginHostRuntime } from '../plugins/hostRuntime.js';
// @ts-expect-error vendored pixel engine is JavaScript
import { createMoonlitCourierDemo } from '../../../../plugins/asset-studio/pixel/demo.js';
// @ts-expect-error vendored pixel engine is JavaScript
import { serializeAseprite } from '../../../../plugins/asset-studio/pixel/ase-codec.js';
function png(colour: string): Uint8Array { const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 96; const c = canvas.getContext('2d')!; c.fillStyle = colour; c.fillRect(24, 20, 80, 60); c.fillStyle = '#f2d6a7'; c.fillRect(44, 25, 40, 25); c.fillStyle = '#203349'; c.fillRect(50, 36, 5, 5); c.fillRect(72, 36, 5, 5); return Uint8Array.from(atob(canvas.toDataURL().split(',')[1]!), char => char.charCodeAt(0)); }
const fingerprint = (bytes: Uint8Array) => { let hash = 0; for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619); return `fixture-${hash >>> 0}`; };
// What the Studio sends this fixture. Each method sends only the fields it reads, so a field another
// method reads may be absent at runtime; typed as present because every branch below reads only its own.
type StudioParams = Record<'path' | 'query' | 'format' | 'cursor' | 'label' | 'model' | 'operationId' | 'revisionId' | 'stagedPath' | 'expectedFingerprint' | 'versionId', string>;
type StudioRevision = { id: string; label: string; createdAt: string };
export function withStudioWorkspace(runtime: PluginHostRuntime): PluginHostRuntime {
  const files = new Map([['art/hero.png', { bytes: png('#4d8b76'), mime: 'image/png', mtime: 1 }], ['art/item.png', { bytes: png('#ac6877'), mime: 'image/png', mtime: 1 }], ['courier.aseprite', { bytes: new Uint8Array(serializeAseprite(createMoonlitCourierDemo())), mime: 'application/octet-stream', mtime: 1 }]]);
  const staged = new Map<string, Uint8Array>(), tokens = new Map<string, Uint8Array>(), revisions = new Map<string, StudioRevision[]>(), revisionBytes = new Map<string, Uint8Array>();
  const unlisted = new Set<string>();
  const nativeJobs = new Map<string, {id:string;prompt:string;status:string;createdAt:number;result:{bytes:number;sha256:string;width:number;height:number}}>();
  const nativeBytes = png('#9274bc');
  const generations: { method: string; model?: string }[] = [];
  const spriteImports: {path:string;metadataPath:string;descriptor:unknown;thingId:string}[] = [];
  let spriteVersion = 'things-v1';
  let id = 2000, writes = 0, resourceCalls = 0; const ok = (value: unknown) => ({ ok: true, value });
  const token = (bytes: Uint8Array, mime: string, filename: string) => { const key = (++id).toString(16).padStart(32, '0'); tokens.set(key, bytes); return { token: key, filename, mime, byteLength: bytes.length, expiresAt: new Date(Date.now() + 300000).toISOString() }; };
  window.__cadre2dFixture = { files, revisions, unlisted, generations, spriteImports, changeThings: () => { spriteVersion += '-changed'; }, scanError: '', get resourceCalls() { return resourceCalls; }, get writes() { return writes; }, change: path => { const file = files.get(path)!; file.bytes = png('#ff7100'); file.mtime++; } };
  return { ...runtime,
    stage: async (_identity, bytes) => { const path = `/workspace/.cadre/asset-studio/.import-tmp/${++id}`; staged.set(path, new Uint8Array(bytes)); return path; },
    download: async (identity, t) => tokens.has(t.token) ? { filename: t.filename, mime: t.mime, bytes: new Uint8Array(tokens.get(t.token)!) } : runtime.download(identity, t),
    call: async (identity, method, raw) => {
      window.__cadre2dFixture!.identity = identity;
      const p = (raw ?? {}) as StudioParams, file = files.get(p.path);
      if (method === 'sprite.targets') return ok({game:'',gameId:'fixture-game',title:'Sprite demo',version:spriteVersion,things:[{id:'hero',name:'Hero',file:'art/hero.png',final:false}]});
      if (method === 'sprite.import') {
        const input = raw as {expectedVersion:string;stagedPath:string;descriptor:unknown;thingId:string};
        if (input.expectedVersion !== spriteVersion) return {ok:false,error:{code:'CONFLICT',message:'Things changed on disk. Refresh before importing.'}};
        const path = `assets/imported/sprite-${spriteImports.length}.png`, metadataPath = path + '.sprite.json';
        files.set(path,{bytes:staged.get(input.stagedPath)!,mime:'image/png',mtime:1});staged.delete(input.stagedPath);
        spriteImports.push({path,metadataPath,descriptor:input.descriptor,thingId:input.thingId});spriteVersion += '-imported';
        return ok({attached:true,path,metadataPath});
      }
      if (method.startsWith('nativeImages.')) {
        const input=(raw??{}) as {id:string;prompt:string;offset?:number;confirmed?:boolean;kind?:string};
        const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(nativeBytes))),b=>b.toString(16).padStart(2,'0')).join('');
        if(method==='nativeImages.readiness')return ok({ready:true,provider:'codex-chatgpt',plan:'plus'});
        if(method==='nativeImages.list')return ok({jobs:[...nativeJobs.values()]});
        if(method==='nativeImages.start') {if(!input.confirmed)throw new Error('Usage confirmation required');const job={id:`native-${++id}`,prompt:input.prompt,status:'completed',createdAt:Date.now(),result:{bytes:nativeBytes.length,sha256:hash,width:128,height:96}};nativeJobs.set(job.id,job);generations.push({method});return ok(job);}
        const job=nativeJobs.get(input.id);if(!job)throw new Error('Native image not found');
        if(method==='nativeImages.get')return ok(job);
        if(method==='nativeImages.read'){const fixture=window.__cadre2dFixture!;if(fixture.nativeReadWait){fixture.nativeReadPending=true;await fixture.nativeReadWait;fixture.nativeReadPending=false;}const offset=input.offset??0;return ok({offset,total:nativeBytes.length,sha256:hash,base64:btoa(String.fromCharCode(...nativeBytes.subarray(offset,offset+24576)))});}
        if(method==='nativeImages.discard'){nativeJobs.delete(input.id);return ok({discarded:true});}
        if(method==='nativeImages.place'){const path=`${input.kind==='reference'?'references/generated':'assets/imported'}/${job.id}.png`;if(files.has(path))throw new Error('Destination exists');files.set(path,{bytes:nativeBytes,mime:'image/png',mtime:1});writes++;return ok({path});}
        if(method==='nativeImages.cancel')return ok({requested:true});
      }

      if (method === 'resource.list' || method === 'resource.state') resourceCalls++;
      if (method === 'resource.list') {
        if (window.__cadre2dFixture!.scanError) return { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: window.__cadre2dFixture!.scanError } };
        const matching = [...files].filter(([path, f]) => !unlisted.has(path) && path.toLowerCase().includes((p.query ?? '').toLowerCase()) && (!p.format || p.format === 'all' || (p.format === 'ase' ? f.mime === 'application/octet-stream' : f.mime === (p.format === 'svg' ? 'image/svg+xml' : `image/${p.format}`))));
        const offset = Number(p.cursor ?? 0), page = matching.slice(offset, offset + 100);
        return ok({ workspace: '/workspace', canWrite: true, truncated: false, cursor: offset + 100 < matching.length ? String(offset + 100) : null, files: page.map(([path, f]) => ({ path, mime: f.mime, size: f.bytes.length, mtime: f.mtime })) });
      }
      if (method === 'resource.inspect') return file ? ok({ path: p.path, mime: file.mime, size: file.bytes.length, fingerprint: fingerprint(file.bytes), editable: true, previewable: true, copyRequired: false }) : { ok: false, error: { code: 'ENOENT', message: 'File does not exist' } };
      if (method === 'resource.state') return file ? ok({ path: p.path, mime: file.mime, size: file.bytes.length, fingerprint: fingerprint(file.bytes) }) : { ok: false, error: { code: 'ENOENT', message: 'File does not exist', recoverable: true } };
      if (method === 'resource.download') return ok(token(file!.bytes, file!.mime, p.path));
      if (method === 'document.history') return ok({ revisions: revisions.get(p.path) ?? [] });
      if (method === 'document.download') return ok(token(revisionBytes.get(p.revisionId)!, 'application/octet-stream', p.path + '.aseprite'));
      if (method === 'document.save') { const revision = { id: `revision-${++id}`, label: p.label, createdAt: new Date().toISOString() }; revisions.set(p.path, [revision, ...revisions.get(p.path) ?? []]); revisionBytes.set(revision.id, staged.get(p.stagedPath)!); staged.delete(p.stagedPath); return ok(revision); }
      if (method === 'resource.save') { if ((file ? fingerprint(file.bytes) : null) !== p.expectedFingerprint) return { ok: false, error: { code: 'CONFLICT', message: 'Source changed. Draft preserved.', recoverable: true } }; const bytes = staged.get(p.stagedPath)!; files.set(p.path, { bytes, mime: /aseprite$/.test(p.path) ? 'application/octet-stream' : 'image/png', mtime: (file?.mtime ?? 0) + 1 }); staged.delete(p.stagedPath); writes++; return ok({ path: p.path, fingerprint: fingerprint(bytes), saved: true }); }
      if (method === 'importPath') { staged.delete(p.path); return ok({ operations: [{ kind: 'import', resultVersionId: '2d-source' }] }); }
      const paid = window.__cadre2dPaid;
      if (paid?.readinessFails && method === 'readiness') return { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'The service did not answer.', recoverable: true } };
      if (paid?.placeholder && method === 'readiness') return ok({ ready: true, provider: 'deterministic', model: 'local-fixture-v1', providers: providerRows(true) });
      if (paid && method === 'readiness') return ok({ ready: true, provider: 'openai-compatible', model: 'gpt-image-2', baseUrl: 'https://api.openai.com/v1', confirmAboveUsd: paid.threshold, providers: providerRows(false) });
      if (paid && method === 'providerModels') return ok(paid.keyValid
        ? { valid: true, configuredModel: 'gpt-image-2', configuredAvailable: true, prices: PAID_PRICES, models: PAID_MODELS }
        : { valid: false, reason: 'invalid-key', message: 'The key was refused (401).', guidance: ['Create a new key with your provider, then paste it over the old one.'], configuredModel: 'gpt-image-2', models: [], prices: PAID_PRICES });
      if (paid && method === 'estimate') {
        const model = PAID_MODELS.find(item => item.id === (p.model ?? 'gpt-image-2'))!, usd = model.usd.high;
        return ok({ paid: true, model: model.id, name: model.name, quality: 'high', usd, known: true, confirm: usd > paid.threshold, confirmAboveUsd: paid.threshold, note: 'Prompt and reference images add a small input charge.', prices: PAID_PRICES });
      }
      if (['editAsset', 'createAsset', 'startOperation'].includes(method)) { generations.push({ method, model: p.model }); return ok({ id: '2d-operation', status: 'queued' }); }
      if (method === 'getOperation' && p.operationId === '2d-operation') return ok({ id: p.operationId, status: 'completed', resultVersionId: '2d-candidate' });
      if (method === 'downloadToken' && p.versionId === '2d-candidate') return ok(token(png('#5798bb'), 'image/png', 'candidate.png'));
      return runtime.call(identity, method, raw);
    },
  };
}
// A paid image provider, for the cost and key-check flows: set `window.__cadre2dPaid` before the studio opens.
const PAID_PRICES = { checked: '2026-10-22', basis: 'one 1024×1024 image, output only, standard rate', source: 'fixture', currency: 'USD' };
// The service's provider list (`providerList` in plugins/asset-studio/service.mjs), with a saved key.
const JIMENG_GUIDANCE = ['A website login is not an API sign-in: CADRE never reads browser cookies or website sessions.', "即梦's official API is Volcengine (火山引擎): create an API key in 火山方舟 (Ark) → API Key 管理."];
const providerRows = (placeholder: boolean) => [
  { id: 'openai-compatible', name: 'OpenAI image API', signIn: 'api-key', supported: true, selected: !placeholder, configured: true },
  { id: 'deterministic', name: 'Built-in placeholder', signIn: 'none', supported: true, selected: placeholder, configured: true },
  { id: 'jimeng', name: '即梦 (Jimeng) / Volcengine', signIn: 'api-key', supported: false, selected: false, configured: false, message: 'Not supported yet. Your 即梦 website login cannot be used.', guidance: JIMENG_GUIDANCE },
];
const PAID_MODELS = [
  { id: 'gpt-image-2.5-sunburst', name: 'GPT Image 2.5 Sunburst', version: '2.5', positioning: 'Newest, highest quality.', usd: { low: 0.0059, medium: 0.0132, high: 0.0527 } },
  { id: 'gpt-image-2', name: 'GPT Image 2', version: '2', positioning: 'Previous generation.', usd: { low: 0.006, medium: 0.053, high: 0.211 } },
];
declare global { interface Window { __cadre2dPaid?: { threshold: number; keyValid: boolean; readinessFails?: boolean; placeholder?: boolean }; __cadre2dFixture?: { files: Map<string, { bytes: Uint8Array; mime: string; mtime: number }>; revisions: Map<string, StudioRevision[]>; unlisted: Set<string>; generations: { method: string; model?: string }[]; spriteImports:{path:string;metadataPath:string;descriptor:unknown;thingId:string}[]; changeThings():void; scanError: string; nativeReadWait?: Promise<void>; nativeReadPending?: boolean; releaseNativeRead?: () => void; identity?: { machineId: string; sessionId?: string; contextId?: string; workspacePath?: string }; readonly resourceCalls: number; readonly writes: number; change(path: string): void } } }
