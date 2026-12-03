/** Host-owned dispatch receipts. Provider status is always read from its real service. */
export type ToolboxRoute = 'api' | 'native' | 'gear-zero' | 'tripo';
export type ToolboxExecution = {
    id: string;
    key: string;
    requestId: string;
    fingerprint: string;
    route: ToolboxRoute;
    operation: string;
    createdAt: number;
    phase: 'dispatching' | 'tracked' | 'uncertain';
    status: string;
    projectId?: string;
    jobId?: string;
    resultVersionId?: string;
    assets?: string[];
    server?: string;
    accountId?: string;
    funding?: { automaticId?: string; messageId?: string; originalFinite?: true };
    tripoException?: string;
    error?: string;
    copies?: {
        source: string;
        path: string;
        snapshotId?: string;
    }[];
};
export interface ToolboxExecutionRepository {
    list(key: string): Promise<ToolboxExecution[]>;
    begin(receipt: ToolboxExecution): Promise<void>;
    update(key: string, id: string, patch: Partial<ToolboxExecution>, options?: {claimCopySource:string}): Promise<ToolboxExecution>;
}
function validFunding(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const entries = Object.entries(value);
    if (entries.length !== 1) return false;
    const [key, id] = entries[0]!;
    return key === 'originalFinite' ? id === true : ['automaticId', 'messageId'].includes(key) && typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
}
function valid(row: ToolboxExecution): void {
    if (!row || typeof row.key !== 'string' || row.key.length > 16000 || !['api', 'native', 'gear-zero', 'tripo'].includes(row.route) || !['dispatching', 'tracked', 'uncertain'].includes(row.phase) || !Number.isSafeInteger(row.createdAt)
        || ![row.id, row.requestId, row.fingerprint, row.operation, row.status].every(s => typeof s === 'string' && s.length > 0 && s.length <= 256)
        || [row.projectId, row.jobId, row.resultVersionId, row.server, row.accountId, row.tripoException, row.error].some(s => s !== undefined && (typeof s !== 'string' || s.length > 512)) || row.copies !== undefined && (!Array.isArray(row.copies) || row.copies.length > 16 || row.copies.some(c => !c || ![c.source, c.path].every(s => typeof s === 'string' && s.length > 0 && s.length <= 512) || c.snapshotId !== undefined && !/^[a-f0-9-]{36}$/.test(c.snapshotId)))
        || row.funding !== undefined && !validFunding(row.funding)
        || row.assets !== undefined && (!Array.isArray(row.assets) || row.assets.length > 16 || row.assets.some(id => !/^genasset_[A-Za-z0-9_-]{1,119}$/.test(id))))
        throw new Error('Toolbox execution storage is invalid. Retained provider jobs were preserved.');
}
export class IndexedToolboxExecutions implements ToolboxExecutionRepository {
    private database?: Promise<IDBDatabase>;
    private db() { return this.database ??= new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('cadre.toolbox-executions', 1); request.onupgradeneeded = () => request.result.createObjectStore('receipts', { keyPath: 'id' }); request.onsuccess = () => { const db = request.result; db.onversionchange = () => { db.close(); this.database = undefined; }; resolve(db); }; request.onerror = request.onblocked = () => { this.database = undefined; reject(new Error('Toolbox execution storage is unavailable. Nothing new was submitted.')); }; }); }
    async list(key: string) { const db = await this.db(); return new Promise<ToolboxExecution[]>((resolve, reject) => { const tx = db.transaction('receipts', 'readonly'), r = tx.objectStore('receipts').getAll(); tx.oncomplete = () => { try {
        const rows = r.result as ToolboxExecution[];
        if (rows.length > 256)
            throw new Error('Toolbox execution storage limit exceeded.');
        rows.forEach(valid);
        resolve(rows.filter(row => row.key === key));
    }
    catch (error) {
        reject(error);
    } }; tx.onerror = tx.onabort = () => reject(new Error('Could not read Toolbox execution receipts.')); }); }
    async begin(receipt: ToolboxExecution) { valid(receipt); const db = await this.db(); return new Promise<void>((resolve, reject) => { const tx = db.transaction('receipts', 'readwrite', { durability: 'strict' }), store = tx.objectStore('receipts'), all = store.getAll(); let failure: unknown; all.onsuccess = () => { try {
        const rows = all.result as ToolboxExecution[];
        rows.forEach(valid);
        if (rows.length >= 256 || rows.filter(row => row.key === receipt.key).length >= 64)
            throw new Error('Toolbox retains 64 executions per game/chat and 256 in this app profile. New work is refused.');
        if (rows.some(row => row.key === receipt.key && row.requestId === receipt.requestId))
            throw new Error('This saved request was already admitted. Read its retained job; create a new draft for different work.');
        store.add(receipt);
    }
    catch (error) {
        failure = error;
        tx.abort();
    } }; tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(failure ?? new Error('Could not flush the Toolbox dispatch intent. Nothing new was submitted.')); }); }
    async update(key: string, id: string, patch: Partial<ToolboxExecution>, options?: {claimCopySource:string}) { const db = await this.db(); return new Promise<ToolboxExecution>((resolve, reject) => { const tx = db.transaction('receipts', 'readwrite', { durability: 'strict' }), store = tx.objectStore('receipts'), r = store.get(id); let output: ToolboxExecution, failure: unknown; r.onsuccess = () => { try {
        const previous = r.result as ToolboxExecution;
        valid(previous);
        if (previous.key !== key)
            throw new Error('The receipt belongs to another game or chat.');
        if (options?.claimCopySource && previous.copies?.some(copy => copy.source === options.claimCopySource))
            throw new Error('A copy destination is already claimed for this result. Inspect its retained path before continuing.');
        output = { ...previous, ...patch, id: previous.id, key: previous.key, requestId: previous.requestId, fingerprint: previous.fingerprint, route: previous.route, operation: previous.operation, createdAt: previous.createdAt };
        if (patch.copies) {
            const copies = [...previous.copies ?? []];
            for (const copy of patch.copies) {
                const index = copies.findIndex(existing => existing.source === copy.source);
                if (index < 0) copies.push(copy);
                else {
                    const existing = copies[index]!;
                    if (existing.path !== copy.path || existing.snapshotId && copy.snapshotId && existing.snapshotId !== copy.snapshotId)
                        throw new Error('A conflicting copy is already retained. Inspect its existing destination.');
                    copies[index] = { ...existing, ...copy, snapshotId: copy.snapshotId ?? existing.snapshotId };
                }
            }
            output.copies = copies;
        }
        valid(output);
        store.put(output);
    }
    catch (error) {
        failure = error;
        tx.abort();
    } }; tx.oncomplete = () => resolve(output); tx.onerror = tx.onabort = () => reject(failure ?? new Error('Could not retain the provider response. Read the original provider history before starting different work.')); }); }
}
