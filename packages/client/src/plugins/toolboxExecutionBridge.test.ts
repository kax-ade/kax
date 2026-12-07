import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { ToolboxExecutionActions } from './toolboxExecutionBridge.js';
import { TRIPO_AUTHORIZE, TRIPO_COIN_CONFIRM, TRIPO_COIN_REVIEW, TRIPO_REVIEW } from './tripoBridge.js';
import type { ToolboxExecution, ToolboxExecutionRepository } from './toolboxExecutions.js';
import type { GameCatalogueSupport } from './bundled/api.js';
import type { PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
const { call, download, confirm } = vi.hoisted(() => ({ call: vi.fn(), download: vi.fn(), confirm: vi.fn() }));
vi.mock('./hostRuntime.js', () => ({ requirePluginHostRuntime: () => ({ call, download, canWrite: () => true }) }));
vi.mock('./pluginConfirm.js', async original => ({
    ...await original<typeof import('./pluginConfirm.js')>(),
    confirmPluginAction: confirm,
}));
const id = '11111111-1111-4111-8111-111111111111', job = '22222222-2222-4222-8222-222222222222';
const identity: PluginMachineBridgeIdentity = { pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.toolbox', instanceId: 'toolbox', machineId: 'machine', workspacePath: '/game', sessionId: 'chat', contextId: 'local' };
const custody = { game: '', workspace: '/game', workspaceIdentity: { dev: '1', ino: '2' }, gameIdentity: { dev: '1', ino: '2' }, manifestSha256: 'a'.repeat(64) };
const signal = new AbortController().signal;
const scope = { game: '', expectedGameId: 'garden' };
function fixture() {
    let current = true, bound = 'owner', tripoReady = false;
    let tripoDispatchId: string, coinReview: Record<string, unknown>;
    const request = { id, operation: 'image-generate', prompt: 'A gardener', input: '', inputVersion: null, placement: 'reference', thingId: '', parameters: {} };
    const rows: ToolboxExecution[] = [];
    const repository: ToolboxExecutionRepository = { list: vi.fn(async (key) => structuredClone(rows.filter(r => r.key === key))), begin: vi.fn(async (receipt) => { if (rows.some(r => r.key === receipt.key && r.requestId === receipt.requestId))
            throw new Error('duplicate'); rows.push(structuredClone(receipt)); }), update: vi.fn(async (key, id, patch) => { const row = rows.find(r => r.id === id && r.key === key); if (!row)
            throw new Error('missing'); Object.assign(row, patch); return structuredClone(row); }) };
    const support: GameCatalogueSupport = { scope: () => bound, current: () => current, providerReady: () => true, prepare: () => true, open: async () => true };
    const actions = new ToolboxExecutionActions(support, repository);
    const seen: string[] = [];
    call.mockImplementation(async (who, method, params) => {
        seen.push(method);
        let value: unknown;
        if (method === 'toolbox.request')
            value = { gameId: 'garden', root: '/game', custody, request: structuredClone(request) };
        else if (method === 'toolbox.read')
            value = { gameId: 'garden', root: '/game', custody, version: 'index' };
        else if (method === 'nativeImages.readiness')
            value = { ready: true, plan: 'ChatGPT', accountRevision: 'subscription' };
        else if (method === 'nativeImages.start') {
            expect(rows).toHaveLength(1);
            expect(rows[0]!.phase).toBe('dispatching');
            expect(params.expectedToolboxCustody).toEqual(custody);
            expect(params.expectedAccountRevision).toBe('subscription');
            expect(who.pluginId).toBe('cadre.asset-studio');
            value = { id: job, status: 'running' };
        }
        else if (method === 'nativeImages.get')
            value = { id: job, status: 'completed', result: { bytes: 3, sha256: 'a'.repeat(64) } };
        else if (method === 'readiness' && who.pluginId === 'cadre.tripo')
            value = { ready: tripoReady, connected: tripoReady, accountId: 'tripo-account' };
        else if (method === TRIPO_REVIEW) {
            tripoDispatchId = params.id;
            value = { token: 'a'.repeat(32), prompt: request.prompt.trim(), faces: params.faces, public: true,
                root: '/game', sessionId: 'chat', account: { accountId: 'tripo-account', email: 'owner@example.test' } };
        }
        else if (method === TRIPO_AUTHORIZE)
            value = { id: tripoDispatchId, accountId: 'tripo-account' };
        else if (method === TRIPO_COIN_REVIEW) {
            coinReview = params;
            value = { ...params, token: 'b'.repeat(32), tripoAccountId: 'tripo-account', zeroAccountId: 'account', server: 'local' };
        }
        else if (method === TRIPO_COIN_CONFIRM) {
            expect(coinReview).toMatchObject({ request: { operation: 'tripo.text', expectedCoinCost: 10, expectedToolboxCustody: custody } });
            value = { tripoException: job };
        }
        else if (method === 'readiness')
            value = { ready: true, model: 'image', providerRevision: 'revision' };
        else if (method === 'estimate')
            value = { paid: true, known: true, usd: 0.1 };
        else if (method === 'createProject')
            value = { id: 'project' };
        else if (method === 'createAsset' || method === 'editAsset' || method === 'startOperation')
            value = { id: 'operation', status: 'queued' };
        else if (method === 'getOperation')
            value = { id: 'operation', projectId: 'project', status: 'completed', resultVersionId: 'version' };
        else if (method === 'importPath')
            value = { operations: [{ kind: 'import', resultVersionId: 'source' }] };
        else if (method === 'view.open')
            value = { viewGeneration: 1 };
        else if (method === 'view.reset')
            value = {};
        else if (method === 'generation.capabilities')
            value = { cost: 10, server: 'local', accountId: 'account', coins: 100 };
        else if (method === 'generation.allowance')
            value = { server: 'local', accountId: 'account', authorizationCurrent: true, allowance: { active: true, remaining: 30 } };
        else if (method === 'generation.submit' && who.pluginId === 'cadre.tripo') {
            expect(rows[0]).toMatchObject({ id: params.id, route: 'tripo', phase: 'dispatching' });
            value = { id: params.id, accountId: 'tripo-account', status: 'working' };
        }
        else if (method === 'generation.submit') {
            expect(rows).toHaveLength(1);
            value = { request: { jobId: 'genjob_actual', status: 'queued' }, job: { assets: [] } };
        }
        else if (method === 'generation.job')
            value = { request: { jobId: 'genjob_actual', status: 'completed' }, job: { assets: ['genasset_actual'] } };
        else
            throw new Error(`Unexpected method ${method}`);
        return { ok: true, value };
    });
    return { actions, request, rows, repository, seen, support, set current(value: boolean) { current = value; },
        set bound(value: string) { bound = value; }, set tripoReady(value: boolean) { tripoReady = value; } };
}
beforeEach(() => { vi.stubGlobal('crypto', webcrypto); confirm.mockResolvedValue(true); });
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });
it('automatically reviews and sends a text model through the ready Tripo account', async () => {
    const f = fixture();
    f.tripoReady = true;
    f.request.operation = 'tripo.text';
    f.request.prompt = '\u0085A gardener\u0085';
    f.request.parameters = { faces: 10000 };
    const impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, params) => {
        const answer = await impl(who, method, params);
        if (method === TRIPO_REVIEW) answer.value.prompt = 'A gardener';
        return answer;
    });
    await expect(f.actions.start({ ...scope, id, route: 'auto' }, identity, signal))
        .resolves.toMatchObject({ route: 'tripo', accountId: 'tripo-account', phase: 'tracked', status: 'working' });
    expect(confirm.mock.calls[0]?.[0].params.text).toContain('PUBLIC');
    expect(f.seen).not.toContain('view.open');
});

