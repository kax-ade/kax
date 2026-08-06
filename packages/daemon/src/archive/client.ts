import type {
  ArchiveCreateRequest,
  ArchiveContentsResponse,
  ArchiveInfo,
  ArchiveKeyWrapPostRequest,
  ArchiveRotateKeyRequest,
  ArchiveRotateKeyResponse,
  ArchiveStatusPatch,
  ChunkConfirmRequest,
  ChunkRegisterRequest,
  ChunkRegisterResponse,
  WriterLease,
} from "@cadre/protocol";

export interface ArchiveClientOptions {
  baseUrl: string;
  token: string;
  getToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class ArchiveClient {
  private token: string;

  constructor(private readonly opts: ArchiveClientOptions) {
    this.token = opts.token;
  }

  private get f(): typeof fetch {
    return this.opts.fetchImpl ?? fetch;
  }

  private get baseUrl(): string {
    return this.opts.baseUrl.replace(/\/$/, "");
  }

  private get authHeaders(): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json",
    };
  }

  private get authOnlyHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }

  private async relayFetch(url: string, init: () => RequestInit): Promise<Response> {
    let r = await this.f(url, init());
    if (r.status !== 401) return r;
    this.token = await this.opts.getToken();
    r = await this.f(url, init());
    return r;
  }

  async createArchive(body: ArchiveCreateRequest): Promise<ArchiveInfo> {
    const r = await this.relayFetch(`${this.baseUrl}/archives`, () => ({
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveInfo;
  }

  async findArchive(sessionId: string): Promise<ArchiveInfo | null> {
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}`, () => ({
      headers: this.authOnlyHeaders,
    }));
    if (r.status === 404) return null;
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveInfo;
  }

  async getArchiveContents(sessionId: string, options: { grantMachineId?: string; grantSessionId?: string } = {}): Promise<ArchiveContentsResponse> {
    const qs = new URLSearchParams();
    if (options.grantMachineId) qs.set("grantMachineId", options.grantMachineId);
    if (options.grantSessionId) qs.set("grantSessionId", options.grantSessionId);
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/contents${suffix}`, () => ({
      headers: this.authOnlyHeaders,
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveContentsResponse;
  }

  async patchStatus(sessionId: string, body: ArchiveStatusPatch): Promise<ArchiveInfo> {
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}`, () => ({
      method: "PATCH",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveInfo;
  }

  async registerChunk(sessionId: string, body: ChunkRegisterRequest): Promise<ChunkRegisterResponse> {
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/chunks`, () => ({
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ChunkRegisterResponse;
  }

  async confirmChunk(sessionId: string, index: number, body: ChunkConfirmRequest): Promise<void> {
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/chunks/${index}`, () => ({
      method: "PUT",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
  }

  async postKeyWrap(sessionId: string, body: ArchiveKeyWrapPostRequest): Promise<void> {
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/keywraps`, () => ({
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
  }

  async rotateKeyEpoch(sessionId: string, operationId?: string, lease?: WriterLease): Promise<ArchiveRotateKeyResponse> {
    const body: ArchiveRotateKeyRequest = { reason: "resume", ...lease };
    if (operationId !== undefined) body.operationId = operationId;
    const r = await this.relayFetch(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/rotate-key`, () => ({
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    }));
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveRotateKeyResponse;
  }

  async putObject(putUrl: string, ciphertext: Uint8Array): Promise<void> {
    const r = await this.f(putUrl, {
      method: "PUT",
      body: ciphertext,
      headers: { "content-type": "application/octet-stream" },
    });
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
  }
}

export class ArchiveHttpError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`archive http ${status}: ${body.slice(0, 200)}`);
  }
}
