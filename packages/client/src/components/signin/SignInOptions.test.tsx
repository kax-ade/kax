import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SignInOptions } from "./SignInOptions.js";

afterEach(cleanup);
function renderPolicy(localLoginEnabled: boolean, clerkEnabled: boolean) {
  return render(
    <SignInOptions
      relayUrl="https://relay.test"
      onAuthenticated={vi.fn()}
      fetchImpl={async () =>
        new Response(
          JSON.stringify({
            emailVerificationRequired: false,
            localLoginEnabled,
            clerkEnabled,
          }),
        )
      }
    />,
  );
}
it("offers only the AlayaLab browser entry on a Clerk-only relay", async () => {
  renderPolicy(false, true);
  await screen.findByRole("button", { name: "Continue with AlayaLab account" });
  expect(screen.queryByLabelText("password")).toBeNull();
  expect(screen.queryByRole("tab", { name: "Create account" })).toBeNull();
});
it("offers both methods on an opted-in self-hosted relay", async () => {
  renderPolicy(true, true);
  await screen.findByRole("button", { name: "Continue with AlayaLab account" });
  expect(screen.getByLabelText("password")).toBeTruthy();
});
it("keeps password sign-in for a self-hosted relay predating discovery", async () => {
  render(
    <SignInOptions
      relayUrl="https://relay.test"
      onAuthenticated={vi.fn()}
      fetchImpl={async () => new Response("not found", { status: 404 })}
    />,
  );
  await screen.findByLabelText("password");
  expect(
    screen.queryByRole("button", { name: "Continue with AlayaLab account" }),
  ).toBeNull();
});
it("does not expose a password form when discovery fails", async () => {
  render(
    <SignInOptions
      relayUrl="https://relay.test"
      onAuthenticated={vi.fn()}
      fetchImpl={async () => new Response("down", { status: 503 })}
    />,
  );
  await screen.findByRole("alert");
  expect(screen.queryByLabelText("password")).toBeNull();
});
it("offers Sign in with your phone on step 1 and opens the phone sign-in view", async () => {
  renderPolicy(true, false);
  const trigger = await screen.findByRole("button", { name: "Sign in with your phone" });
  fireEvent.click(trigger);
  await screen.findByTestId("phone-signin-step");
});
