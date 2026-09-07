import type { PluginHostRuntime } from '../plugins/hostRuntime.js';
// @ts-expect-error vendored pixel engine is JavaScript
import { createMoonlitCourierDemo } from '../../../../plugins/asset-studio/pixel/demo.js';
// @ts-expect-error vendored pixel engine is JavaScript
import { serializeAseprite } from '../../../../plugins/asset-studio/pixel/ase-codec.js';
function png(colour: string): Uint8Array { const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 96; const c = canvas.getContext('2d')!; c.fillStyle = colour; c.fillRect(24, 20, 80, 60); c.fillStyle = '#f2d6a7'; c.fillRect(44, 25, 40, 25); c.fillStyle = '#203349'; c.fillRect(50, 36, 5, 5); c.fillRect(72, 36, 5, 5); return Uint8Array.from(atob(canvas.toDataURL().split(',')[1]!), char => char.charCodeAt(0)); }
const fingerprint = (bytes: Uint8Array) => { let hash = 0; for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619); return `fixture-${hash >>> 0}`; };
export function withStudioWorkspace(runtime: PluginHostRuntime): PluginHostRuntime {
  const files = new Map([['art/hero.png', { bytes: png('#4d8b76'), mime: 'image/png', mtime: 1 }], ['art/item.png', { bytes: png('#ac6877'), mime: 'image/png', mtime: 1 }], ['courier.aseprite', { bytes: new Uint8Array(serializeAseprite(createMoonlitCourierDemo())), mime: 'application/octet-stream', mtime: 1 }]]);
  const staged = new Map<string, Uint8Array>(), tokens = new Map<string, Uint8Array>(), revisions = new Map<string, any[]>(), revisionBytes = new Map<string, Uint8Array>();
  const unlisted = new Set<string>();
  let id = 2000, writes = 0, resourceCalls = 0; const ok = (value: unknown) => ({ ok: true, value });
  const token = (bytes: Uint8Array, mime: string, filename: string) => { const key = (++id).toString(16).padStart(32, '0'); tokens.set(key, bytes); return { token: key, filename, mime, byteLength: bytes.length, expiresAt: new Date(Date.now() + 300000).toISOString() }; };
  window.__cadre2dFixture = { files, revisions, unlisted, get resourceCalls() { return resourceCalls; }, get writes() { return writes; }, change: path => { const file = files.get(path)!; file.bytes = png('#ff7100'); file.mtime++; } };
  return { ...runtime,
    stage: async (_identity, bytes) => { const path = `/workspace/.cadre/asset-studio/.import-tmp/${++id}`; staged.set(path, new Uint8Array(bytes)); return path; },
    download: async (identity, t) => tokens.has(t.token) ? { filename: t.filename, mime: t.mime, bytes: new Uint8Array(tokens.get(t.token)!) } : runtime.download(identity, t),
    call: async (identity, method, raw) => {
      window.__cadre2dFixture!.identity = identity;
      const p = (raw ?? {}) as any, file = files.get(p.path);
      if (method === 'resource.list' || method === 'resource.state') resourceCalls++;
      if (method === 'resource.list') return ok({ workspace: '/workspace', canWrite: true, truncated: false, files: [...files].filter(([path]) => !unlisted.has(path)).map(([path, f]) => ({ path, mime: f.mime, size: f.bytes.length, mtime: f.mtime })) });
      if (method === 'resource.state') return file ? ok({ path: p.path, mime: file.mime, size: file.bytes.length, fingerprint: fingerprint(file.bytes) }) : { ok: false, error: { code: 'ENOENT', message: 'File does not exist', recoverable: true } };
      if (method === 'resource.download') return ok(token(file!.bytes, file!.mime, p.path));
      if (method === 'document.history') return ok({ revisions: revisions.get(p.path) ?? [] });
      if (method === 'document.download') return ok(token(revisionBytes.get(p.revisionId)!, 'application/octet-stream', p.path + '.aseprite'));
      if (method === 'document.save') { const revision = { id: `revision-${++id}`, label: p.label, createdAt: new Date().toISOString() }; revisions.set(p.path, [revision, ...revisions.get(p.path) ?? []]); revisionBytes.set(revision.id, staged.get(p.stagedPath)!); staged.delete(p.stagedPath); return ok(revision); }
      if (method === 'resource.save') { if ((file ? fingerprint(file.bytes) : null) !== p.expectedFingerprint) return { ok: false, error: { code: 'CONFLICT', message: 'Source changed. Draft preserved.', recoverable: true } }; const bytes = staged.get(p.stagedPath)!; files.set(p.path, { bytes, mime: /aseprite$/.test(p.path) ? 'application/octet-stream' : 'image/png', mtime: (file?.mtime ?? 0) + 1 }); staged.delete(p.stagedPath); writes++; return ok({ path: p.path, fingerprint: fingerprint(bytes), saved: true }); }
      if (method === 'importPath') { staged.delete(p.path); return ok({ operations: [{ kind: 'import', resultVersionId: '2d-source' }] }); }
      if (['editAsset', 'createAsset', 'startOperation'].includes(method)) return ok({ id: '2d-operation', status: 'queued' });
      if (method === 'getOperation' && p.operationId === '2d-operation') return ok({ id: p.operationId, status: 'completed', resultVersionId: '2d-candidate' });
      if (method === 'downloadToken' && p.versionId === '2d-candidate') return ok(token(png('#5798bb'), 'image/png', 'candidate.png'));
      return runtime.call(identity, method, raw);
    },
  };
}
declare global { interface Window { __cadre2dFixture?: { files: Map<string, { bytes: Uint8Array; mime: string; mtime: number }>; revisions: Map<string, any[]>; unlisted: Set<string>; identity?: { machineId: string; sessionId?: string; contextId?: string; workspacePath?: string }; readonly resourceCalls: number; readonly writes: number; change(path: string): void } } }