it.each([
    { account: { accountId: '', email: 'owner@example.test' } },
    { account: { email: 'owner@example.test' } },
    { token: '' },
    { prompt: 'Different prompt' },
    { faces: 9000 },
    { sessionId: 'other-chat' },
    { root: '/other-workspace' },
])('rejects a mismatched Tripo review before presenting consent (%j)', async review => {
    const f = fixture(), impl = call.getMockImplementation()!;
    f.request.operation = 'tripo.text';
    call.mockImplementation(async (who, method, params) => {
        const answer = await impl(who, method, params);
        return method === TRIPO_REVIEW ? { ...answer, value: { ...answer.value, ...review } } : answer;
    });
    await expect(f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal)).rejects.toThrow('Invalid native Tripo review');
    expect(confirm).not.toHaveBeenCalled();
    expect(f.rows).toEqual([]);
    expect(f.seen).not.toContain(TRIPO_AUTHORIZE);
});

it.each(['expiry', 'account', 'job'])('keeps the draft reusable when Tripo approval fails (%s)', async failure => {
    const f = fixture(), impl = call.getMockImplementation()!;
    f.request.operation = 'tripo.text';
    call.mockImplementation(async (who, method, params) => {
        const answer = await impl(who, method, params);
        if (method !== TRIPO_AUTHORIZE) return answer;
        if (failure === 'expiry') return { ok: false, error: { message: 'Tripo approval expired' } };
        const field = failure === 'account' ? 'accountId' : 'id';
        return { ...answer, value: { ...answer.value, [field]: 'different' } };
    });
    await expect(f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal)).rejects.toThrow(/Tripo approval/);
    expect(f.rows).toEqual([]);
    expect(f.seen).not.toContain('generation.submit');
    call.mockImplementation(impl);
    await expect(f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal)).resolves.toMatchObject({ route: 'tripo', phase: 'tracked' });
});

