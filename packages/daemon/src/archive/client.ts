import type {
  ArchiveCreateRequest,
  ArchiveInfo,
  ArchiveKeyWrapPostRequest,
  ArchiveStatusPatch,
  ChunkConfirmRequest,
  ChunkRegisterRequest,
  ChunkRegisterResponse,
} from "@cadre/protocol";

export interface ArchiveClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export class ArchiveClient {
  constructor(private readonly opts: ArchiveClientOptions) {}

  private get f(): typeof fetch {
    return this.opts.fetchImpl ?? fetch;
  }

  private get baseUrl(): string {
    return this.opts.baseUrl.replace(/\/$/, "");
  }

  private get authHeaders(): Record<string, string> {
    return {
      authorization: `Bearer ${this.opts.token}`,
      "content-type": "application/json",
    };
  }

  async createArchive(body: ArchiveCreateRequest): Promise<ArchiveInfo> {
    const r = await this.f(`${this.baseUrl}/archives`, {
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveInfo;
  }

  async findArchive(sessionId: string): Promise<ArchiveInfo | null> {
    const r = await this.f(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}`, {
      headers: { authorization: `Bearer ${this.opts.token}` },
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveInfo;
  }

  async patchStatus(sessionId: string, body: ArchiveStatusPatch): Promise<ArchiveInfo> {
    const r = await this.f(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ArchiveInfo;
  }

  async registerChunk(sessionId: string, body: ChunkRegisterRequest): Promise<ChunkRegisterResponse> {
    const r = await this.f(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/chunks`, {
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
    return await r.json() as ChunkRegisterResponse;
  }

  async confirmChunk(sessionId: string, index: number, body: ChunkConfirmRequest): Promise<void> {
    const r = await this.f(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/chunks/${index}`, {
      method: "PUT",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
  }

  async postKeyWrap(sessionId: string, body: ArchiveKeyWrapPostRequest): Promise<void> {
    const r = await this.f(`${this.baseUrl}/archives/${encodeURIComponent(sessionId)}/keywraps`, {
      method: "POST",
      headers: this.authHeaders,
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new ArchiveHttpError(r.status, await r.text());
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
