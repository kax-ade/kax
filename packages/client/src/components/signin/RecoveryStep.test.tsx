import { describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { RecoverWithCode } from "./RecoveryStep.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * The key-file half of the recovery prompt (#755). The recovery itself -- that the file the real
 * `cadre` binary exports certifies a new device -- is proved end to end in
 * `relay/recovery-key-roundtrip.test.ts` under node. What is left for this screen is what a person
 * sees: that the key route is offered at all, that a wrong key is answered as a wrong key rather than
 * as a signed-in device, and that the right one completes the sign-in holding the root.
 */
const ROOT = generateSigningKeyPair();
const DEVICE = generateSigningKeyPair();

function server(): JoinedServer {
  return {
    serverId: "https://relay.test#u-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: DEVICE.publicKey,
    secretKey: DEVICE.secretKey,
    displayName: "tester",
    deviceId: "d-2",
    recoveryPublicKey: ROOT.publicKey,
  };
}

const STATUS = { provisioned: true, recoveryPublicKey: ROOT.publicKey, devicesMissingWrap: [] };

function renderStep(onRecovered = vi.fn()) {
  // The only relay call this route makes is the certificate PUT, and a failure there is swallowed by
  // design (`certify`), so a relay that refuses everything is enough to prove the screen's own logic.
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "offline" }), { status: 503 }));
  render(
    <RecoverWithCode
      server={server()}
      token="tok"
      status={STATUS}
      onRecovered={onRecovered}
      onSkipped={() => undefined}
      fetchImpl={fetchImpl as unknown as typeof fetch}
    />,
  );
  return { onRecovered, fetchImpl };
}

describe("RecoverWithCode, with an exported key", () => {
  it("offers the key route beside the code", () => {
    renderStep();
    expect(screen.getByRole("button", { name: "Recover with code" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Use a recovery key instead" })).toBeDefined();
  });

  it("completes the sign-in holding the root when the pasted file is this account's", async () => {
    const { onRecovered } = renderStep();
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    fireEvent.change(screen.getByLabelText("recovery key"), {
      target: { value: `CADRE account recovery key\n\nRecovery key:         ${ROOT.secretKey}\n` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));

    await waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1));
    const recovered = onRecovered.mock.calls[0]![0] as JoinedServer;
    expect(recovered.usk).toBe(ROOT.secretKey);
    expect(recovered.recoverySecretKey).toBe(ROOT.secretKey);
    expect(recovered.recoveryPublicKey).toBe(ROOT.publicKey);
  });

  // StrictMode runs an effect's cleanup and then mounts it again. The unmount guard was only ever
  // cleared, so after that double pass every recovery result was dropped as if the dialog had been
  // closed, and the button stayed on "busy" forever. The app mounts under StrictMode in development.
  it("still completes under StrictMode's double mount", async () => {
    const onRecovered = vi.fn();
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 503 }));
    render(
      <StrictMode>
        <RecoverWithCode
          server={server()}
          token="tok"
          status={STATUS}
          onRecovered={onRecovered}
          onSkipped={() => undefined}
          fetchImpl={fetchImpl as unknown as typeof fetch}
        />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    fireEvent.change(screen.getByLabelText("recovery key"), {
      target: { value: `CADRE account recovery key\n\nRecovery key:         ${ROOT.secretKey}\n` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));

    await waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1));
  });

  it("answers another account's key as a wrong key, and does not sign in", async () => {
    const { onRecovered } = renderStep();
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    fireEvent.change(screen.getByLabelText("recovery key"), {
      target: { value: generateSigningKeyPair().secretKey },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));

    expect(await screen.findByText(/not the recovery key for this account/)).toBeDefined();
    expect(onRecovered).not.toHaveBeenCalled();
  });

  it("says no key was found in text that holds none, and asks the relay nothing", async () => {
    const { onRecovered, fetchImpl } = renderStep();
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    fireEvent.change(screen.getByLabelText("recovery key"), { target: { value: "my notes, no key here" } });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));

    expect(await screen.findByText(/No recovery key found in that text/)).toBeDefined();
    expect(onRecovered).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("says the text holds two keys when the file was pasted twice", async () => {
    const { fetchImpl } = renderStep();
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    const once = `Recovery key:  ${ROOT.secretKey}`;
    fireEvent.change(screen.getByLabelText("recovery key"), { target: { value: `${once}\n${once}` } });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));
    expect(await screen.findByText(/more than one recovery key/)).toBeDefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("switches between the code and the key without losing the way back", () => {
    renderStep();
    fireEvent.click(screen.getByRole("button", { name: "Recover with code" }));
    expect(screen.getByLabelText("recovery code")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    expect(screen.getByLabelText("recovery key")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    expect(screen.getByLabelText("recovery code")).toBeDefined();
  });
});


// The disabled Recover's busy words are announced, and the region is silent until something runs.
describe("RecoverWithCode progress", () => {
  it("announces recovering while the request is in flight, and nothing before", async () => {
    let release!: () => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => { release = () => resolve(new Response("{}", { status: 503 })); }));
    render(
      <RecoverWithCode
        server={server()}
        token="tok"
        status={STATUS}
        onRecovered={vi.fn()}
        onSkipped={() => undefined}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use a recovery key instead" }));
    expect(screen.queryAllByRole("status").some((node) => node.textContent === "Recovering...")).toBe(false);
    fireEvent.change(screen.getByLabelText("recovery key"), {
      target: { value: `CADRE account recovery key\n\nRecovery key:         ${ROOT.secretKey}\n` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Recover" }));
    await waitFor(() => expect(screen.getAllByRole("status").some((node) => node.textContent === "Recovering...")).toBe(true));
    expect(fetchImpl).toHaveBeenCalled();
    release();
    // Settled before the test ends: the refusal lands and the busy words go.
    await waitFor(() => expect(screen.queryAllByRole("status").some((node) => node.textContent === "Recovering...")).toBe(false));
  });
});