it.each([
    { input: 'source.png' },
    { inputAssetId: 'genasset_example' },
    { references: [{ inputAssetId: 'genasset_example' }] },
    { parameters: { other: true } },
    { parameters: { keepPrivate: 'true' } },
    { parameters: { faces: 10 } },
])('offers the reviewed coin route when automatic Tripo cannot use the saved inputs (%j)', async fields => {
    const f = fixture();
    f.tripoReady = true;
    Object.assign(f.request, { operation: 'tripo.text', ...fields });
    await expect(f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal)).rejects.toThrow('supported text-model options');
    await expect(f.actions.start({ ...scope, id, route: 'auto' }, identity, signal))
        .resolves.toMatchObject({ route: 'gear-zero', phase: 'tracked', tripoException: job });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[1]?.[0].params.text).toContain('inputs or options that Tripo Membership does not support');
    expect(f.seen).not.toContain(TRIPO_REVIEW);
});

it.each(['source', 'custody', 'price', 'account'])('rechecks %s after the coin-route exception confirmation', async changed => {
    const f = fixture(), impl = call.getMockImplementation()!;
    f.tripoReady = true;
    f.request.operation = 'tripo.text';
    confirm.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        if (changed === 'source') f.request.prompt = 'Changed draft';
        call.mockImplementation(async (who, method, params) => {
            if (changed === 'custody' && method === 'toolbox.request')
                return { ok: true, value: { gameId: 'garden', root: '/game', custody: { ...custody, manifestSha256: 'b'.repeat(64) }, request: f.request } };
            if (method === 'generation.capabilities' && ['price', 'account'].includes(changed))
                return { ok: true, value: { cost: changed === 'price' ? 11 : 10, server: 'local', accountId: changed === 'account' ? 'different' : 'account', coins: 100 } };
            return impl(who, method, params);
        });
        return true;
    });
    await expect(f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal)).rejects.toThrow('changed');
    expect(f.rows).toEqual([]);
    expect(f.seen).not.toContain('generation.submit');
});

