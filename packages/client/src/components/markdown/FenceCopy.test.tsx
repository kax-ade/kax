import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MarkdownContent } from "./Markdown.js";

let original: PropertyDescriptor | undefined;
beforeEach(() => { original = Object.getOwnPropertyDescriptor(navigator, "clipboard"); });
afterEach(() => {
  if (original) Object.defineProperty(navigator, "clipboard", original);
  else Reflect.deleteProperty(navigator, "clipboard");
});

function clipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("copy a code block", () => {
  it.each(["compact", "document"] as const)("copies only the source, including indentation and blank lines (%s)", async (variant) => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    const code = '  echo "<script> & $HOME"\n\n    printf done\n';
    const { container } = render(<MarkdownContent variant={variant} text={`Inline \`keep\`.\n\n\`\`\`sh\n${code}\n\`\`\``} />);
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.getByText("sh")).toBeDefined();
    expect(screen.getAllByRole("button", { name: "Copy code" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(code));
    expect(screen.getByRole("status").textContent).toBe("Copied");
    expect(screen.getByRole("button", { name: "Copy code" }).getAttribute("data-copy-state")).toBe("copied");
    expect(container.querySelector("pre button")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
  });

  it("copies an unlabelled fence without copying another block", async () => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    render(<MarkdownContent text={"```\nfirst\n```\n\n```\nsecond\n```"} />);
    expect(screen.getAllByText("Code")).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Copy code" })[1]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("second"));
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it.each(["absent", "rejected"])("reports a clipboard failure (%s) visibly as an alert, leaving the source selectable", async (mode) => {
    if (mode === "absent") Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    else clipboard(async () => { throw new Error("denied"); });
    const { container } = render(<MarkdownContent text={"```\necho hello\n```"} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Could not copy. Select the code and copy it yourself."));
    expect(screen.getByRole("alert").className).not.toContain("sr-only");
    expect(container.querySelector("pre code")?.textContent).toContain("echo hello");
  });

  it("does not report a copy of an old streamed value as a copy of the current value", async () => {
    let finish!: () => void;
    clipboard(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { rerender } = render(<MarkdownContent text={"```\nold\n```"} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    rerender(<MarkdownContent text={"```\nnew\n```"} />);
    finish();
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(""));
    expect(screen.getByRole("button", { name: "Copy code" }).getAttribute("data-copy-state")).toBe("idle");
  });
});
