import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, splitShares } from "@cadre/crypto";
import { RecoveryCeremonyDialog } from "./RecoveryCeremonyDialog.js";

describe("RecoveryCeremonyDialog", () => {
  it("reconstructs the secret from pasted quorum shares", async () => {
    const recovery = generateSigningKeyPair();
    const shares = await splitShares(recovery.secretKey, 2, 3);
    const onRecovered = vi.fn();

    render(
      <RecoveryCeremonyDialog
        flow="guardians"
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
});