it('requires the exact Gear Zero exception and leaves a declined request reusable', async () => {
    const f = fixture();
    f.tripoReady = true;
    f.request.operation = 'tripo.text';
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal))
        .resolves.toEqual({ cancelled: true });
    expect(f.rows).toEqual([]);
    expect(f.seen).not.toContain('generation.submit');
    await expect(f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal))
        .resolves.toMatchObject({ route: 'gear-zero', tripoException: job, phase: 'tracked' });
    const submissions = call.mock.calls.filter(([, method]) => method === 'generation.submit');
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.[2]).toMatchObject({ tripoException: job, expectedCoinCost: 10 });
});
it('persists intent before native dispatch, tracks real callbacks and refuses duplicate admitted requests', async () => {
    const f = fixture();
    const result = await f.actions.start({ ...scope, id, route: 'native', jobId: 'forged', status: 'completed' }, identity, signal);
    expect(result).toMatchObject({ phase: 'tracked', status: 'running', jobId: job });
    expect(confirm).toHaveBeenCalledOnce();
    expect(call.mock.calls.find(row => row[1] === 'nativeImages.start')![2]).not.toHaveProperty('jobId');
    const refreshed = await f.actions.refresh({ ...scope, id: f.rows[0]!.id, jobId: 'forged' }, identity, signal);
    expect(refreshed).toMatchObject({ status: 'completed', jobId: job });
    await expect(f.actions.start({ ...scope, id, route: 'native' }, identity, signal)).rejects.toThrow('already admitted');
    expect(f.seen.filter(s => s === 'nativeImages.start')).toHaveLength(1);
});
it.each(['cancel', 'scope', 'source', 'directory', 'provider'])('refuses %s changes during host review before dispatch', async (change) => {
    const f = fixture();
    confirm.mockImplementationOnce(async () => { if (change === 'cancel')
        return false; if (change === 'scope')
        f.bound = 'other'; if (change === 'source')
        f.request.prompt = 'different'; if (change === 'directory') {
        const original = call.getMockImplementation()!;
        call.mockImplementation(async (who, method, p) => method === 'toolbox.request' ? { ok: true, value: { gameId: 'garden', root: '/game', custody: { ...custody, gameIdentity: { dev: '1', ino: 'changed' } }, request: f.request } } : original(who, method, p));
    } if (change === 'provider')
        f.support.providerReady = () => false; return true; });
    const pending = f.actions.start({ ...scope, id, route: 'native' }, identity, signal);
    if (change === 'cancel')
        expect(await pending).toEqual({ cancelled: true });
    else
        await expect(pending).rejects.toThrow(/changed|Enable/);
    expect(f.rows).toHaveLength(0);
    expect(f.seen).not.toContain('nativeImages.start');
});
it('blocks when persistent intent cannot be flushed, and lost provider replies remain uncertain without replay', async () => {
    const f = fixture();
    vi.mocked(f.repository.begin).mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(f.actions.start({ ...scope, id, route: 'native' }, identity, signal)).rejects.toThrow('disk unavailable');
    expect(f.seen).not.toContain('nativeImages.start');
    const impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, p) => { if (method === 'nativeImages.start')
        throw new Error('lost dispatch reply' + 'x'.repeat(1000)); return impl(who, method, p); });
    await expect(f.actions.start({ ...scope, id, route: 'native' }, identity, signal)).rejects.toThrow('lost dispatch');
    expect(f.rows[0]).toMatchObject({ phase: 'uncertain', status: 'uncertain' });
    expect(f.rows[0]!.error!.length).toBe(512);
    await expect(f.actions.start({ ...scope, id, route: 'native' }, identity, signal)).rejects.toThrow('already admitted');
});
it('uses reviewed API model/revision, local digest and actual operation identity', async () => {
    const f = fixture();
    f.request.operation = 'image-edit';
    f.request.input = 'assets/source.png';
    Object.assign(f.request, { inputVersion: 'a'.repeat(64) });
    await f.actions.start({ ...scope, id, route: 'api' }, identity, signal);
    expect(f.rows[0]).toMatchObject({ projectId: 'project', jobId: 'operation' });
    expect(call.mock.calls.find(row => row[1] === 'editAsset')![2]).toMatchObject({ projectId: 'project', versionId: 'source', model: 'image', expectedProviderRevision: 'revision' });
    expect(call.mock.calls.find(row => row[1] === 'importPath')![2]).toMatchObject({ expectedFileSha256: 'a'.repeat(64) });
    expect(await f.actions.refresh({ ...scope, id: f.rows[0]!.id }, identity, signal)).toMatchObject({ resultVersionId: 'version', status: 'completed' });
});
it('rechecks original chat before API source import after asynchronous project allocation', async () => {
    const f = fixture();
    f.request.operation = 'image-edit';
    f.request.input = 'assets/source.png';
    const impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, p) => { const value = await impl(who, method, p); if (method === 'createProject')
        f.current = false; return value; });
    await expect(f.actions.start({ ...scope, id, route: 'api' }, identity, signal)).rejects.toThrow('original writable chat');
    expect(f.seen).not.toContain('importPath');
    expect(f.seen).not.toContain('editAsset');
});
it('tracks actual model/video/audio operations through native allowance and never trusts frame job IDs', async () => {
    for (const operation of ['tripo.text', 'seedance.text', 'elevenlabs.sfx', 'elevenlabs.music', 'elevenlabs.tts']) {
        const f = fixture();
        f.request.operation = operation;
        await f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal);
        const submit = call.mock.calls.filter(row => row[1] === 'generation.submit').at(-1)!;
        expect(submit[2]).toMatchObject({ operation, expectedCoinCost: 10, expectedAccountId:'account',environment:'local', requestId: f.rows[0]!.id.replaceAll('-', '') });
        expect(f.rows[0]).toMatchObject({ jobId: 'genjob_actual', accountId: 'account' });
        expect(await f.actions.refresh({ ...scope, id: f.rows[0]!.id, jobId: 'forged' }, identity, signal)).toMatchObject({ assets: ['genasset_actual'], status: 'completed' });
    }
});
it('rejects unsupported route combinations, missing provider, insufficient allowance and account changes', async () => {
    const f = fixture();
    f.request.operation = 'seedance.text';
    await expect(f.actions.start({ ...scope, id, route: 'native' }, identity, signal)).rejects.toThrow('does not execute');
    f.support.providerReady = () => false;
    await expect(f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal)).rejects.toThrow('Enable');
    f.support.providerReady = () => true;
    const impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, p) => method === 'generation.allowance' ? { ok: true, value: { authorizationCurrent: true, allowance: { active: true, remaining: 0 } } } : impl(who, method, p));
    await expect(f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal)).rejects.toThrow('sufficient finite allowance');
    expect(f.rows).toHaveLength(0);
});
it.each(['revision', 'price', 'account'])('rejects reviewed %s drift before any dispatch intent or provider effect', async (change) => {
    const f = fixture(), impl = call.getMockImplementation()!;
    f.request.operation = change === 'revision' ? 'image-generate' : 'seedance.text';
    confirm.mockImplementationOnce(async () => { call.mockImplementation(async (who, method, p) => { if (change === 'revision' && method === 'readiness')
        return { ok: true, value: { ready: true, model: 'other', providerRevision: 'new' } }; if (method === 'generation.capabilities')
        return { ok: true, value: { cost: change === 'price' ? 11 : 10, server: 'local', accountId: change === 'account' ? 'different' : 'account', coins: 100 } }; return impl(who, method, p); }); return true; });
    await expect(f.actions.start({ ...scope, id, route: change === 'revision' ? 'api' : 'gear-zero' }, identity, signal)).rejects.toThrow(/changed/);
    expect(f.rows).toHaveLength(0);
    expect(f.seen).not.toContain('generation.submit');
    expect(f.seen).not.toContain('createProject');
});
it('copies native bytes only after fingerprint verification into reference staging and immutable snapshot, with a separate game import', async () => {
    const f = fixture();
    await f.actions.start({ ...scope, id, route: 'native' }, identity, signal);
    await f.actions.refresh({ ...scope, id: f.rows[0]!.id }, identity, signal);
    const destination = `references/imported/039058c6f2c0-toolbox-${f.rows[0]!.id}-0.png`;
    const bytes = new Uint8Array([1, 2, 3]), sha = Array.from(new Uint8Array(await webcrypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join(''), impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, p) => { if (method === 'nativeImages.get')
        return { ok: true, value: { id: job, status: 'completed', result: { bytes: 3, sha256: sha } } }; if (method === 'nativeImages.read')
        return { ok: true, value: { offset: 0, total: 3, sha256: sha, base64: 'AQID' } }; if (method === 'catalogue.import.begin') {
        expect(p.expectedToolboxCustody).toEqual(custody);
        return { ok: true, value: { id: 'upload' } };
    } if (method === 'catalogue.import.chunk') {
        expect(p.base64).toBe('AQID');
        return { ok: true, value: { received: 3 } };
    } if (method === 'catalogue.import.finish') {
        expect(p.reference).toBe(true);
        return { ok: true, value: { path: destination, version: sha } };
    } if (method === 'toolbox.record') {
        expect(p.path).toBe(destination);
        expect(p.placement).toBe('reference');
        expect(p.requestId).toBe(id);
        return { ok: true, value: { recorded: true, result: { id: job, path: '.cadre/toolbox/results/result.png' } } };
    } return impl(who, method, p); });
    expect(await f.actions.copy({ ...scope, id: f.rows[0]!.id, path: 'assets/forged.png' }, identity, signal)).toMatchObject({ recorded: true, copiedPath: destination });
    expect(f.rows[0]!.copies).toEqual([{ source: job, path: destination, snapshotId: job }]);
    expect(call.mock.calls.some(row => row[1] === 'toolbox.import')).toBe(false);
    await expect(f.actions.copy({ ...scope, id: f.rows[0]!.id }, identity, signal)).rejects.toThrow('copy destination is retained');
});
it('refuses corrupt downloaded native bytes before starting local staging', async () => {
    const f = fixture();
    await f.actions.start({ ...scope, id, route: 'native' }, identity, signal);
    await f.actions.refresh({ ...scope, id: f.rows[0]!.id }, identity, signal);
    const impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, p) => method === 'nativeImages.read' ? { ok: true, value: { offset: 0, total: 3, sha256: 'a'.repeat(64), base64: 'AQID' } } : impl(who, method, p));
    await expect(f.actions.copy({ ...scope, id: f.rows[0]!.id }, identity, signal)).rejects.toThrow('fingerprint');
    expect(call.mock.calls.some(row => row[1] === 'catalogue.import.begin')).toBe(false);
});
it('bounds history pages under the bridge byte ceiling and excludes internal custody/ledger keys',async()=>{
 const f=fixture();await f.actions.start({...scope,id,route:'native'},identity,signal);const base=f.rows[0]!;f.rows.splice(0,1,...Array.from({length:64},(_,n)=>({...base,id:`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`,requestId:`request-${n}`,operation:'x'.repeat(256),status:'x'.repeat(256),jobId:'x'.repeat(256),error:'x'.repeat(1000),assets:Array.from({length:16},(_,i)=>`genasset_${i}`),copies:Array.from({length:16},()=>({source:'x'.repeat(128),path:'x'.repeat(512),snapshotId:job}))})));
 const page=await f.actions.list(scope,identity,signal);expect(page.executions).toHaveLength(4);expect(page.next).toBe(4);expect(page.total).toBe(64);expect(new TextEncoder().encode(JSON.stringify(page)).length).toBeLessThan(64*1024);expect(page.executions[0]).not.toHaveProperty('key');expect(page.executions[0]).not.toHaveProperty('fingerprint');expect((await f.actions.list({...scope,offset:60},identity,signal)).next).toBeNull();
});

