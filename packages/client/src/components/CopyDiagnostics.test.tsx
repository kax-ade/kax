/**
 * #750: the bundle is **shown before it is copied**, and what is copied is exactly what was shown.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyDiagnostics } from "./CopyDiagnostics.js";

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("CopyDiagnostics", () => {
  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });

  it("opens a preview first and copies only from inside it", async () => {
    const writeText = vi.fn(async () => {});
    stubClipboard(writeText);
    const onOpen = vi.fn();
    render(<CopyDiagnostics build={() => "CADRE diagnostics\napp: 0.2.0"} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(writeText).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
    const preview = screen.getByLabelText<HTMLTextAreaElement>("diagnostics bundle");
    expect(preview.value).toBe("CADRE diagnostics\napp: 0.2.0");

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(preview.value));
    expect(await screen.findByText(/Copied/)).toBeDefined();
  });

  it("says so when there is no clipboard, leaving the text to copy by hand", () => {
    render(<CopyDiagnostics build={() => "bundle"} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(screen.getByText(/Could not copy/)).toBeDefined();
  });

  it("freezes what was read, offers late data through Refresh, and copies the user's edits", async () => {
    const writeText = vi.fn(async () => {});
    stubClipboard(writeText);
    let log = "daemon log: loading...";
    const { rerender } = render(<CopyDiagnostics build={() => log} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(screen.queryByRole("button", { name: /Refresh/ })).toBeNull();

    log = "daemon log: line 1";
    rerender(<CopyDiagnostics build={() => log} />);
    const preview = screen.getByLabelText<HTMLTextAreaElement>("diagnostics bundle");
    expect(preview.value).toBe("daemon log: loading...");
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));
    expect(preview.value).toBe("daemon log: line 1");

    fireEvent.change(preview, { target: { value: "daemon log: [removed by me]" } });
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("daemon log: [removed by me]"));
  });
});
