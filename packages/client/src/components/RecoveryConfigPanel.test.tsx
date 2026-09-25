import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { pickByLabel } from "../test-support/select.js";
import { RecoveryConfigPanel, type RecoveryDeviceOption } from "./RecoveryConfigPanel.js";

type FetchArgs = [input: RequestInfo | URL, init?: RequestInit];

function devices(prefix: string, count: number): RecoveryDeviceOption[] {
  return Array.from({ length: count }, (_, index) => {
    const keys = generateSigningKeyPair();
    return { deviceId: `${prefix}-${index + 1}`, name: `${prefix} ${index + 1}`, publicKey: keys.publicKey };
  });
}

describe("RecoveryConfigPanel", () => {
  // With nobody to hold a share, the panel said nothing: an empty grid, a threshold and a Save that
  // could never enable. It says why now, instead of drawing the controls.
  it("explains that no device can hold a share yet", () => {
    render(
      <RecoveryConfigPanel
        relayUrl="http://relay.test"
        token="tok-1"
        userId="u-1"
        workspaceId="w-1"
        uskB64={generateSigningKeyPair().secretKey}
        guardianDevices={[]}
        adminDevices={[]}
        initialMode="guardians"
        fetchImpl={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText(/No device can hold a share yet/)).toBeTruthy();
    expect(screen.queryByLabelText(/threshold/i)).toBeNull();
  });

  it("provisions guardian shares with the default 2-of-3 threshold", async () => {
    const userKey = generateSigningKeyPair();
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    const onSaved = vi.fn();

    render(
      <RecoveryConfigPanel
        relayUrl="http://relay.test"
        token="tok-1"
        userId="u-1"
        workspaceId="w-1"
        uskB64={userKey.secretKey}
        guardianDevices={devices("guardian", 3)}
        adminDevices={devices("admin", 5)}
        initialMode="guardians"
        fetchImpl={fetchMock}
        onSaved={onSaved}
      />,
    );

    // The chooser names its group: guardian and admin lists looked identical without it.
    expect(screen.getByText("Guardian devices")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("guardians"));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("http://relay.test/auth/recovery/shares");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tok-1");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ userId: "u-1", threshold: 2, totalShares: 3 });
    expect(body.shares).toHaveLength(3);
  });

  it("persists guardians as the workspace recovery mode and clears a previous org key", async () => {
    const userKey = generateSigningKeyPair();
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async () =>
      new Response(JSON.stringify({ ok: true, recoveryMode: "guardians" }), { status: 200, headers: { "content-type": "application/json" } }));

    render(
      <RecoveryConfigPanel
        relayUrl="http://relay.test"
        token="tok-1"
        userId="u-1"
        workspaceId="w-1"
        uskB64={userKey.secretKey}
        guardianDevices={devices("guardian", 3)}
        adminDevices={devices("admin", 5)}
        initialMode="org-key"
        fetchImpl={fetchMock}
      />,
    );

    await pickByLabel(userEvent.setup(), "recovery mode", "guardians");
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const calls = fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method]);
    // Shares uploaded, the stale org key torn down, and the workspace mode recorded -
    // otherwise new archives keep being wrapped to the old org key.
    // No org-recovery DELETE: that would drop every share generation, and archives
    // written under the old org key stay wrapped to it.
    expect(calls).toEqual([
      ["http://relay.test/auth/recovery/shares", "POST"],
      ["http://relay.test/workspaces/w-1/archive-settings", "PUT"],
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toMatchObject({
      recoveryMode: "guardians",
      orgRecoveryPublicKey: null,
    });
  });

  it("provisions org-key shares with the default 3-of-5 threshold", async () => {
    const userKey = generateSigningKeyPair();
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    const onSaved = vi.fn();

    render(
      <RecoveryConfigPanel
        relayUrl="http://relay.test"
        token="tok-1"
        userId="u-1"
        workspaceId="w-1"
        uskB64={userKey.secretKey}
        guardianDevices={devices("guardian", 3)}
        adminDevices={devices("admin", 5)}
        initialMode="org-key"
        fetchImpl={fetchMock}
        onSaved={onSaved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("org-key"));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("http://relay.test/workspaces/w-1/org-recovery");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ threshold: 3, totalShares: 5, orgRecoveryPublicKey: expect.any(String) });
    expect(body.shares).toHaveLength(5);
  });
});