it('flushes the copy recovery destination before a file write with a lost finish reply', async()=>{
 const f=fixture();await f.actions.start({...scope,id,route:'native'},identity,signal);await f.actions.refresh({...scope,id:f.rows[0]!.id},identity,signal);
 const sha='039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81',impl=call.getMockImplementation()!;
 call.mockImplementation(async(who,method,p)=>{
  if(method==='nativeImages.get')return {ok:true,value:{id:job,status:'completed',result:{bytes:3,sha256:sha}}};
  if(method==='nativeImages.read')return {ok:true,value:{offset:0,total:3,sha256:sha,base64:'AQID'}};
  if(method==='catalogue.import.begin'){expect(f.rows[0]!.copies?.[0]?.path).toMatch(/^references\/imported\/039058c6f2c0-toolbox-/);return {ok:true,value:{id:'upload'}};}
  if(method==='catalogue.import.chunk')return {ok:true,value:{received:3}};
  if(method==='catalogue.import.finish')throw new Error('lost finish reply');
  return impl(who,method,p);
 });
 await expect(f.actions.copy({...scope,id:f.rows[0]!.id},identity,signal)).rejects.toThrow('lost finish reply');
 expect(f.rows[0]!.copies).toHaveLength(1);
 await expect(f.actions.copy({...scope,id:f.rows[0]!.id},identity,signal)).rejects.toThrow(f.rows[0]!.copies![0]!.path);
 expect(call.mock.calls.filter(row=>row[1]==='catalogue.import.finish')).toHaveLength(1);
});

