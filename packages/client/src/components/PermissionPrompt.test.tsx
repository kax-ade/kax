import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    // Deliberately not a text field: see "never takes focus out of a field being typed in". What
    // this pins is that the prompt *is* reachable, not that it may interrupt anyone.
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    expect(document.activeElement).toBe(elsewhere);

    pendingPrompt();

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Deny" }));
    elsewhere.remove();
  });

  it("hands focus back to where it came from once decided", () => {
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();

    const view = pendingPrompt();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Deny" }));

    view.rerender(
      <PermissionPrompt requestId="r-1" tool="Bash" onDecide={vi.fn()} resolution={{ name: "Ada", decision: "allow" }} />,
    );

    expect(document.activeElement).toBe(elsewhere);
    expect(screen.queryByRole("alertdialog")).toBeNull(); // no longer a decision to make
    elsewhere.remove();
  });

  /**
   * A withdrawal ends the decision exactly as a resolution does, so it has to hand focus back and
   * stop being an alert dialog. It used not to exist at all: the prompt stayed live and actionable
   * for a request the gate had already refused.
   */
  it("stops being a decision, and returns focus, when the request is withdrawn", () => {
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();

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

    expect(document.activeElement).toBe(elsewhere);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    // The reason, and nobody's name against it.
    expect(screen.getByRole("status").textContent).toContain("nobody answered within 600s");
    expect(screen.getByRole("status").textContent).not.toMatch(/ by /);
    elsewhere.remove();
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

  /**
   * This used to unmount and re-render, which put focus back on `<body>` before the effect ran - so
   * it asserted the body case under a name about the pane case, and passed no matter what the scope
   * rule did. `rerender` keeps the focused node, which is what makes both of these mean something.
   */
  it("still takes focus from a non-typing element in its own pane", () => {
    const view = render(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <button type="button">open diff</button>
      </div>,
    );
    const other = view.getByRole("button", { name: "open diff" });
    other.focus();
    expect(document.activeElement).toBe(other);

    view.rerender(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <button type="button">open diff</button>
        <PermissionPrompt requestId="r-4" tool="Bash" onDecide={vi.fn()} />
      </div>,
    );
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Deny" }));
  });

  it("never takes focus out of a field being typed in, even in its own pane", () => {
    const view = render(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <textarea aria-label="composer" defaultValue="half a sen" />
      </div>,
    );
    const composer = view.getByLabelText("composer");
    composer.focus();

    view.rerender(
      <div {...{ [PROMPT_SCOPE_ATTR]: "session-mine" }}>
        <textarea aria-label="composer" defaultValue="half a sen" />
        <PermissionPrompt requestId="r-5" tool="Bash" onDecide={vi.fn()} />
      </div>,
    );

    /**
     * The scope rule permitted this, because the composer is inside the prompt's own panel - so the
     * one place focus must never leave was the one place it was allowed to leave. Measured in the
     * shipping app before the fix: a draft stopped at "half a sen" while the rest of the sentence
     * went to the Deny button, where its first **space activated Deny** - recording a decision the
     * user never made, against their name. Deny is the conservative direction, so nothing unsafe was
     * granted; that does not make an unmeant decision in an audit trail acceptable.
     */
    expect(document.activeElement).toBe(composer);
    // Still announced, still reachable - only the grab is withheld.
    expect(view.getByRole("alertdialog")).toBeDefined();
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

  it("names a local decider as claimed and unverified (#893)", () => {
    render(
      <PermissionPrompt
        requestId="r-1"
        tool="Bash"
        onDecide={vi.fn()}
        resolution={{ name: "Ada", decision: "allow", local: true }}
      />,
    );
    expect(screen.getByText("Approved by Ada (local, unverified)")).toBeDefined();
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

/**
 * The measured defect: **a second click approves a different, unread request.**
 *
 * `SessionPanel` renders whichever request is still unanswered, so when one resolves and another
 * arrives, the same element in the same position with the same button silently becomes a different
 * question. Clicking Allow changed nothing on screen - the bar waits for the daemon - so a user on a
 * slow link clicking twice was ordinary behaviour, and the second click was measured landing on a
 * freshly-arrived `rm -rf /` the user had never seen.
 */
describe("PermissionPrompt: a click can only answer the request it was aimed at", () => {
  it("does not let a click approve a request that has only just replaced another", async () => {
    const onDecide = vi.fn();
    const view = render(<PermissionPrompt requestId="r-1" tool="Bash(pnpm test)" onDecide={onDecide} />);
    // Armed after the delay, so the first request can be answered normally.
    await waitFor(() => expect(screen.getByRole("button", { name: "Allow" })).not.toHaveProperty("disabled", true));
    screen.getByRole("button", { name: "Allow" }).click();
    expect(onDecide).toHaveBeenCalledWith("r-1", "allow");

    // The daemon has not answered yet; a new request takes the bar over. This is the moment the
    // second click of a double-click would land.
    view.rerender(<PermissionPrompt requestId="r-DANGER" tool="Bash(rm -rf /)" onDecide={onDecide} />);
    screen.getByRole("button", { name: /Allow/ }).click();

    // Never approved, and specifically never approved *by that click*.
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).not.toHaveBeenCalledWith("r-DANGER", "allow");
  });

  it("acknowledges the click instead of looking untouched, and refuses to send twice", async () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Allow" })).not.toHaveProperty("disabled", true));

    // `fireEvent`, not `.click()`: the assertion below is on what the user *sees* after the click,
    // so the re-render has to have been flushed.
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    // The feedback is the whole point: with none, clicking again is the reasonable thing to do.
    expect(screen.getAllByText("Sending…").length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Sending…" })[0]!);
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  /**
   * Deny is deliberately not delayed. Making the conservative answer harder to give than the
   * dangerous one would have the trade backwards - the delay exists to protect against approving
   * something unread, and denying something unread costs a retry.
   */
  it("leaves Deny available immediately", () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
    screen.getByRole("button", { name: "Deny" }).click();
    expect(onDecide).toHaveBeenCalledWith("r-1", "deny");
  });
});
