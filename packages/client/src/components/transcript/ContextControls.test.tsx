import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { SessionContextResultMsg } from "@cadre/protocol";
import { ContextControlsContent, QUOTA_STALE_MS, quotaIsStale } from "./ContextControls.js";

const result = (extra: Partial<SessionContextResultMsg> = {}): SessionContextResultMsg => ({ type: "session.context.result", sessionId: "s-1", requestId: "r-1", ok: true, canCompact: true, canReadQuota: true, ...extra });
const limits = () => ({ measuredAt: new Date().toISOString(), available: true, windows: [{ id: "5h", minutes: 300, usedPercent: 35 }, { id: "week", minutes: 10080 }] });

describe("explicit context controls", () => {
  it("reports unknown until a refresh and keeps a failed refresh visibly stale", async () => {
    const request = vi.fn().mockResolvedValueOnce(result()).mockResolvedValueOnce(result({ quota: limits() })).mockRejectedValueOnce(new Error("provider offline"));
    render(<ContextControlsContent request={request} writable busy={false} />);
    const refresh = await screen.findByRole("button", { name: "Refresh limits" });
    expect(screen.getByText(/Limits have not been read/)).toBeTruthy();
    await userEvent.click(refresh);
    expect(await screen.findByText("35% used")).toBeTruthy();
    expect(screen.getByText("Weekly limit")).toBeTruthy();
    expect(screen.getByText("Unknown usage")).toBeTruthy();
    await userEvent.click(refresh);
    expect(await screen.findByText(/Last reading is stale/)).toBeTruthy();
    expect(screen.getByText("35% used")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("provider offline");
  });

  it("disables unsupported and busy compaction; successful dispatch only says requested", async () => {
    const request = vi.fn().mockResolvedValue(result({ canCompact: false }));
    const { rerender } = render(<ContextControlsContent request={request} writable busy={false} />);
    expect(await screen.findByText(/does not support manual compaction/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Compact now" }) as HTMLButtonElement).disabled).toBe(true);
    const supported = vi.fn().mockResolvedValue(result());
    rerender(<ContextControlsContent request={supported} writable busy />);
    expect(await screen.findByText(/Wait for the current turn/)).toBeTruthy();
    rerender(<ContextControlsContent request={supported} writable busy={false} />);
    await userEvent.click(screen.getByRole("button", { name: "Compact now" }));
    expect(await screen.findByText(/Compaction requested/)).toBeTruthy();
    expect(supported.mock.calls.at(-1)).toEqual(["compact"]);
  });

  it("clears an earlier dispatch acknowledgement when a later compaction is refused", async () => {
    const request = vi.fn().mockResolvedValueOnce(result()).mockResolvedValueOnce(result()).mockRejectedValueOnce(new Error("wait for current turn"));
    render(<ContextControlsContent request={request} writable busy={false} />);
    const compact = await screen.findByRole("button", { name: "Compact now" });
    await userEvent.click(compact);
    expect(await screen.findByText(/Compaction requested/)).toBeTruthy();
    await userEvent.click(compact);
    expect((await screen.findByRole("alert")).textContent).toContain("wait for current turn");
    expect(screen.queryByText(/Compaction requested/)).toBeNull();
  });

  it("marks expired/reset readings stale instead of assuming the quota reset to zero", () => {
    const quota = limits();
    const now = Date.parse(quota.measuredAt);
    expect(quotaIsStale(quota, now)).toBe(false);
    expect(quotaIsStale(quota, now + QUOTA_STALE_MS)).toBe(true);
    expect(quotaIsStale({ ...quota, windows: [{ id: "x", resetsAt: new Date(now - 1).toISOString() }] }, now)).toBe(true);
  });
});
