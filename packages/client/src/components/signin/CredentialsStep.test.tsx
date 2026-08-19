import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AltchaDeps } from "../../altcha/useAltcha.js";
import { CredentialsStep } from "./CredentialsStep.js";

/**
 * The create-account tab asks for the password twice.
 *
 * This is the one screen in the flow where a typed password cannot be corrected by trying again:
 * `register` creates the account *with* the typo, and the relay has no idea anything went wrong -
 * it answers 200, the client logs straight in with the same string, and the mistake only surfaces
 * on some later machine that no longer has the value in memory. Hence a second box, and hence a
 * disabled button rather than a warning: there is nothing useful to do with a submission whose
 * password the user has not confirmed.
 */

/** No proof of work, so the button's only gate is the form itself. */
function noProof(): AltchaDeps {
  return {
    fetchChallenge: async () => null,
    solve: async () => ({ ok: true, payload: "P", number: 1 }),
  };
}

/** A relay that accepts the registration and the login that follows it, recording both bodies. */
function relayFetch(): { fetchImpl: typeof fetch; sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    sent.push({ path, ...(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>) });
    const bodies: Record<string, unknown> = {
      "/auth/register": { userId: "u1", emailVerificationRequired: false },
      "/auth/login": { token: "tok", refreshToken: "rt", userId: "u1", displayName: "Ada" },
    };
    return {
      ok: path in bodies,
      status: path in bodies ? 200 : 404,
      url: String(input),
      json: async () => bodies[path],
      text: async () => "{}",
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, sent };
}

function renderStep(props: Partial<Parameters<typeof CredentialsStep>[0]> = {}) {
  const onAuthenticated = vi.fn();
  const { fetchImpl, sent } = relayFetch();
  render(
    <CredentialsStep
      relayUrl="https://relay.test"
      onAuthenticated={onAuthenticated}
      fetchImpl={fetchImpl}
      altchaDeps={noProof()}
      {...props}
    />,
  );
  return { onAuthenticated, sent };
}

/** Everything the register tab needs except the confirmation. */
function fillRegister(password = "correct-horse"): void {
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
  fireEvent.change(screen.getByLabelText("display name"), { target: { value: "Ada Lovelace" } });
  fireEvent.change(screen.getByLabelText("password"), { target: { value: password } });
}

const createButton = () => screen.getByRole("button", { name: "Create account" });

/**
 * Wait until the proof-of-work gate has stopped holding the button down.
 *
 * Without this, "the button is disabled" is not an assertion about the confirmation at all: the
 * altcha state starts as `loading`, which disables the button on its own, so the check would pass
 * against a component that has no second box in it. `noProof` settles to `disabled`, and the
 * notice unmounts when it does -- which is the one observable signal that it has.
 */
async function proofSettled(): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId("altcha-status")).toBeNull());
}

describe("confirming the password on the register tab", () => {
  it("asks twice when creating an account and once when signing in", () => {
    renderStep({ initialMode: "register" });
    expect(screen.getByLabelText("confirm password")).toBeDefined();

    fireEvent.click(screen.getByRole("tab", { name: "Sign in" }));
    // Nothing to confirm on the way in: a typo there costs one round trip and no account.
    expect(screen.queryByLabelText("confirm password")).toBeNull();
  });

  it("will not submit an unconfirmed password", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    await proofSettled();
    // Every other field is valid and nothing else is holding the button, so this is the
    // confirmation and nothing else.
    expect(createButton()).toHaveProperty("disabled", true);
  });

  it("will not submit two passwords that disagree", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-hors" } });
    await proofSettled();

    expect(createButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("The two passwords don't match.")).toBeDefined();
  });

  it("says nothing about a mismatch before a confirmation has been typed", () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    // An empty box is not a wrong answer. Reporting one here would put an error under a field the
    // user has not reached, on the first keystroke of a password they are typing correctly.
    expect(screen.queryByText("The two passwords don't match.")).toBeNull();
  });

  it("withdraws the mismatch once the two agree", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    const confirm = screen.getByLabelText("confirm password");
    fireEvent.change(confirm, { target: { value: "correct-hors" } });
    expect(screen.getByText("The two passwords don't match.")).toBeDefined();

    fireEvent.change(confirm, { target: { value: "correct-horse" } });
    expect(screen.queryByText("The two passwords don't match.")).toBeNull();
    // Awaited, not because the match is async but because the proof-of-work notice starts out
    // "loading" and gates the button until it reports that this relay wants no proof.
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));
  });

  it("registers with the confirmed password, and sends it once", async () => {
    const { onAuthenticated, sent } = renderStep({ initialMode: "register" });
    fillRegister();
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-horse" } });
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));
    fireEvent.click(createButton());

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalled());
    const registered = sent.find((body) => body.path === "/auth/register");
    expect(registered).toMatchObject({ email: "ada@example.com", password: "correct-horse" });
    // The confirmation is this client's check, not the relay's: it must not appear on the wire.
    expect(registered).not.toHaveProperty("confirmation");
    expect(Object.keys(registered ?? {})).not.toContain("confirmPassword");
  });
});
