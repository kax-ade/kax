import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PROMPT_SCOPE_ATTR, PermissionPrompt } from "./PermissionPrompt.js";

/**
 * The prompt is the app's highest-stakes control, and it is rendered *before* the composer in DOM
 * order. Everything here is about whether a person who is not looking at it can find it: the
 * assertions are on `document.activeElement` and on computed accessibility properties, never on a
 * class name.
 */
describe("PermissionPrompt", () => {
  function pendingPrompt(onDecide = vi.fn()) {
    return render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
  }

  it("announces itself as an alert dialog described by the request", () => {
    pendingPrompt();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toBeDefined();
    // Named and described by the text on screen, so the two cannot drift apart. The ids come from
    // `useId` rather than from the request id, which can be empty, repeated across panes, or contain
    // whitespace - none of which is a usable IDREF.
    const titleId = dialog.getAttribute("aria-labelledby") ?? "";
    const bodyId = dialog.getAttribute("aria-describedby") ?? "";
    expect(titleId).not.toContain(" ");
    expect(document.getElementById(titleId)?.textContent).toMatch(/permission request/i);
    expect(document.getElementById(bodyId)?.textContent).toContain("Bash");
  });

  it("moves focus to Deny, the safe default", () => {
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();
    expect(document.activeElement).toBe(composer);

    pendingPrompt();

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Deny" }));
    composer.remove();
  });

  it("hands focus back to where it came from once decided", () => {
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();

    const view = pendingPrompt();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Deny" }));

    view.rerender(
      <PermissionPrompt requestId="r-1" tool="Bash" onDecide={vi.fn()} resolution={{ name: "Ada", decision: "allow" }} />,
    );

    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole("alertdialog")).toBeNull(); // no longer a decision to make
    composer.remove();
  });

  /**
   * A withdrawal ends the decision exactly as a resolution does, so it has to hand focus back and
   * stop being an alert dialog. It used not to exist at all: the prompt stayed live and actionable
   * for a request the gate had already refused.
   */
  it("stops being a decision, and returns focus, when the request is withdrawn", () => {
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();

    const view = pendingPrompt();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Deny" }));

    view.rerender(
      <PermissionPrompt
        requestId="r-1"
        tool="Bash"
        onDecide={vi.fn()}
        withdrawal={{ reason: "nobody answered within 600s, so Bash was refused" }}
      />,
    );

    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    // The reason, and nobody's name against it.
    expect(screen.getByRole("status").textContent).toContain("nobody answered within 600s");
    expect(screen.getByRole("status").textContent).not.toMatch(/ by /);
    composer.remove();
  });

  it("does not yank focus back from somewhere the user has since moved to", () => {
    const composer = document.createElement("textarea");
    const elsewhere = document.createElement("button");
    document.body.append(composer, elsewhere);
    composer.focus();

    const view = pendingPrompt();
    elsewhere.focus(); // the user went to read something else instead of deciding

    view.rerender(
      <PermissionPrompt requestId="r-1" tool="Bash" onDecide={vi.fn()} resolution={{ name: "Ada", decision: "deny" }} />,
    );

    expect(document.activeElement).toBe(elsewhere);
    composer.remove();
    elsewhere.remove();
  });

  /**
   * Two panes, each with its own pending request, is reachable in a split editor. A request in a pane
   * the user is not looking at must not pull focus out of the one they are typing in - that is the
   * same defect as an unreachable prompt, pointing the other way.
   */
  it("does not take focus out of another pane", () => {
    const other = document.createElement("div");
    other.setAttribute(PROMPT_SCOPE_ATTR, "session-other");
    const composer = document.createElement("textarea");
    other.appendChild(composer);
    document.body.appendChild(other);
    composer.focus();

    render(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <PermissionPrompt requestId="r-3" tool="Bash" onDecide={vi.fn()} />
      </div>,
    );

    expect(document.activeElement).toBe(composer);
    // It is still announced and still reachable - only the focus grab is withheld.
    expect(screen.getByRole("alertdialog")).toBeDefined();
    other.remove();
  });

  it("still takes focus from elsewhere in its own pane", () => {
    const view = render(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <textarea aria-label="composer" />
        <PermissionPrompt requestId="r-4" tool="Bash" onDecide={vi.fn()} />
      </div>,
    );
    const composer = view.getByLabelText("composer");
    composer.focus();
    // Re-render so the effect runs with focus inside the pane.
    view.unmount();

    const second = render(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <textarea aria-label="composer" />
        <PermissionPrompt requestId="r-4" tool="Bash" onDecide={vi.fn()} />
      </div>,
    );
    expect(document.activeElement).toBe(second.getByRole("button", { name: "Deny" }));
  });

  it("gives two prompts on the same page distinct ids", () => {
    render(
      <>
        <PermissionPrompt requestId="" tool="Bash" onDecide={vi.fn()} />
        <PermissionPrompt requestId="" tool="Write" onDecide={vi.fn()} />
      </>,
    );
    const [first, second] = screen.getAllByRole("alertdialog");
    expect(first!.getAttribute("aria-describedby")).not.toBe(second!.getAttribute("aria-describedby"));
    // And each one describes *its own* request.
    expect(document.getElementById(first!.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Bash");
    expect(document.getElementById(second!.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Write");
  });

  it("does not steal focus for a request that is already decided", () => {
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();

    render(
      <PermissionPrompt requestId="r-2" tool="Write" onDecide={vi.fn()} resolution={{ name: "Ada", decision: "allow" }} />,
    );

    expect(document.activeElement).toBe(composer);
    composer.remove();
  });
});
