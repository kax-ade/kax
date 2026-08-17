import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { b64, b64decode, generateSigningKeyPair, splitShares } from "@cadre/crypto";
import { matchesPublicKey } from "../crypto/shamir.js";
import { RecoveryCeremonyDialog } from "./RecoveryCeremonyDialog.js";

describe("RecoveryCeremonyDialog", () => {
  it("reconstructs the secret from pasted quorum shares", async () => {
    const recovery = generateSigningKeyPair();
    const shares = await splitShares(recovery.secretKey, 2, 3);
    const onRecovered = vi.fn();

    render(
      <RecoveryCeremonyDialog
        flow="guardians"
        check={matchesPublicKey(recovery.publicKey)}
        threshold={2}
        onRecovered={onRecovered}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("recovery share 1"), { target: { value: shares[0] } });
    fireEvent.change(screen.getByLabelText("recovery share 2"), { target: { value: shares[2] } });
    fireEvent.click(screen.getByRole("button", { name: /reconstruct/i }));

    await waitFor(() => expect(onRecovered).toHaveBeenCalledWith(recovery.secretKey));
  });

  // Issue #143: a mistyped share used to hand the caller 64 bytes of garbage, which failed later
  // as "your archive is corrupt". The ceremony is where the expected public key is known, so it
  // is where the failure is named.
  it("reports a corrupt share instead of handing back a wrong key", async () => {
    const recovery = generateSigningKeyPair();
    const shares = await splitShares(recovery.secretKey, 2, 3);
    const corrupted = b64decode(shares[0]!);
    corrupted[0] = (corrupted[0] as number) ^ 0x01;
    const onRecovered = vi.fn();

    render(
      <RecoveryCeremonyDialog
        flow="guardians"
        check={matchesPublicKey(recovery.publicKey)}
        threshold={2}
        onRecovered={onRecovered}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("recovery share 1"), { target: { value: b64(corrupted) } });
    fireEvent.change(screen.getByLabelText("recovery share 2"), { target: { value: shares[2] } });
    fireEvent.click(screen.getByRole("button", { name: /reconstruct/i }));

    await waitFor(() => expect(screen.getByText(/did not reconstruct the expected key/i)).toBeTruthy());
    expect(onRecovered).not.toHaveBeenCalled();
  });
});
