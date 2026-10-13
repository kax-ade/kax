import type { Vendor } from "@cadre/protocol";

export const QUICK_SETUP_PAGES = ["appearance", "engine", "node", "agent", "import"] as const;
export type QuickSetupPage = typeof QUICK_SETUP_PAGES[number];
export type QuickSetupTarget = "full" | "node" | "agent" | "import";
export interface QuickSetupProgress {
  version: 1;
  state: "pending" | "deferred" | "completed" | "legacy";
  lastPage?: QuickSetupPage;
  vendor?: Vendor;
}

export function parseQuickSetup(value: unknown, fresh = false): QuickSetupProgress {
  const fallback: QuickSetupProgress = { version: 1, state: fresh ? "pending" : "legacy" };
  if (typeof value !== "object" || value === null) return fallback;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || !["pending", "deferred", "completed", "legacy"].includes(String(row.state))) return fallback;
  const lastPage = row.lastPage === "agent-connection" ? "agent" : row.lastPage === "project" ? "import" : row.lastPage;
  return {
    version: 1,
    state: row.state as QuickSetupProgress["state"],
    ...(QUICK_SETUP_PAGES.includes(lastPage as QuickSetupPage) ? { lastPage: lastPage as QuickSetupPage } : {}),
    ...(["claude", "codex", "gemini"].includes(String(row.vendor)) ? { vendor: row.vendor as Vendor } : {}),
  };
}

export function quickSetupPages(target: QuickSetupTarget): readonly QuickSetupPage[] {
  if (target === "node") return ["engine", "node"];
  if (target === "agent") return ["engine", "node", "agent"];
  if (target === "import") return ["engine", "import"];
  return QUICK_SETUP_PAGES;
}

export function initialQuickSetupPage(
  target: QuickSetupTarget,
  done: Record<QuickSetupPage, boolean>,
  saved?: QuickSetupPage,
): QuickSetupPage {
  const pages = quickSetupPages(target);
  if (target === "full" && saved === undefined) return "appearance";
  const first = pages.find((page) => !done[page]);
  if (saved && pages.includes(saved) && pages.slice(0, pages.indexOf(saved)).every((page) => done[page])) return saved;
  return first ?? pages[pages.length - 1]!;
}
