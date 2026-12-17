// Shared by the browser and native hosts. No frame-provided price, balance or token is authoritative.

export type PurchaseQuote = { token: string; cost: number; coins: number; server: string; accountId: string; accountName?: string; assetId: string };
export function purchaseDisclosure(quote: PurchaseQuote, params: Record<string, unknown>) {
  if (typeof quote.token !== "string" || !/^[a-f0-9]{32}$/.test(quote.token) || !Number.isSafeInteger(quote.cost) || quote.cost < 0 || !Number.isSafeInteger(quote.coins) || quote.coins < quote.cost || typeof quote.server !== "string" || quote.server.length > 256 || typeof quote.accountId !== "string" || quote.accountId.length > 256 || typeof quote.assetId !== "string" || quote.assetId !== params.assetId || quote.assetId.length > 256) throw new Error("Invalid purchase quote.");
  const name = typeof quote.accountName === "string" ? quote.accountName.replace(/[\r\n]/g," ").slice(0,120) : quote.accountId;
  return `${quote.cost === 0 ? "Confirm current ownership" : `Spend exactly ${quote.cost} Gear Zero coins`}\nAsset: ${quote.assetId}\nAccount: ${name} (${quote.accountId})\nEnvironment: ${quote.server}\nBalance read: ${quote.coins} coins\nThis buys account ownership only. Import is separate. A later download failure does not refund a purchase. An uncertain reply will not be automatically retried.`;
}

type Build = { id: string; owner: string; machineId: string; project: string; title: string };
export type AllowanceQuote = { token: string; limit: number; spent: number; held: number; remaining: number; coins: number; server: string; accountId: string; accountName?: string; sessionId: string; build?: Build | null };
export function allowanceDisclosure(q: AllowanceQuote, params: Record<string, unknown>, identity: { machineId: string; sessionId?: string }) {
  if (typeof q.token !== "string" || !/^[a-f0-9]{32}$/.test(q.token) || q.limit !== params.limit
    || ![q.limit, q.spent, q.held, q.remaining, q.coins].every(n => Number.isSafeInteger(n) && n >= 0)
    || q.limit > 200 || q.remaining !== Math.max(0, q.limit - q.spent - q.held)
    || typeof q.server !== "string" || q.server.length > 256
    || typeof q.accountId !== "string" || !q.accountId || q.accountId.length > 256) throw new Error("Invalid allowance quote.");
  const build = q.build;
  if (build) {
    if (typeof build.id !== "string" || !/^[a-f0-9-]{36}$/.test(build.id) || q.sessionId !== `build:${build.id}`
      || (params.buildId !== undefined && params.buildId !== build.id) || build.machineId !== identity.machineId
      || typeof build.owner !== "string" || !build.owner || build.owner.length > 256
      || typeof build.project !== "string" || !(/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(build.project)) || build.project.length > 4096
      || typeof build.title !== "string" || !build.title || build.title.length > 200) throw new Error("Invalid native build allowance quote.");
  } else if (params.buildId !== undefined || q.sessionId !== identity.sessionId) throw new Error("Invalid allowance quote: the target changed.");
  const label = build ? `Build: ${build.title}\nBuild ID: ${build.id}\nProject: ${build.project}\nOwner: ${build.owner}\nMachine: ${build.machineId}` : `Chat: ${q.sessionId}`;
  return `Set this ${build ? "build" : "chat"}'s total allowance to ${q.limit} Gear Zero coins\n${label}\nAccount: ${q.accountId}\nEnvironment: ${q.server}\nAlready spent: ${q.spent}; held: ${q.held}; remaining after grant: ${q.remaining}\nBalance read: ${q.coins} coins\nThis does not buy coins or submit a generation. Individual agent tool approvals still apply. Admitted requests may charge after revoke. Interrupted requests retain their reservation until a matching server refund is confirmed.`;
}