it('uses automatic funding with zero finite remainder and retains it for reads after Settings disable', async () => {
    const f = fixture(), impl = call.getMockImplementation()!;
    f.request.operation = 'seedance.text';
    const automaticId = '33333333-3333-4333-8333-333333333333';
    let enabled = true;
    call.mockImplementation(async (who, method, params) => {
        if (method === 'generation.allowance') {
            if (!enabled) expect(params.automaticId).toBe(automaticId);
            return {ok:true,value:{server:'local',accountId:'account',automaticId,authorizationCurrent:enabled,allowance:{active:true,unlimited:true,remaining:0}}};
        }
        return impl(who, method, params);
    });
    await f.actions.start({...scope,id,route:'gear-zero'},identity,signal);
    expect(f.rows[0]!.funding).toEqual({automaticId});
    expect(call.mock.calls.find(row=>row[1]==='generation.submit')![2].expectedFunding).toEqual({automaticId});
    enabled=false;
    await f.actions.refresh({...scope,id:f.rows[0]!.id},identity,signal);
    expect(call.mock.calls.filter(row=>row[1]==='generation.job').at(-1)![2].automaticId).toBe(automaticId);
    expect(confirm).toHaveBeenCalledOnce();
});

it('free-first refuses a paid fallback when the owner declines and never dispatches', async () => {
    const f = fixture();
    f.request.operation = 'tripo.text';
    confirm.mockResolvedValueOnce(false);
    const result = await f.actions.freeFirst({
        operation: 'tripo.text',
        candidates: [{ provider: 'gear-zero', available: true, free: false, model: 'tripo' }],
    }, identity, signal);
    expect(result).toEqual({ cancelled: true, kind: 'model' });
    expect(confirm).toHaveBeenCalledOnce();
    expect(f.seen).not.toContain('generation.submit');
    expect(f.rows).toHaveLength(0);
});

it('free-first treats a forged free Gear Zero hint as paid', async () => {
    const f = fixture();
    confirm.mockResolvedValueOnce(false);
    const result = await f.actions.freeFirst({ operation: 'image-generate', candidates: [{ provider: 'gear-zero', available: true, free: true }] }, identity, signal);
    expect(result).toEqual({ cancelled: true, kind: 'image' });
    expect(confirm).toHaveBeenCalledOnce();
});

it('free-first chooses ChatGPT before Gear Zero without a paid confirmation', async () => {
    const f = fixture();
    const result = await f.actions.freeFirst({
        operation: 'image-generate',
        candidates: [
            { provider: 'gear-zero', available: true, free: false, model: 'gemini' },
            { provider: 'chatgpt', available: true, free: true, model: 'gpt-image' },
        ],
    }, identity, signal);
    expect(result).toEqual({ kind: 'image', provider: 'chatgpt', model: 'gpt-image', free: true });
    expect(confirm).not.toHaveBeenCalled();
});

it('free-first treats malformed native readiness as unavailable', async () => {
    const f = fixture();
    const implementation = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, params) => method === 'nativeImages.readiness'
        ? ({ ok: true, value: { ready: true } } as never)
        : implementation(who, method, params));
    confirm.mockResolvedValueOnce(false);
    const result = await f.actions.freeFirst({ operation: 'image-generate', candidates: [
        { provider: 'chatgpt', available: true, free: true, model: 'gpt-image' },
        { provider: 'gear-zero', available: true, free: false, model: 'gemini' },
    ] }, identity, signal);
    expect(result).toEqual({ cancelled: true, kind: 'image' });
    expect(confirm).toHaveBeenCalledOnce();
});

