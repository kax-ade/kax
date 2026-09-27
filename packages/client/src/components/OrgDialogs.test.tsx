import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { NewWorkspaceDialog } from "./OrgDialogs.js";

// The create dialogs are forms, as `WorkspaceDialog` is: Enter in the name field creates, and Cancel
// (a `type="button"`) never does.
it("creates the workspace on Enter in the name field", async () => {
  const createWorkspace = vi.fn(async () => {});
  const onClose = vi.fn();
  render(
    <AppProvider value={{ store: createSessionStore(), controller: { createWorkspace } as unknown as Controller }}>
      <NewWorkspaceDialog onClose={onClose} />
    </AppProvider>,
  );

  await userEvent.type(screen.getByRole("textbox"), "Studio{Enter}");

  await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Studio"));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it("does not create anything from Cancel", async () => {
  const createWorkspace = vi.fn(async () => {});
  const onClose = vi.fn();
  render(
    <AppProvider value={{ store: createSessionStore(), controller: { createWorkspace } as unknown as Controller }}>
      <NewWorkspaceDialog onClose={onClose} />
    </AppProvider>,
  );

  await userEvent.type(screen.getByRole("textbox"), "Studio");
  await userEvent.click(screen.getByRole("button", { name: /cancel/i }));

  expect(onClose).toHaveBeenCalledTimes(1);
  expect(createWorkspace).not.toHaveBeenCalled();
});
