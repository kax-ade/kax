import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MachineBadge } from "./MachineBadge.js";

function noop(): Controller {
  return {} as unknown as Controller;
}

describe("MachineBadge", () => {
  it("shows the machine name + an online dot when present in the store", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="m-1" /></AppProvider>);

    expect(screen.getByText("dev-box")).toBeDefined();
    expect(screen.getByLabelText(/online/i)).toBeDefined();
  });

  it("shows the offline indicator when machine is offline", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: false, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="m-1" /></AppProvider>);

    expect(screen.getByLabelText(/offline/i)).toBeDefined();
  });

  it("renders 'local' verbatim when machineId === \"local\" and not in the machines map", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="local" /></AppProvider>);

    expect(screen.getByText("local")).toBeDefined();
  });

  it("falls back to the machineId itself when unknown to the store", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><MachineBadge machineId="m-mystery" /></AppProvider>);

    expect(screen.getByText("m-mystery")).toBeDefined();
  });
});
