import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AltchaDeps } from "../../altcha/useAltcha.js";
import { platform } from "../../platform/index.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";
import { CredentialsStep } from "./CredentialsStep.js";

/**
 * The hosted relay's beta terms and privacy notice, linked from the sign-in dialog (#753).
 *
 * Only an account on the official relay is covered by them, so the relay under the form decides
 * whether they appear -- and on which tab they read as consent.
 */

const OFFICIAL = "https://cadre.example.com";

function noProof(): AltchaDeps {
  return { fetchChallenge: async () => null, solve: async () => ({ ok: true, payload: "P", number: 1 }) };
}

function renderStep(relayUrl: string, openExternal: Platform["openExternal"] = vi.fn(async () => {})) {
  render(
    <PlatformProvider value={{ ...platform, openExternal }}>
      <CredentialsStep
        relayUrl={relayUrl}
        officialRelayUrl={OFFICIAL}
        onAuthenticated={() => {}}
        fetchImpl={(async () => new Response("{}")) as unknown as typeof fetch}
        altchaDeps={noProof()}
      />
    </PlatformProvider>,
  );
  return openExternal;
}

describe("the legal links on the sign-in form", () => {
  it("are consent on the create-account tab, opening the official relay's pages in the browser", async () => {
    const openExternal = renderStep(`${OFFICIAL}/`);
    fireEvent.click(screen.getByRole("tab", { name: "Create account" }));
    const consent = screen.getByTestId("legal-consent");
    expect(consent.textContent).toMatch(/By creating an account you agree to the beta terms/);
    fireEvent.click(screen.getByRole("link", { name: "beta terms" }));
    expect(openExternal).toHaveBeenCalledWith(`${OFFICIAL}/terms`);
    fireEvent.click(screen.getByRole("link", { name: "privacy notice" }));
    expect(openExternal).toHaveBeenCalledWith(`${OFFICIAL}/privacy`);
  });

  it("are a plain footer on the sign-in tab", () => {
    renderStep(OFFICIAL);
    expect(screen.queryByTestId("legal-consent")).toBeNull();
    expect(screen.getByTestId("legal-footer")).toBeDefined();
    expect(screen.getByRole("link", { name: "Privacy notice" }).getAttribute("href")).toBe(`${OFFICIAL}/privacy`);
  });

  it("are absent for somebody else's relay, whose terms are not ours to state", () => {
    renderStep("https://relay.someone-else.test");
    expect(screen.queryByTestId("legal-footer")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Create account" }));
    expect(screen.queryByTestId("legal-consent")).toBeNull();
  });

  it("print the URL when the browser cannot be opened", async () => {
    renderStep(OFFICIAL, vi.fn(async () => { throw new Error("no browser"); }));
    fireEvent.click(screen.getByRole("link", { name: "Beta terms" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(`${OFFICIAL}/terms`));
  });
});
