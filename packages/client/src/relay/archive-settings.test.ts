import { describe, expect, it, vi } from "vitest";
import { updateWorkspaceArchiveSettings } from "./archive-settings.js";

const settings = {
  id: "w-1",
  name: "Core",
  archiveEnabled: true,
  archiveRetentionDays: 30,
  recoveryMode: "guardians" as const,
  orgRecoveryPublicKey: null,
};

function fakeFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    for (const [expectedUrl, handler] of Object.entries(routes)) {
      if (url === expectedUrl) {
        const out = handler(init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

describe("workspace archive settings REST", () => {
  it("puts the new settings with bearer auth", async () => {
    let request: { auth?: string; method?: string; body?: unknown } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/workspaces/w-1/archive-settings": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        };
        return { body: settings };
      },
    });

    await expect(
      updateWorkspaceArchiveSettings("http://relay.test/", "tok-1", "w-1", { recoveryMode: "guardians", orgRecoveryPublicKey: null }, fetchImpl),
    ).resolves.toEqual(settings);
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: "PUT",
      body: { recoveryMode: "guardians", orgRecoveryPublicKey: null },
    });
  });

  // RecoveryConfigPanel writes settings in the same submit() as the guardian and org
  // provisioning calls, and renders err.message, so this failure has to read the same way.
  it("reports a refused settings write with the relay's reason", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/workspaces/w-1/archive-settings": () => ({ status: 403, body: { error: "forbidden" } }),
    });

    await expect(
      updateWorkspaceArchiveSettings("http://relay.test", "tok-1", "w-1", { recoveryMode: "none" }, fetchImpl),
    ).rejects.toThrowError(
      new Error("updating archive settings failed (403): forbidden. Your account does not have permission for this"),
    );
  });
});