it('free-first probes host Blender, action-library, and refuses forged Freesound hints', async () => {
    const f = fixture();
    const impl = call.getMockImplementation()!;
    call.mockImplementation(async (who, method, params) => {
        if (method === 'blender.program.discover') return { ok: true, value: { selected: { available: true }, candidates: [] } };
        return impl(who, method, params);
    });
    const modelChoice = await f.actions.freeFirst({
        operation: 'tripo.text',
        candidates: [
            { provider: 'blender', available: false, free: true },
            { provider: 'action-library', available: false, free: true },
            { provider: 'gear-zero', available: true, free: false, model: 'tripo.text' },
        ],
    }, identity, signal);
    expect(modelChoice).toEqual({ kind: 'model', provider: 'blender', free: true });
    expect(confirm).not.toHaveBeenCalled();

    // Action library is available via host game-design assets plugin.
    const actionChoice = await f.actions.freeFirst({
        operation: 'sprite-grid',
        candidates: [
            { provider: 'action-library', available: false, free: true },
            { provider: 'gear-zero', available: true, free: false, model: 'sprite-grid' },
        ],
    }, identity, signal);
    expect(actionChoice).toEqual({ kind: 'action', provider: 'action-library', free: true });

    // Forged freesound hint cannot bypass paid fallback when no Freesound provider is installed.
    f.support.providerReady = (_who, pluginId) => pluginId !== 'cadre.freesound';
    confirm.mockResolvedValueOnce(false);
    const soundChoice = await f.actions.freeFirst({
        operation: 'elevenlabs.sfx',
        candidates: [
            { provider: 'freesound', available: true, free: true },
            { provider: 'gear-zero', available: true, free: false, model: 'elevenlabs.sfx' },
        ],
    }, identity, signal);
    expect(soundChoice).toEqual({ cancelled: true, kind: 'sound' });
    expect(confirm).toHaveBeenCalledOnce();
});

it('routes direct Tripo image, multiview, simplify, and retexture operations through host review', async () => {
    const f = fixture();
    const impl = call.getMockImplementation()!;
    const tripoReviews: Record<string, unknown>[] = [];
    let reviewSha = 'a'.repeat(64);
    call.mockImplementation(async (who, method, params) => {
        if (method === 'readiness' && who.pluginId === 'cadre.tripo') return { ok: true, value: { ready: true, connected: true, accountId: 'tripo-1' } };
        if (method === 'cadre-plugin-bridge.tripo.review') {
            tripoReviews.push(params);
            const pics = Array.isArray(params.pictures)
                ? (params.pictures as { path: string }[]).map(pic => ({ path: pic.path, sha256: reviewSha, bytes: 128, format: 'png' }))
                : [];
            return {
                ok: true,
                value: {
                    token: 'b'.repeat(32),
                    account: { accountId: 'tripo-1', email: 'owner@example.test', membership: 'pro', credits: 40 },
                    tool: params.tool,
                    prompt: String(params.prompt ?? '').trim(),
                    faces: params.faces,
                    public: false,
                    pictures: pics,
                    modelProject: params.modelProject ?? null,
                    root: '/game',
                    sessionId: 'chat',
                },
            };
        }
        if (method === 'cadre-plugin-bridge.tripo.authorize') return { ok: true, value: { id: tripoReviews.at(-1)!.id, accountId: 'tripo-1', status: 'approved' } };
        if (method === 'generation.submit' && who.pluginId === 'cadre.tripo') return { ok: true, value: { id: params.id, accountId: 'tripo-1', status: 'working' } };
        return impl(who, method, params);
    });

    // Local image -> image-model via auto route, binding exact SHA-256 fingerprint
    f.request.operation = 'tripo.image';
    f.request.prompt = 'wooden bird';
    f.request.input = 'assets/bird.png';
    (f.request as { inputVersion: string | null }).inputVersion = 'a'.repeat(64);
    await f.actions.start({ ...scope, id, route: 'auto' }, identity, signal);
    expect(tripoReviews.at(-1)).toMatchObject({ tool: 'image-model', pictures: [{ path: 'assets/bird.png' }] });
    expect(f.rows.at(-1)!.route).toBe('tripo');

    // Mismatched fingerprint from native Tripo review must refuse before confirmation/authorization
    f.rows.length = 0;
    reviewSha = 'f'.repeat(64);
    await expect(f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal)).rejects.toThrow('Invalid native Tripo review');
    reviewSha = 'a'.repeat(64);

    // 4-view local multiview -> multiview-model in [front, back, left, right] order
    f.rows.length = 0;
    f.request.operation = 'tripo.multiview';
    f.request.prompt = 'wooden bird views';
    f.request.input = '';
    f.request.inputVersion = null;
    (f.request as Record<string, unknown>).references = [
        { view: 'right', inputPath: 'assets/r.png', expectedInputSha256: 'a'.repeat(64) },
        { view: 'front', inputPath: 'assets/f.png', expectedInputSha256: 'a'.repeat(64) },
        { view: 'left', inputPath: 'assets/l.png', expectedInputSha256: 'a'.repeat(64) },
        { view: 'back', inputPath: 'assets/b.png', expectedInputSha256: 'a'.repeat(64) },
    ];
    await f.actions.start({ ...scope, id, route: 'auto' }, identity, signal);
    expect(tripoReviews.at(-1)).toMatchObject({
        tool: 'multiview-model',
        pictures: [
            { path: 'assets/f.png' },
            { path: 'assets/b.png' },
            { path: 'assets/l.png' },
            { path: 'assets/r.png' },
        ],
    });
    expect(f.rows.at(-1)!.route).toBe('tripo');
    delete (f.request as Record<string, unknown>).references;

    // Simplify -> tripo.lowpoly with modelProject (explicit tripo only; auto refused)
    f.rows.length = 0;
    f.request.operation = 'tripo.lowpoly';
    f.request.prompt = '';
    f.request.input = '';
    f.request.inputVersion = null;
    f.request.parameters = { modelProject: 'project-1', faces: 1500 };
    await expect(f.actions.start({ ...scope, id, route: 'auto' }, identity, signal)).rejects.toThrow('Automatic Tripo selection');
    await f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal);
    expect(tripoReviews.at(-1)).toMatchObject({ tool: 'simplify', modelProject: 'project-1', faces: 1500 });

    // Retexture -> tripo.texture with modelProject
    f.rows.length = 0;
    f.request.operation = 'tripo.texture';
    f.request.parameters = { modelProject: 'project-1' };
    await f.actions.start({ ...scope, id, route: 'tripo' }, identity, signal);
    expect(tripoReviews.at(-1)).toMatchObject({ tool: 'retexture', modelProject: 'project-1' });
});

