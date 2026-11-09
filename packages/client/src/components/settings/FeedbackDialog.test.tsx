import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FeedbackDialog } from "./FeedbackDialog.js";
import { PlatformProvider } from "../../platform/context.js";
import { platform } from "../../platform/index.js";

function fill() {
  fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Broken password=secret-value" } });
  fireEvent.change(screen.getByLabelText("What happened? What did you expect?"), { target: { value: "Expected a working view" } });
}
const saved = { saved: true, confirmed: true };

describe("feedback selection and review", () => {
  it("collects no diagnostics until selected; saves exactly the preview and never sends it", async () => {
    const buildDiagnostics = vi.fn(() => "token=diagnostic-secret-value");
    const save = vi.fn(async () => saved);
    const openExternal = vi.fn(async () => {});
    const selected = vi.fn();
    render(<PlatformProvider value={{ ...platform, openExternal }}><FeedbackDialog buildDiagnostics={buildDiagnostics} onDiagnosticsSelected={selected} onClose={() => {}} save={save} /></PlatformProvider>);
    fill();
    expect(buildDiagnostics).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save report (.json)" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    expect(buildDiagnostics).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLTextAreaElement>("Report text (redacted)").value).not.toContain("secret-value");
    fireEvent.click(screen.getByLabelText("Include redacted diagnostics"));
    expect(selected).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Report text (redacted)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    const text = screen.getByLabelText<HTMLTextAreaElement>("Report text (redacted)").value;
    expect(text).toContain("Diagnostics");
    expect(text).not.toContain("diagnostic-secret-value");
    fireEvent.click(screen.getByRole("button", { name: "Save report (.json)" }));
    await screen.findByText("Report saved. Attach it to your feedback when ready.");
    expect(save).toHaveBeenCalledOnce();
    const args = (save.mock.calls as unknown as [string, string, Uint8Array][])[0]!;
    expect(JSON.parse(new TextDecoder().decode(args[2]))).toEqual({ format: "cadre-feedback/v1", text, screenshot: null });
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open issue tracker" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://github.com/Gear-for-games/gear-cadre/issues/new"));
    expect(openExternal.mock.calls[0]).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "New subject" } });
    expect(screen.queryByLabelText("Report text (redacted)")).toBeNull();
  });
  it("freezes reviewed diagnostics and includes late logs only on another review", () => {
    const { rerender } = render(<FeedbackDialog buildDiagnostics={() => "daemon log: loading"} onClose={() => {}} />);
    fill(); fireEvent.click(screen.getByLabelText("Include redacted diagnostics"));
    fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    const original = screen.getByLabelText<HTMLTextAreaElement>("Report text (redacted)").value;
    expect(original).toContain("daemon log: loading");
    rerender(<FeedbackDialog buildDiagnostics={() => "daemon log: newly loaded lines"} onClose={() => {}} />);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Report text (redacted)").value).toBe(original);
    fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Report text (redacted)").value).toContain("daemon log: newly loaded lines");
  });
  it("keeps the draft on save failure/cancellation and reports browser failure", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce({ saved: false, confirmed: false });
    render(<PlatformProvider value={{ ...platform, openExternal: async () => { throw new Error("blocked"); } }}><FeedbackDialog buildDiagnostics={() => ""} onClose={() => {}} save={save} /></PlatformProvider>);
    fill(); fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    fireEvent.click(screen.getByRole("button", { name: "Save report (.json)" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Your draft is still here");
    fireEvent.click(screen.getByRole("button", { name: "Save report (.json)" }));
    await screen.findByText("Nothing was saved.");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Subject").value).toContain("Broken");
    fireEvent.click(screen.getByRole("button", { name: "Open issue tracker" }));
    expect((await screen.findByRole("alert")).textContent).toContain("https://github.com/Gear-for-games/gear-cadre/issues/new");
  });
  it("invalidates review for image selection and discards stale decode results", async () => {
    const pending: ((picture: { dataUrl: string; width: number; height: number }) => void)[] = [];
    const readPicture = vi.fn(() => new Promise<{ dataUrl: string; width: number; height: number }>((resolve) => pending.push(resolve)));
    const save = vi.fn(async () => saved);
    render(<FeedbackDialog buildDiagnostics={() => ""} onClose={() => {}} save={save} readPicture={readPicture} />);
    fill(); fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    const input = screen.getByLabelText("Choose a screenshot (optional)");
    fireEvent.change(input, { target: { files: [new File(["one"], "private-one.png", { type: "image/png" })] } });
    expect(screen.queryByLabelText("Report text (redacted)")).toBeNull();
    expect(screen.getByRole("button", { name: "Review report" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(input, { target: { files: [new File(["two"], "private-two.png", { type: "image/png" })] } });
    await act(async () => { pending[1]!({ dataUrl: "data:image/png;base64,dHdv", width: 2, height: 2 }); });
    await waitFor(() => expect(screen.getByRole("img").getAttribute("src")).toContain("dHdv"));
    await act(async () => { pending[0]!({ dataUrl: "data:image/png;base64,b25l", width: 1, height: 1 }); });
    await waitFor(() => expect(screen.getByRole("img").getAttribute("src")).toContain("dHdv"));
    fireEvent.click(screen.getByRole("button", { name: "Review report" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove screenshot" }));
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByLabelText("Report text (redacted)")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
  it("surfaces decode failure without an attachment or a lost draft", async () => {
    render(<FeedbackDialog buildDiagnostics={() => ""} onClose={() => {}} readPicture={async () => { throw new Error("bad"); }} />);
    fill();
    fireEvent.change(screen.getByLabelText("Choose a screenshot (optional)"), { target: { files: [new File(["bad"], "bad.png", { type: "image/png" })] } });
    expect((await screen.findByRole("alert")).textContent).toContain("Could not prepare this screenshot");
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>("Subject").value).toContain("Broken");
  });
});
