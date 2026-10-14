import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { ImportLocalSessions, type LocalImport } from "./StartActions.js";
import { SessionImport } from "../setup/SessionImport.js";

const importer: LocalImport = { folders: [], busy: false, result: undefined, run: async () => {} };

function renderWith(node: React.ReactNode, remote: boolean, enrolled = false) {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: remote });
  if (enrolled) store.getState().setDaemonBindings([{ relayUrl: "wss://relay.test", machineId: "m-1" }]);
  render(<AppProvider value={{ store, controller: {} as unknown as Controller }}>{node}</AppProvider>);
}

/**
 * The import says who else can read what it brings in - but only where there is anyone: with remote
 * workspaces off, the desktop default, there is no workspace to share the machine with.
 */
describe("the import's sharing sentence", () => {
  beforeEach(() => localStorage.clear());

  it("is left out of the home page's import while remote workspaces are off", () => {
    renderWith(<ImportLocalSessions importer={importer} />, false);
    expect(screen.getByText(/Adds a project for each folder/)).toBeDefined();
    expect(screen.queryByText(/shared with a workspace/)).toBeNull();
  });

  /**
   * Switching the experiment off does not undo an enrolment made before it: the engine still holds a
   * relay binding, a share made then still stands, and the warning has to keep saying so.
   */
  it("is still said while remote workspaces are off on a machine already enrolled with a relay", () => {
    renderWith(<ImportLocalSessions importer={importer} />, false, true);
    expect(screen.getByText(/shared with a workspace/)).toBeDefined();
  });

  it("is said on the home page's import while remote workspaces are on", () => {
    renderWith(<ImportLocalSessions importer={importer} />, true);
    expect(screen.getByText(/Adds a project for each folder.*shared with a workspace/)).toBeDefined();
  });

  it("is left out of setup's import while remote workspaces are off, and said while on", () => {
    renderWith(<SessionImport importer={importer} />, false);
    expect(screen.queryByText(/shared with a workspace/)).toBeNull();
    renderWith(<SessionImport importer={importer} />, true);
    expect(screen.getByText(/shared with a workspace/)).toBeDefined();
  });
});