it('requires a Tripo coin exception when choosing Gear Zero for local tripo.image while Tripo is ready', async () => {
    const f = fixture();
    const impl = call.getMockImplementation()!;
    f.request.operation = 'tripo.image';
    f.request.prompt = 'bird';
    f.request.input = 'assets/bird.png';
    (f.request as { inputVersion: string | null }).inputVersion = 'a'.repeat(64);
    const exceptionId = '33333333-3333-4333-8333-333333333333';
    call.mockImplementation(async (who, method, params) => {
        if (method === 'readiness' && who.pluginId === 'cadre.tripo') return { ok: true, value: { ready: true, connected: true, accountId: 'tripo-1' } };
        if (method === 'cadre-plugin-bridge.tripo.coin.review') {
            return { ok: true, value: { token: 'c'.repeat(32), request: params.request, reason: params.reason, detail: params.detail, tripoAccountId: 'tripo-1', zeroAccountId: 'account', server: 'local' } };
        }
        if (method === 'cadre-plugin-bridge.tripo.coin.confirm') return { ok: true, value: { tripoException: exceptionId } };
        return impl(who, method, params);
    });
    await f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal);
    const submitted = call.mock.calls.find(row => row[1] === 'generation.submit' && row[0].pluginId === 'cadre.gear-zero-assets')!;
    expect(submitted[2].tripoException).toBe(exceptionId);
    expect(confirm).toHaveBeenCalledTimes(2);
});

it('allows native Codex route for gemini.generate and discloses free ChatGPT readiness on Gear Zero fallback', async () => {
    const f = fixture();
    f.request.operation = 'gemini.generate';
    f.request.prompt = 'a cozy lantern';
    await f.actions.start({ ...scope, id, route: 'native' }, identity, signal);
    expect(f.rows[0]!.route).toBe('native');

    f.rows.length = 0;
    confirm.mockClear();
    await f.actions.start({ ...scope, id, route: 'gear-zero' }, identity, signal);
    expect(confirm.mock.calls[0]![0].params.text).toContain('Free native Codex/ChatGPT image generation is currently ready');
});

it('retains finite and message funding identities across later native funding changes', async () => {
    for (const messageId of [undefined,'44444444-4444-4444-8444-444444444444']) {
        const f=fixture(),impl=call.getMockImplementation()!;f.request.operation='tripo.text';
        call.mockImplementation(async(who,method,params)=>{
            const result=await impl(who,method,params);
            if(method==='generation.allowance' && messageId)result.value.messageId=messageId;
            return result;
        });
        await f.actions.start({...scope,id,route:'gear-zero'},identity,signal);
        const funding=messageId?{messageId}:{originalFinite:true};
        expect(f.rows[0]!.funding).toEqual(funding);
        await f.actions.refresh({...scope,id:f.rows[0]!.id},identity,signal);
        expect(call.mock.calls.filter(row=>row[1]==='generation.job').at(-1)![2]).toMatchObject(funding);
    }
});
it('uses the original native request for legacy receipts without a funding field', async () => {
 const f=fixture(),impl=call.getMockImplementation()!;f.request.operation='tripo.text';
 await f.actions.start({...scope,id,route:'gear-zero'},identity,signal);
 delete f.rows[0]!.funding;
 call.mockImplementation(async(who,method,params)=>{
  if(method==='generation.allowance'||method==='generation.job')expect(params.originalRequestId).toBe(f.rows[0]!.id.replaceAll('-',''));
  return impl(who,method,params);
 });
 await f.actions.refresh({...scope,id:f.rows[0]!.id},identity,signal);
 expect(f.rows[0]!.status).toBe('completed');
});
