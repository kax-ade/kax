import { TRIPO_REVIEW, TRIPO_AUTHORIZE, tripoReviewText, reviewTripoCoinException } from './tripoBridge.js';
import { registerMachinePluginBridgeMethod, type PluginBridgeCallContext, type PluginMachineBridgeIdentity as Identity } from '../workbench/pluginBridge.js';
import { requirePluginHostRuntime } from './hostRuntime.js';
import { confirmPluginAction, TRIPO_CONFIRM_EFFECT } from './pluginConfirm.js';
import { grantGearZeroAllowance } from './gearZeroAllowance.js';
import { DownloadToken } from './assetStudioContract.js';
import type { GameCatalogueSupport } from './bundled/api.js';
import { IndexedToolboxExecutions, type ToolboxExecution, type ToolboxExecutionRepository, type ToolboxRoute } from './toolboxExecutions.js';
import { chooseFreeFirst, operationKind, type FreeFirstCandidate, type FreeFirstKind } from './freeFirstGeneration.js';
type ObjectValue = Record<string, unknown>;
type Draft = {
    id: string;
    operation: string;
    prompt: string;
    input: string;
    inputVersion: string | null;
    parameters?: ObjectValue;
    inputAssetId?: string;
    sourceAssetId?: string;
    sourceJobId?: string;
    references?: unknown;
    placement: string;
    thingId: string;
};
type Scope = {
    game: string;
    expectedGameId: string;
};
type Source = {
    gameId: string;
    root: string;
    custody: ObjectValue;
    request: Draft;
};
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
function object(value: unknown): ObjectValue { if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Toolbox execution request.'); return value as ObjectValue; }
function scope(raw: unknown): Scope { const p = object(raw); if (typeof p.game !== 'string' || p.game.length > 512 || p.game && p.game.split('/').some(s => !s || s === '.' || s === '..') || /[\\:\0]/.test(p.game) || typeof p.expectedGameId !== 'string' || !p.expectedGameId || p.expectedGameId.length > 160)
    throw new Error('Choose a valid Toolbox game.'); return { game: p.game, expectedGameId: p.expectedGameId }; }
const hash = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), b => b.toString(16).padStart(2, '0')).join('');
const fingerprint = (request: Draft) => hash(new TextEncoder().encode(JSON.stringify(request)));
const path = (s: Scope, input: string) => s.game ? `${s.game}/${input}` : input;
const apiSpec = (request: Draft) => request.operation === 'sprite-grid' ? { kind: 'animation', spec: { style: 'hd', frameCount: 4, columns: 4, rows: 1, fps: 8, loop: true, action: 'idle', direction: 'front', keyframeControl: false, whitespace: 0, centered: true, backgroundRemoval: 'none', ...request.parameters } } : request.operation === 'image-edit' ? { kind: 'edit', spec: { style: 'hd', speed: 'standard', backgroundRemoval: 'none', ...request.parameters } } : { kind: 'create', spec: { style: 'hd', assetType: 'prop', transparent: true, ...request.parameters } };
const target = (identity: Identity, route: ToolboxRoute): Identity => ({ ...identity, pluginId: route === 'tripo' ? 'cadre.tripo' : route === 'gear-zero' ? 'cadre.gear-zero-assets' : 'cadre.asset-studio', contributionId: route === 'tripo' ? 'cadre.tripo.editor' : route === 'gear-zero' ? 'cadre.gear-zero-assets.editor' : 'cadre.asset-studio.editor', instanceId: `toolbox-${identity.instanceId ?? 'pane'}` });
const done = (status: string) => ['completed', 'succeeded', 'failed', 'cancelled', 'interrupted', 'needs_attention'].includes(status);
// Match Rust str::trim, including Unicode whitespace.
const tripoPrompt = (prompt: string) => prompt.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
const DIRECT_TRIPO_OPERATIONS = new Set(['tripo.text', 'tripo.image', 'tripo.multiview', 'tripo.rig', 'tripo.animate', 'tripo.lowpoly', 'tripo.texture']);
const AUTO_TRIPO_OPERATIONS = new Set(['tripo.text', 'tripo.image', 'tripo.multiview']);
const NATIVE_IMAGE_OPERATIONS = new Set(['image-generate', 'image-edit', 'gemini.generate', 'gemini.edit']);
const TRIPO_RIGS = new Set(['biped', 'quadruped', 'hexapod', 'octopod', 'serpentine', 'aquatic']);
const TRIPO_ID = /^[A-Za-z0-9._-]{1,128}$/;
type OwnTripoSpec = {
    tool: 'text-model' | 'image-model' | 'multiview-model' | 'rig' | 'animate' | 'simplify' | 'retexture';
    prompt: string;
    faces: number;
    keepPrivate: boolean;
    pictures?: { path: string; expectedSha256: string }[];
    modelProject?: string;
    rig?: string;
    animations?: string[];
};
function validTripoAnimation(value: string, rig: string): boolean {
    const prefix = `preset:${rig}:`;
    if (!value.startsWith(prefix)) return false;
    const name = value.slice(prefix.length);
    if (rig === 'quadruped' || rig === 'hexapod' || rig === 'octopod') return name === 'walk';
    if (rig === 'serpentine' || rig === 'aquatic') return name === 'march';
    return false;
}
function localMultiviewReferences(request: Draft): { view: string; inputPath: string; expectedInputSha256: string }[] | null {
    if (!Array.isArray(request.references) || request.references.length !== 4) return null;
    const byView = new Map<string, { view: string; inputPath: string; expectedInputSha256: string }>();
    for (const raw of request.references) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const ref = raw as Record<string, unknown>;
        if (typeof ref.view !== 'string' || typeof ref.inputPath !== 'string' || !ref.inputPath
            || typeof ref.expectedInputSha256 !== 'string' || ref.inputAssetId || ref.inputId) return null;
        if (byView.has(ref.view)) return null;
        byView.set(ref.view, { view: ref.view, inputPath: ref.inputPath, expectedInputSha256: ref.expectedInputSha256 });
    }
    const ordered = (['front', 'back', 'left', 'right'] as const).map(view => byView.get(view));
    return ordered.every((item): item is { view: string; inputPath: string; expectedInputSha256: string } => Boolean(item)) ? ordered : null;
}
function isTripoCoinGated(request: Draft): boolean {
    if (request.operation === 'tripo.text') return true;
    if (request.operation === 'tripo.image') return Boolean(request.input) && !request.inputAssetId;
    if (request.operation === 'tripo.multiview') return localMultiviewReferences(request) !== null;
    return false;
}
function buildOwnTripoSpec(request: Draft, s: Scope): OwnTripoSpec | null {
    const prompt = tripoPrompt(request.prompt);
    if ([...prompt].length > 1000) return null;
    const params = request.parameters ?? {};
    const faces = params.faces ?? 5000;
    const keepPrivate = params.keepPrivate ?? true;
    if (typeof faces !== 'number' || !Number.isInteger(faces) || faces < 1000 || faces > 100000 || typeof keepPrivate !== 'boolean') return null;
    if (request.inputAssetId || request.sourceAssetId || request.sourceJobId) return null;
    if (request.operation === 'tripo.text') {
        const { faces: _f, keepPrivate: _k, ...other } = params;
        if (request.input || request.references || prompt.length === 0 || Object.keys(other).length > 0) return null;
        return { tool: 'text-model', prompt: request.prompt, faces, keepPrivate };
    }
    if (request.operation === 'tripo.image') {
        const { faces: _f, keepPrivate: _k, ...other } = params;
        if (!request.input || !request.inputVersion || request.references || Object.keys(other).length > 0) return null;
        return { tool: 'image-model', prompt: request.prompt, faces, keepPrivate, pictures: [{ path: path(s, request.input), expectedSha256: request.inputVersion }] };
    }
    if (request.operation === 'tripo.multiview') {
        const { faces: _f, keepPrivate: _k, ...other } = params;
        const refs = localMultiviewReferences(request);
        if (request.input || !refs || Object.keys(other).length > 0) return null;
        return { tool: 'multiview-model', prompt: request.prompt, faces, keepPrivate, pictures: refs.map(ref => ({ path: path(s, ref.inputPath), expectedSha256: ref.expectedInputSha256 })) };
    }
    if (request.input || request.references) return null;
    const modelProject = params.modelProject;
    if (typeof modelProject !== 'string' || !TRIPO_ID.test(modelProject)) return null;
    if (request.operation === 'tripo.rig') {
        const { faces: _f, keepPrivate: _k, modelProject: _m, rig, ...other } = params;
        if (Object.keys(other).length > 0) return null;
        if (rig !== undefined && (typeof rig !== 'string' || !TRIPO_RIGS.has(rig))) return null;
        return { tool: 'rig', prompt: '', faces, keepPrivate, modelProject, ...(rig ? { rig } : {}) };
    }
    if (request.operation === 'tripo.animate') {
        const { faces: _f, keepPrivate: _k, modelProject: _m, rig, animations, ...other } = params;
        if (Object.keys(other).length > 0 || typeof rig !== 'string' || !TRIPO_RIGS.has(rig)) return null;
        if (!Array.isArray(animations) || animations.length < 1 || animations.length > 5
            || animations.some(a => typeof a !== 'string' || !validTripoAnimation(a, rig))) return null;
        return { tool: 'animate', prompt: '', faces, keepPrivate, modelProject, rig, animations };
    }
    if (request.operation === 'tripo.lowpoly') {
        const { faces: _f, keepPrivate: _k, modelProject: _m, ...other } = params;
        if (Object.keys(other).length > 0) return null;
        return { tool: 'simplify', prompt: '', faces, keepPrivate, modelProject };
    }
    if (request.operation === 'tripo.texture') {
        const { faces: _f, keepPrivate: _k, modelProject: _m, ...other } = params;
        if (Object.keys(other).length > 0) return null;
        return { tool: 'retexture', prompt: '', faces, keepPrivate, modelProject };
    }
    return null;
}
function supportsNativeImage(request: Draft): boolean {
    if (!NATIVE_IMAGE_OPERATIONS.has(request.operation)) return false;
    if (request.inputAssetId || request.sourceAssetId || request.sourceJobId || request.references) return false;
    if (Object.keys(request.parameters ?? {}).length > 0) return false;
    if (request.operation === 'gemini.edit' && !request.input) return false;
    return true;
}
/** Fixed provider routing and actual callback reads; the frame cannot supply job IDs or status. */
export class ToolboxExecutionActions {
    private disposed = false;
    private active = new Set<string>();
    constructor(private support: GameCatalogueSupport, private repository: ToolboxExecutionRepository = new IndexedToolboxExecutions()) { }
    dispose() { this.disposed = true; }
    private check(identity: Identity, signal: AbortSignal, original: string, route?: ToolboxRoute) { const runtime = requirePluginHostRuntime(); if (this.disposed || signal.aborted || !identity.sessionId || !this.support.current(identity) || this.support.scope(identity) !== original || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId))
        throw new Error('The original writable chat or game connection changed.'); if (route) {
        const who = target(identity, route);
        if (!this.support.providerReady?.(identity, who.pluginId, who.contributionId))
            throw new Error('Enable the selected provider studio on this machine.');
    } }
    private async call<T>(identity: Identity, method: string, params: unknown = {}): Promise<T> { const answer = await requirePluginHostRuntime().call(identity, method, params) as {
        ok?: boolean;
        value?: T;
        error?: {
            message?: string;
        };
    }; if (answer?.ok !== true)
        throw new Error(answer?.error?.message ?? 'The provider request failed. Read its retained history before starting different work.'); return answer.value as T; }
    private async source(identity: Identity, s: Scope, id: string): Promise<Source> { const value = await this.call<Source>(identity, 'toolbox.request', { ...s, id }); if (value.gameId !== s.expectedGameId || typeof value.root !== 'string' || !value.root || value.root.length > 4096 || !value.custody || !value.request || value.request.id !== id || typeof value.request.operation !== 'string' || typeof value.request.prompt !== 'string' || typeof value.request.input !== 'string' || JSON.stringify(value.request).length > 20000)
        throw new Error('Invalid Toolbox request response.'); return value; }
    private key(identity: Identity, s: Scope, root: string, custody: ObjectValue) { return JSON.stringify([this.support.scope(identity), identity.sessionId, root, custody.workspaceIdentity, custody.gameIdentity, s.expectedGameId]); }
    private async page(identity: Identity, s: Scope) { const p = await this.call<{
        gameId: string;
        root: string;
        custody: ObjectValue;
        version: string | null;
    }>(identity, 'toolbox.read', s); if (p.gameId !== s.expectedGameId || typeof p.root !== 'string' || !p.root || p.root.length > 4096 || !p.custody)
        throw new Error('The original game changed.'); return p; }
    private async confirm(identity: Identity, signal: AbortSignal, text: string, copy = false, tripo=false) { return confirmPluginAction({ nonce: crypto.randomUUID(), pluginId: identity.pluginId, contributionId: identity.contributionId, instanceId: identity.instanceId ?? '', machineId: identity.machineId, sessionId: identity.sessionId, method: 'toolbox.execute', effect: 'gesture', params: { text } }, { pluginName: 'Toolbox', effectLabel: tripo ? TRIPO_CONFIRM_EFFECT : copy ? 'plugin.confirm.effectWriteFile' : 'plugin.confirm.effectOffMachine' }, signal); }
    private async withGearZero<T>(identity: Identity, signal: AbortSignal, run: (who: Identity, params: ObjectValue) => Promise<T>): Promise<T> { const who = { ...target(identity, 'gear-zero'), instanceId: `toolbox-${crypto.randomUUID()}` }; const opened = await this.call<{
        viewGeneration: number;
    }>(who, 'view.open'); if (!Number.isSafeInteger(opened.viewGeneration))
        throw new Error('Invalid provider view.'); try {
        if (signal.aborted)
            throw new Error('Toolbox request cancelled.');
        return await run(who, { viewGeneration: opened.viewGeneration });
    }
    finally {
        await this.call(who, 'view.reset', { viewGeneration: opened.viewGeneration }).catch(() => undefined);
    } }
    private async ownTripoReady(identity:Identity,signal:AbortSignal,original:string) {
        this.check(identity,signal,original);
        if (identity.contextId !== 'local') return false;
        const who=target(identity,'tripo');
        if(!this.support.providerReady?.(identity,who.pluginId,who.contributionId))return false;
        const ready=await this.call<ObjectValue>(who,'readiness');
        this.check(identity,signal,original);
        return ready.ready===true && ready.connected===true;
    }
    async capabilities(raw: unknown, identity: Identity, signal: AbortSignal) { const s = scope(raw), original = this.support.scope(identity); this.check(identity, signal, original, 'gear-zero'); await this.page(identity, s); return this.withGearZero(identity, signal, async (who, view) => { this.check(identity, signal, original, 'gear-zero'); return this.call(who, 'generation.operations', view); }); }
    /** Resolve the cheapest available provider before any dispatch. A paid answer always gets a fresh owner gesture. */
    async freeFirst(raw: unknown, identity: Identity, signal: AbortSignal) {
        const p = object(raw), original = this.support.scope(identity);
        this.check(identity, signal, original);
        const kind = typeof p.kind === 'string' && ['image', 'model', 'action', 'sound', 'video', 'music'].includes(p.kind) ? p.kind as FreeFirstKind : operationKind(typeof p.operation === 'string' ? p.operation : '');
        if (!kind) throw new Error('Choose a supported free-first generation kind.');
        const candidates = p.candidates;
        if (!Array.isArray(candidates) || candidates.length > 8) throw new Error('Supply a bounded provider availability list.');
        // The frame may report discovery hints, but Gear Zero is always a paid route.
        // Never let an untrusted candidate mark it free and bypass the owner gesture.
        let normalized = candidates.map(candidate => {
            if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return candidate as FreeFirstCandidate;
            const value = candidate as Partial<FreeFirstCandidate>;
            return value.provider === 'gear-zero' ? { ...value, free: false } as FreeFirstCandidate : candidate as FreeFirstCandidate;
        });
        // Provider availability is a host capability, not a frame hint. Probe each free
        // provider on the bound machine so untrusted frame text cannot forge availability
        // or cause false positives/negatives in the free-first decision.
        const probeFreeProvider = async (provider: FreeFirstCandidate['provider']): Promise<boolean> => {
            if (provider === 'chatgpt') {
                try {
                    this.check(identity, signal, original, 'native');
                    const ready = await this.call<ObjectValue>(target(identity, 'native'), 'nativeImages.readiness');
                    return ready.ready === true && typeof ready.accountRevision === 'string';
                } catch {
                    return false;
                }
            }
            if (provider === 'blender') {
                try {
                    this.check(identity, signal, original);
                    if (!this.support.providerReady?.(identity, 'cadre.3d-previewer', 'cadre.3d-previewer.editor')) return false;
                    const discovered = await this.call<ObjectValue>({ ...identity, pluginId: 'cadre.3d-previewer', contributionId: 'cadre.3d-previewer.editor', instanceId: `toolbox-${identity.instanceId ?? 'pane'}` }, 'blender.program.discover');
                    const selected = discovered.selected as ObjectValue | null | undefined;
                    const list = Array.isArray(discovered.candidates) ? discovered.candidates as ObjectValue[] : [];
                    return selected?.available === true || list.some(item => item?.available === true);
                } catch {
                    return false;
                }
            }
            if (provider === 'action-library') {
                try {
                    this.check(identity, signal, original);
                    return this.support.providerReady?.(identity, 'cadre.game-design', 'cadre.game-design.assets') === true;
                } catch {
                    return false;
                }
            }
            if (provider === 'freesound') {
                try {
                    this.check(identity, signal, original);
                    return this.support.providerReady?.(identity, 'cadre.freesound', 'cadre.freesound.service') === true;
                } catch {
                    return false;
                }
            }
            return false;
        };
        const probed = new Map<FreeFirstCandidate['provider'], boolean>();
        for (const provider of ['chatgpt', 'blender', 'action-library', 'freesound'] as const) {
            if (normalized.some(candidate => candidate && typeof candidate === 'object' && (candidate as FreeFirstCandidate).provider === provider)) {
                probed.set(provider, await probeFreeProvider(provider));
            }
        }
        if (probed.size > 0) {
            normalized = normalized.map(candidate => {
                if (!candidate || typeof candidate !== 'object') return candidate;
                const value = candidate as FreeFirstCandidate;
                return probed.has(value.provider) ? { ...value, available: probed.get(value.provider)! } : candidate;
            });
        }
        const decision = chooseFreeFirst(kind, normalized);
        if ('code' in decision) {
            if (decision.code !== 'OWNER_CONSENT_REQUIRED') throw new Error(decision.message);
            if (!await this.confirm(identity, signal, `${decision.message}\nKind: ${kind}\nProvider: Gear Zero\nThis starts one paid generation only after your confirmation.`)) return { cancelled: true, kind };
            const paid = chooseFreeFirst(kind, normalized, true);
            if ('code' in paid) throw new Error(paid.message);
            return paid;
        }
        return decision;
    }
    async list(raw: unknown, identity: Identity, signal: AbortSignal) { const s = scope(raw), original = this.support.scope(identity); this.check(identity, signal, original); const p = await this.page(identity, s); this.check(identity, signal, original); const input=object(raw),offset=input.offset??0;if(!Number.isSafeInteger(offset)||Number(offset)<0||Number(offset)>64||Number(offset)%4)throw new Error('Choose a valid execution page.');const rows=await this.repository.list(this.key(identity,s,p.root,p.custody));const executions=rows.slice(Number(offset),Number(offset)+4).map(row=>({id:row.id,requestId:row.requestId,route:row.route,operation:row.operation,phase:row.phase,status:row.status,jobId:row.jobId,assetCount:row.route==='gear-zero'?row.assets?.length??0:row.jobId?1:0,error:row.error?.slice(0,160),copies:row.copies?.map(copy=>({path:copy.path,snapshotId:copy.snapshotId}))}));return {executions,offset,total:rows.length,next:rows.length>Number(offset)+4?Number(offset)+4:null}; }
    async grant(raw: unknown, identity: Identity, signal: AbortSignal) { const p = object(raw), s = scope(raw), original = this.support.scope(identity); this.check(identity, signal, original, 'gear-zero'); await this.page(identity, s); if (!Number.isSafeInteger(p.limit) || Number(p.limit) < 0 || Number(p.limit) > 200)
        throw new Error('Choose a total allowance from 0 to 200 coins.'); return this.withGearZero(identity, signal, async (who, view) => { this.check(identity, signal, original, 'gear-zero'); const runtime=requirePluginHostRuntime(); return grantGearZeroAllowance({...runtime,call:(provider,method,params)=>{this.check(identity,signal,original,'gear-zero');return runtime.call(provider,method,params);}}, who, { ...view, limit: p.limit }, signal); }); }
    async start(raw: unknown, identity: Identity, signal: AbortSignal) {
        const p = object(raw), s = scope(raw), original = this.support.scope(identity);
        if (!uuid(p.id) || !['auto', 'native', 'api', 'gear-zero', 'tripo'].includes(String(p.route)))
            throw new Error('Choose a saved request and supported provider.');
        const requestedRoute = p.route as ToolboxRoute | 'auto';
        this.check(identity, signal, original, requestedRoute === 'auto' ? undefined : requestedRoute);
        const source = await this.source(identity, s, p.id), request = source.request, key = this.key(identity, s, source.root, source.custody), lock = JSON.stringify([key, request.id]);
        if (this.active.has(lock))
            throw new Error('This request is already being reviewed.');
        this.active.add(lock);
        try {
            if ((await this.repository.list(key)).some(row => row.requestId === request.id))
                throw new Error('This saved request was already admitted. Read its retained job; use a new draft for different work.');
            if (requestedRoute === 'auto' && !AUTO_TRIPO_OPERATIONS.has(request.operation))
                throw new Error('Automatic Tripo selection applies to text, image, and multiview model operations.');
            const tripoSpec = buildOwnTripoSpec(request, s);
            const tripoCompatible = tripoSpec !== null;
            const route: ToolboxRoute = requestedRoute === 'auto'
                ? tripoCompatible && await this.ownTripoReady(identity, signal, original) ? 'tripo' : 'gear-zero'
                : requestedRoute;
            this.check(identity, signal, original, route);
            const dispatchId = crypto.randomUUID();
            if (route === 'tripo' && !DIRECT_TRIPO_OPERATIONS.has(request.operation)
                || route === 'native' && !NATIVE_IMAGE_OPERATIONS.has(request.operation)
                || route === 'api' && !['image-generate', 'image-edit', 'sprite-grid'].includes(request.operation)
                || route === 'gear-zero' && !/^(gemini|tripo|seedance|elevenlabs)\.[a-z-]+$/.test(request.operation))
                throw new Error('This provider does not execute that Toolbox operation.');
            if (route === 'tripo' && (identity.contextId !== 'local' || !tripoSpec))
                throw new Error(request.operation === 'tripo.text'
                    ? 'Tripo own credits require a local chat, a text model without input assets, and supported text-model options.'
                    : 'Tripo own credits require a local chat and supported Tripo operation inputs/options.');
            if (route !== 'gear-zero' && (request.inputAssetId || request.sourceAssetId || request.sourceJobId || (route !== 'tripo' && request.references)))
                throw new Error('Use Gear Zero for these server source identities.');
            if (route === 'native' && !supportsNativeImage(request))
                throw new Error('Native static images do not support these structured parameters or missing local inputs. Describe the image in the prompt.');
            if (route === 'api' && request.operation === 'image-generate' && request.input)
                throw new Error('Choose image-edit to use a local input with the configured image API.');
            const who = target(identity, route), expected = await fingerprint(request);
            const checkSource = async () => {
                this.check(identity, signal, original, route);
                const fresh = await this.source(identity, s, request.id);
                if (fresh.root !== source.root || JSON.stringify(fresh.custody) !== JSON.stringify(source.custody) || await fingerprint(fresh.request) !== expected)
                    throw new Error('The reviewed game or saved request changed. Review it again.');
            };
            const execute = async (provider: Identity, view: ObjectValue = {}) => {
                let review: ObjectValue;
                let funding: ToolboxExecution['funding'];
                let tripoAccountId: string | undefined;
                const gearZeroQuote = () => this.call<ObjectValue>(provider, 'generation.capabilities', { ...view, operation: request.operation });
                const checkGearZeroQuote = async () => {
                    if (JSON.stringify(await gearZeroQuote()) !== JSON.stringify(review))
                        throw new Error('The Gear Zero price or account changed. Review it again.');
                };
                const providerCall = <T>(method: string, params: ObjectValue = {}) => {
                    this.check(identity, signal, original, route);
                    return this.call<T>(provider, method, { ...params, expectedToolboxCustody: source.custody });
                };
                if (route === 'native') {
                    review = await this.call<ObjectValue>(provider, 'nativeImages.readiness');
                    if (review.ready !== true || typeof review.accountRevision !== 'string')
                        throw new Error('Native Codex image generation is unavailable.');
                }
                else if (route === 'tripo') {
                    const spec = tripoSpec!;
                    review = await providerCall<ObjectValue>(TRIPO_REVIEW, {
                        id: dispatchId,
                        tool: spec.tool,
                        prompt: spec.prompt,
                        faces: spec.faces,
                        keepPrivate: spec.keepPrivate,
                        ...(spec.pictures ? { pictures: spec.pictures.map(pic => ({ path: pic.path })) } : {}),
                        ...(spec.modelProject ? { modelProject: spec.modelProject } : {}),
                        ...(spec.rig ? { rig: spec.rig } : {}),
                        ...(spec.animations ? { animations: spec.animations } : {}),
                    });
                    const account = object(review.account).accountId;
                    const expectedPrompt = tripoPrompt(spec.prompt);
                    const reviewTool = review.tool ?? 'text-model';
                    const reviewedPictures = Array.isArray(review.pictures) ? review.pictures as ObjectValue[] : [];
                    const picturesMatch = !spec.pictures
                        ? reviewedPictures.length === 0
                        : reviewedPictures.length === spec.pictures.length
                            && spec.pictures.every((pic, idx) => reviewedPictures[idx]?.path === pic.path && reviewedPictures[idx]?.sha256 === pic.expectedSha256);
                    if (typeof account !== 'string' || !account.trim() || account.length > 512
                        || reviewTool !== spec.tool
                        || review.prompt !== expectedPrompt || review.faces !== spec.faces
                        || review.sessionId !== identity.sessionId || review.root !== source.custody.workspace
                        || !picturesMatch
                        || (spec.modelProject && review.modelProject !== undefined && review.modelProject !== spec.modelProject))
                        throw new Error('Invalid native Tripo review for the saved request.');
                    tripoAccountId = account;
                }
                else if (route === 'api') {
                    const ready = await this.call<ObjectValue>(provider, 'readiness');
                    if (ready.ready !== true || typeof ready.providerRevision !== 'string')
                        throw new Error('The configured image API is unavailable or needs a current Cadre daemon.');
                    const spec = apiSpec(request), quote = await this.call<ObjectValue>(provider, 'estimate', { ...spec, model: ready.model });
                    review = { ready, quote, spec };
                }
                else {
                    review = await gearZeroQuote();
                    const state = await this.call<ObjectValue>(provider, 'generation.allowance', view);
                    const allowance = object(state.allowance);
                    if (state.authorizationCurrent !== true || allowance.active !== true || (allowance.unlimited !== true && Number(allowance.remaining) < Number(review.cost)))
                        throw new Error('Review a sufficient finite allowance or enable automatic spending in Settings for this original account first.');
                    funding = uuid(state.automaticId) ? { automaticId: state.automaticId } : uuid(state.messageId) ? { messageId: state.messageId } : { originalFinite: true };
                }
                this.check(identity, signal, original, route);
                let freeNativeImageReady = false;
                if (route === 'gear-zero' && (request.operation === 'gemini.generate' || request.operation === 'gemini.edit') && supportsNativeImage(request)) {
                    try {
                        this.check(identity, signal, original, 'native');
                        const ready = await this.call<ObjectValue>(target(identity, 'native'), 'nativeImages.readiness');
                        freeNativeImageReady = ready.ready === true && typeof ready.accountRevision === 'string';
                    } catch { /* native Codex image generation unavailable */ }
                }
                const text = route === 'tripo' ? tripoReviewText(review) : route === 'native' ? 'Generate one static image with native Codex and your ChatGPT included limits. Images consume those limits 3–5× faster on average; cancellation cannot refund usage. No API fallback. Reviewed subscription: ' + String(review.accountLabel ?? review.accountRevision) : route === 'api' ? `Generate with the configured image API. Current provider and estimate: ${JSON.stringify(review)}. Estimates exclude some inputs; the provider bills your account. This starts one job.` : `Generate ${request.operation} for ${JSON.stringify(review)}. This spends the exact server coin price from ${funding?.automaticId ? "Settings automatic spending with no total coin limit" : funding?.messageId ? "the finite accepted-message allowance" : "the finite chat allowance"}. Refunds require server confirmation.${freeNativeImageReady ? " Note: Free native Codex/ChatGPT image generation is currently ready on this machine; confirming spends Gear Zero coins instead." : ""}`;
                if (!await this.confirm(identity, signal, `${text}\nGame: ${s.expectedGameId}\nPrompt: ${request.prompt}\nLocal input: ${request.input || 'none'}\nServer inputs/options: ${JSON.stringify({ parameters: request.parameters, inputAssetId: request.inputAssetId, sourceAssetId: request.sourceAssetId, sourceJobId: request.sourceJobId, references: request.references })}\nResults stay separate until explicit copy/import.`,false,route==='tripo'))
                    return { cancelled: true };
                await checkSource();
                if (route === 'api') {
                    const ready = await this.call<ObjectValue>(provider, 'readiness');
                    if (ready.providerRevision !== object(review.ready).providerRevision)
                        throw new Error('The configured image provider changed. Review it again.');
                }
                let submitParams: ObjectValue = {};
                let tripoException: string | undefined;
                if (route === 'gear-zero') {
                    await checkGearZeroQuote();
                    submitParams = { ...view, requestId: dispatchId.replaceAll('-', ''), operation: request.operation, prompt: request.prompt, parameters: request.parameters ?? {}, ...(request.input ? { inputPath: path(s, request.input), expectedInputSha256: request.inputVersion } : {}), ...(request.inputAssetId ? { inputAssetId: request.inputAssetId } : {}), ...(request.sourceAssetId ? { sourceAssetId: request.sourceAssetId } : {}), ...(request.sourceJobId ? { sourceJobId: request.sourceJobId } : {}), ...(request.references ? { references: Array.isArray(request.references) ? request.references.map(ref => { const item = object(ref); return item.inputPath ? { ...item, inputPath: path(s, String(item.inputPath)) } : item; }) : request.references } : {}), expectedCoinCost: review.cost, expectedAccountId: review.accountId, expectedFunding: funding, environment: review.server,expectedToolboxCustody:source.custody };
                    if (isTripoCoinGated(request) && await this.ownTripoReady(identity, signal, original)) {
                        if (requestedRoute === 'auto' && tripoCompatible)
                            throw new Error('Tripo is now ready. Review the original request again.');
                        const detail = requestedRoute === 'auto'
                            ? 'This draft uses inputs or options that Tripo Membership does not support. Approve Gear Zero for this exact request.'
                            : `Gear Zero was selected for this exact saved ${request.operation} request.`;
                        tripoException = await reviewTripoCoinException(target(identity, 'tripo'), submitParams, 'person_asked',
                            detail, signal,
                            () => { this.check(identity, signal, original, 'tripo'); this.check(identity, signal, original, 'gear-zero'); });
                        if (!tripoException) return { cancelled: true };
                        await checkSource();
                        await checkGearZeroQuote();
                        submitParams.tripoException = tripoException;
                    }
                }
                if (route === 'tripo') {
                    const approved = await providerCall<ObjectValue>(TRIPO_AUTHORIZE, { token: review.token });
                    if (approved.id !== dispatchId || approved.accountId !== tripoAccountId)
                        throw new Error('The native Tripo approval changed. Review the saved request again.');
                }
                this.check(identity, signal, original, route);
                const receipt: ToolboxExecution = { id: dispatchId, key, requestId: request.id, fingerprint: expected, route, operation: request.operation, createdAt: Date.now(), phase: 'dispatching', status: 'dispatching', ...(route === 'tripo' ? { accountId: tripoAccountId, jobId: dispatchId } : {}), ...(route === 'gear-zero' ? { server: String(review.server), accountId: String(review.accountId), funding } : {}) };
                if (tripoException) receipt.tripoException = tripoException;
                await this.repository.begin(receipt);
                this.check(identity, signal, original, route);
                try {
                    let result: ObjectValue;
                    if (route === 'native') {
                        result = await providerCall<ObjectValue>('nativeImages.start', { prompt: request.prompt, confirmed: true, expectedAccountRevision: review.accountRevision, ...(request.input ? { referencePath: path(s, request.input), expectedReferenceSha256: request.inputVersion } : {}) });
                        if (!uuid(result.id))
                            throw new Error('Native image returned an invalid job identity.');
                        return this.repository.update(key, receipt.id, { phase: 'tracked', status: String(result.status), jobId: result.id });
                    }
                    if (route === 'tripo') {
                        result = await providerCall<ObjectValue>('generation.submit', { id: dispatchId });
                        if (result.id !== dispatchId || result.accountId !== tripoAccountId)
                            throw new Error('The Tripo task identity changed. Its original receipt was retained.');
                        return this.repository.update(key, receipt.id, { phase: 'tracked', status: String(result.status), jobId: dispatchId });
                    }
                    if (route === 'api') {
                        const project = await providerCall<ObjectValue>('createProject', { name: `Toolbox ${request.id}` });
                        if (typeof project.id !== 'string' || project.id.length > 256)
                            throw new Error('Invalid studio project identity.');
                        await this.repository.update(key, receipt.id, { projectId: project.id });
                        let versionId: string | undefined;
                        const ready = object(review.ready), spec = object(review.spec);
                        if (['image-edit', 'sprite-grid'].includes(request.operation)) {
                            const imported = await providerCall<ObjectValue>('importPath', { projectId: project.id, path: path(s, request.input), expectedFileSha256: request.inputVersion, label: 'Toolbox source' });
                            const operations = imported.operations as ObjectValue[];
                            versionId = operations?.find(op => op.kind === 'import')?.resultVersionId as string | undefined;
                            if (!versionId)
                                throw new Error('The reviewed source was not imported.');
                        }
                        const again = await this.source(identity, s, request.id);
                        if (again.root !== source.root || JSON.stringify(again.custody) !== JSON.stringify(source.custody) || await fingerprint(again.request) !== expected)
                            throw new Error('The source changed before generation.');
                        this.check(identity, signal, original, route);
                        result = await providerCall<ObjectValue>(request.operation === 'sprite-grid' ? 'startOperation' : request.operation === 'image-edit' ? 'editAsset' : 'createAsset', { projectId: project.id, versionId, sourceVersionId: versionId, mode: 'generate', prompt: request.prompt, spec: spec.spec, model: ready.model, expectedProviderRevision: ready.providerRevision });
                        if (typeof result.id !== 'string' || !result.id || result.id.length > 256)
                            throw new Error('The image provider returned an invalid operation identity.');
                        return this.repository.update(key, receipt.id, { phase: 'tracked', status: String(result.status), jobId: result.id });
                    }
                    result=await providerCall<ObjectValue>('generation.submit',submitParams);
                    const retained = object(result.request);
                    if (typeof retained.jobId !== 'string')
                        throw new Error('Submission remains uncertain. Its native reservation is retained.');
                    return this.repository.update(key, receipt.id, { phase: 'tracked', status: String(retained.status), jobId: retained.jobId, ...(result.job ? { assets: object(result.job).assets as string[] } : {}) });
                }
                catch (error) {
                    await this.repository.update(key, receipt.id, { phase: 'uncertain', status: 'uncertain', error: error instanceof Error ? error.message.slice(0, 512) : 'Provider dispatch was interrupted.' }).catch(() => undefined);
                    throw error;
                }
            };
            return route === 'gear-zero' ? await this.withGearZero(identity, signal, execute) : await execute(who);
        }
        finally {
            this.active.delete(lock);
        }
    }
    async refresh(raw: unknown, identity: Identity, signal: AbortSignal) {
        const p = object(raw), s = scope(raw), original = this.support.scope(identity);
        this.check(identity, signal, original);
        if (!uuid(p.id))
            throw new Error('Choose a retained Toolbox execution.');
        const page = await this.page(identity, s), key = this.key(identity, s, page.root, page.custody), receipt = (await this.repository.list(key)).find(row => row.id === p.id);
        if (!receipt)
            throw new Error('The retained execution is not in this game/chat.');
        this.check(identity, signal, original, receipt.route);
        const update = async (provider: Identity, view: ObjectValue = {}) => {
            let patch: Partial<ToolboxExecution>;
            if (receipt.route === 'gear-zero') {
                const state = await this.call<ObjectValue>(provider, 'generation.allowance', { ...view, ...(receipt.funding ?? {originalRequestId:receipt.id.replaceAll('-', '')}), environment: receipt.server });
                if (state.server !== receipt.server || state.accountId !== receipt.accountId)
                    throw new Error('Reconnect the original Gear Zero account before reading this execution.');
                const answer = await this.call<ObjectValue>(provider, 'generation.job', { ...view, ...(receipt.funding ?? {originalRequestId:receipt.id.replaceAll('-', '')}), environment: receipt.server, requestId: receipt.id.replaceAll('-', '') }), request = object(answer.request);
                patch = { phase: request.jobId ? 'tracked' : 'uncertain', status: String(request.status), ...(typeof request.jobId === 'string' ? { jobId: request.jobId } : {}), ...(answer.job ? { assets: object(answer.job).assets as string[] } : {}) };
            }
            else if(receipt.route==='tripo') {
                const ready=await this.call<ObjectValue>(provider,'readiness');
                if(ready.accountId!==receipt.accountId)throw new Error('Reconnect the original Tripo account before reading this execution.');
                const job=await this.call<ObjectValue>(provider,'jobs.refresh',{id:receipt.jobId??receipt.id});
                if(job.id!==(receipt.jobId??receipt.id)||job.accountId!==receipt.accountId)throw new Error('The Tripo provider returned a different original job.');
                patch={phase:'tracked',status:String(job.status),jobId:String(job.id)};
            }
            else if (!receipt.jobId) {
                return receipt;
            }
            else if (receipt.route === 'native') {
                const job = await this.call<ObjectValue>(provider, 'nativeImages.get', { id: receipt.jobId });
                if (job.id !== receipt.jobId)
                    throw new Error('The native provider returned a different job.');
                patch = { phase: 'tracked', status: String(job.status) };
            }
            else {
                const job = await this.call<ObjectValue>(provider, 'getOperation', { projectId: receipt.projectId, operationId: receipt.jobId });
                if (job.id !== receipt.jobId || job.projectId !== receipt.projectId)
                    throw new Error('The image provider returned a different operation.');
                patch = { phase: 'tracked', status: String(job.status), ...(typeof job.resultVersionId === 'string' ? { resultVersionId: job.resultVersionId } : {}) };
            }
            this.check(identity, signal, original, receipt.route);
            return this.repository.update(key, receipt.id, patch);
        };
        return receipt.route === 'gear-zero' ? this.withGearZero(identity, signal, update) : update(target(identity, receipt.route));
    }
    async copy(raw: unknown, identity: Identity, signal: AbortSignal) { const p = object(raw), lock = JSON.stringify(['copy', this.support.scope(identity), identity.sessionId, p.id]); if (this.active.has(lock))
        throw new Error('This provider result is already being copied.'); this.active.add(lock); try {
        return await this.copyInner(raw, identity, signal);
    }
    finally {
        this.active.delete(lock);
    } }
    private async copyInner(raw: unknown, identity: Identity, signal: AbortSignal) {
        const p = object(raw), s = scope(raw), original = this.support.scope(identity);
        this.check(identity, signal, original);
        if (!uuid(p.id))
            throw new Error('Choose a retained Toolbox execution.');
        const page = await this.page(identity, s), key = this.key(identity, s, page.root, page.custody), receipt = (await this.repository.list(key)).find(row => row.id === p.id);
        if (!receipt?.jobId || !['completed', 'succeeded'].includes(receipt.status))
            throw new Error('Refresh a completed provider job before copying.');
        this.check(identity, signal, original, receipt.route);
        const index = p.assetIndex ?? 0;
        if (!Number.isSafeInteger(index) || Number(index) < 0 || Number(index) > 15)
            throw new Error('Choose a result from this execution.');
        const source = receipt.route === 'gear-zero' ? receipt.assets?.[Number(index)] : Number(index) === 0 ? receipt.jobId : undefined;
        if (!source)
            throw new Error('This execution has no such result.');
        if (receipt.copies?.some(copy => copy.source === source))
            throw new Error(`A copy destination is retained at ${receipt.copies.find(copy => copy.source === source)!.path}. Verify that file and shelf before another snapshot; an interrupted copy may be incomplete.`);
        if (!await this.confirm(identity, signal, 'Copy this completed provider result into references/imported and record an immutable Toolbox snapshot? This keeps the provider original and does not bind or replace a game thing. Files over 4 MiB and models with external sidecars cannot be snapshotted.', true))
            return { cancelled: true };
        this.check(identity, signal, original, receipt.route);
        const provider = target(identity, receipt.route);
        let bytes: Uint8Array, filename: string;
        if (receipt.route === 'native' || receipt.route==='tripo') {
            const job = await this.call<ObjectValue>(provider, receipt.route==='tripo'?'jobs.get':'nativeImages.get', { id: receipt.jobId }), result = object(job.result);
            const total = Number(result.bytes);
            if (job.id !== receipt.jobId || receipt.route==='tripo' && job.accountId!==receipt.accountId || job.status !== 'completed' || !Number.isSafeInteger(total) || total < 1 || total > 4 * 1024 * 1024 || typeof result.sha256 !== 'string')
                throw new Error('The completed native result is unavailable or exceeds the 4 MiB snapshot limit.');
            bytes = new Uint8Array(total);
            for (let offset = 0; offset < total;) {
                this.check(identity, signal, original, receipt.route);
                const chunk = await this.call<ObjectValue>(provider, receipt.route==='tripo'?'jobs.read':'nativeImages.read', { id: receipt.jobId, offset });
                if (chunk.offset !== offset || chunk.total !== total || chunk.sha256 !== result.sha256 || typeof chunk.base64 !== 'string' || chunk.base64.length > 32768)
                    throw new Error('The native result changed during download.');
                const part = Uint8Array.from(atob(chunk.base64), c => c.charCodeAt(0));
                if (part.length !== Math.min(24576, total - offset))
                    throw new Error('Invalid native download progress.');
                bytes.set(part, offset);
                offset += part.length;
            }
            if (await hash(bytes) !== result.sha256)
                throw new Error('The native result fingerprint changed.');
            filename = receipt.route==='tripo'?'result.glb':'result.png';
        }
        else {
            const download = async (who: Identity, view: ObjectValue = {}) => {
                let rawToken: unknown, expected: string;
                if (receipt.route === 'gear-zero') {
                    const account = await this.call<ObjectValue>(who, 'generation.allowance', { ...view, ...(receipt.funding ?? {originalRequestId:receipt.id.replaceAll('-', '')}), environment: receipt.server });
                    if (account.server !== receipt.server || account.accountId !== receipt.accountId)
                        throw new Error('Reconnect the original Gear Zero account before copying.');
                    const meta = await this.call<ObjectValue>(who, 'assets.detail', { ...view, environment: receipt.server, assetId: source });
                    if (meta.assetId !== source || typeof meta.sha256 !== 'string')
                        throw new Error('Invalid generated asset metadata.');
                    expected = meta.sha256;
                    rawToken = await this.call(who, 'assets.read', { ...view, environment: receipt.server, assetId: source });
                }
                else {
                    if (!receipt.resultVersionId)
                        throw new Error('Refresh the completed result identity first.');
                    const answer = await this.call<ObjectValue>(who, 'getProject', { projectId: receipt.projectId }), project = object(answer.project ?? answer), version = object(object(project.versions)[receipt.resultVersionId]);
                    if (project.id !== receipt.projectId || version.id !== receipt.resultVersionId || typeof version.sha256 !== 'string')
                        throw new Error('Invalid completed image identity.');
                    expected = version.sha256;
                    rawToken = await this.call(who, 'downloadToken', { projectId: receipt.projectId, versionId: receipt.resultVersionId });
                }
                const token = DownloadToken.parse(rawToken);
                if (token.byteLength < 1 || token.byteLength > 4 * 1024 * 1024 || !/^.+\.(png|jpe?g|webp|glb|mp4|webm|mp3|wav|ogg|m4a)$/i.test(token.filename))
                    throw new Error('This result cannot be snapshotted: choose a supported self-contained file of at most 4 MiB.');
                this.check(identity, signal, original, receipt.route);
                const file = await requirePluginHostRuntime().download(who, token);
                if (file.bytes.length !== token.byteLength || await hash(file.bytes) !== expected)
                    throw new Error('The provider result failed fingerprint verification.');
                return { bytes: file.bytes, filename: token.filename };
            };
            const file = receipt.route === 'gear-zero' ? await this.withGearZero(identity, signal, download) : await download(provider);
            bytes = file.bytes;
            filename = file.filename;
        }
        this.check(identity, signal, original, receipt.route);
        const current = await this.page(identity, s);
        if (JSON.stringify(current.custody) !== JSON.stringify(page.custody))
            throw new Error('The original physical game changed.');
        const suffix = filename.split('.').pop()!.toLowerCase(), params = { ...s, expectedToolboxCustody: page.custody };
        const write = <T>(method: string, body: ObjectValue) => { this.check(identity, signal, original, receipt.route); return this.call<T>(identity, method, { ...body, ...params }); };
        const destination = `references/imported/${(await hash(bytes)).slice(0,12)}-toolbox-${receipt.id}-${index}.${suffix}`;
        const copies = [...receipt.copies ?? [], { source, path: destination }];
        await this.repository.update(key, receipt.id, { copies: [{ source, path: destination }] }, {claimCopySource:source});
        const upload = await write<{
            id: string;
        }>('catalogue.import.begin', { name: `toolbox-${receipt.id}-${index}.${suffix}`, size: bytes.length });
        for (let offset = 0; offset < bytes.length; offset += 24576) {
            const part = bytes.subarray(offset, offset + 24576);
            await write('catalogue.import.chunk', { id: upload.id, offset, base64: btoa(String.fromCharCode(...part)) });
        }
        const imported = await write<{
            path: string;
            version: string;
        }>('catalogue.import.finish', { id: upload.id, reference: true });
        if (imported.path !== destination) throw new Error(`Unexpected copy destination. Verify ${destination} and ${imported.path} before retrying.`);
        const latest = await this.page(identity, s);
        if (JSON.stringify(latest.custody) !== JSON.stringify(page.custody))
            throw new Error(`The game changed. A verified copy remains at ${imported.path}.`);
        const recorded = await write<{
            recorded: boolean;
            result?: {
                id: string;
                path: string;
            };
            recoveryPath?: string;
            error?: string;
        }>('toolbox.record', { expectedVersion: latest.version, path: imported.path, expectedFileVersion: imported.version, name: `${receipt.operation} result`, placement: 'reference', parent: null, requestId: receipt.requestId });
        if (recorded.recorded && recorded.result) {
            copies[copies.length - 1] = { source, path: imported.path, snapshotId: recorded.result.id };
            await this.repository.update(key, receipt.id, { copies });
        }
        return { ...recorded, copiedPath: imported.path };
    }
    async cancel(raw: unknown, identity: Identity, signal: AbortSignal) { const s = scope(raw), p = object(raw), original = this.support.scope(identity); this.check(identity, signal, original); const page=await this.page(identity,s),key=this.key(identity,s,page.root,page.custody),rows=await this.repository.list(key),receipt=rows.find(row=>row.id===p.id); if (!receipt?.jobId || done(receipt.status))
        throw new Error('Choose an active tracked provider job.'); this.check(identity, signal, original, receipt.route); if (receipt.route === 'gear-zero' || receipt.route==='tripo')
        throw new Error('This provider exposes no safe cancellation contract. Read the existing job; it will never be resubmitted.'); await this.call(target(identity, receipt.route), receipt.route === 'native' ? 'nativeImages.cancel' : 'cancelOperation', receipt.route === 'native' ? { id: receipt.jobId } : { projectId: receipt.projectId, operationId: receipt.jobId }); return this.refresh({ ...s, id: receipt.id }, identity, signal); }
}
export function registerToolboxExecutionBridge(support: GameCatalogueSupport, repository?: ToolboxExecutionRepository) { const actions = new ToolboxExecutionActions(support, repository); const off = (['list', 'grant', 'start', 'refresh', 'cancel', 'copy', 'capabilities', 'freeFirst'] as const).map(method => registerMachinePluginBridgeMethod('cadre.game-design', 'cadre.game-design.toolbox', `host.toolbox.execution.${method}`, { requiresWrite: true, effect: 'read', async handler(raw, identity, context: PluginBridgeCallContext) { const controller = new AbortController(), cleanup = context.registerCleanup(() => controller.abort()); try {
        return await actions[method](raw, identity, controller.signal);
    }
    finally {
        cleanup();
    } } })); return () => { actions.dispose(); off.forEach(dispose => dispose()); }; }
