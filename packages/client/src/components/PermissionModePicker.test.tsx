import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { pickOption } from "../test-support/select.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";
import { PermissionModePicker } from "./PermissionModePicker.js";

/**
 * The approval-mode pill, on its own — the shared half of the two composers.
 *
 * What is asserted here is deliberately narrow and almost entirely about *refusals and honesty*:
 * which rows a vendor is offered, that switching the gate off looks different from leaving it on,
 * and that a mode this build cannot name is shown rather than smoothed over. Whether the daemon
 * accepts any of it is `crates/cadre-daemon/tests/permission_mode.rs`' subject, and the whole
 * reason this component is not optimistic.
 */
const label = () => screen.getByRole("combobox");

describe("the approval mode pill", () => {
  it("shows the mode the daemon reported, and reads `ask` for a daemon that reported none", () => {
    const { rerender } = render(
      <PermissionModePicker vendor="claude" mode={undefined} onChange={vi.fn()} />,
    );
    // Absent is `ask` — a daemon that predates the field asks about everything, which is the safe
    // reading and also the true one.
    expect(label().getAttribute("aria-label")).toBe("Approvals for this conversation: Ask for approval");

    rerender(<PermissionModePicker vendor="claude" mode="bypass" onChange={vi.fn()} />);
    expect(label().getAttribute("aria-label")).toBe("Approvals for this conversation: Full access");
  });

  /*
    The state has to be visible without reading the label, because the label is the thing a reader
    skims past. Both the tone and the tooltip are asserted: colour alone is the one cue a reader who
    cannot distinguish it does not get, which is why the glyph changes too.
  */
  it("marks a session nobody is being asked about, and says so on hover", () => {
    const { rerender } = render(
      <PermissionModePicker vendor="claude" mode="ask" onChange={vi.fn()} />,
    );
    expect(label().className).not.toContain("text-destructive");
    expect(tooltipLabel(label())).toBeNull();

    rerender(<PermissionModePicker vendor="claude" mode="bypass" onChange={vi.fn()} />);
    expect(label().className).toContain("text-destructive");
    expect(tooltipLabel(label())).toBe(
      "Approvals are off for this conversation. Every tool call runs without asking.",
    );
  });

  it("sends the picked mode, in the wire's vocabulary", async () => {
    const onChange = vi.fn();
    render(<PermissionModePicker vendor="claude" mode="ask" onChange={onChange} />);

    await pickOption(userEvent.setup(), label(), "Full access");

    expect(onChange).toHaveBeenCalledWith("bypass");
  });

  /**
   * A row the vendor has no equivalent for is **disabled with the reason on it**, not hidden.
   *
   * `DraftControls`' rule for a provider a machine cannot run, and it applies here for the same
   * reason: a control that is simply missing for a reason nobody states is indistinguishable from
   * one that is broken, and it is also how a reader never learns the mode exists.
   */
  // Codex desktop's three postures for both vendors (owner, 2026-10-24): "Approve for me" is the
  // vendor's own reviewer, offered where one exists, and drawn apart from both asking and Full access.
  it("offers Approve for me where the vendor has a reviewer, and says on hover what it means", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const codex = render(<PermissionModePicker vendor="codex" mode="ask" onChange={onChange} />);
    await pickOption(user, label(), "Approve for me");
    expect(onChange).toHaveBeenCalledWith("auto");
    codex.unmount();

    const auto = render(<PermissionModePicker vendor="claude" mode="auto" onChange={vi.fn()} />);
    expect(label().getAttribute("aria-label")).toBe("Approvals for this conversation: Approve for me");
    expect(label().className).not.toContain("text-destructive");
    expect(tooltipLabel(label())).toBe("A reviewer approves the requests it judges safe. Only the rest come to you.");
    auto.unmount();

    render(<PermissionModePicker vendor="gemini" mode="ask" onChange={vi.fn()} />);
    await user.click(label());
    const row = await screen.findByRole("option", { name: /Approve for me/ });
    expect(row.getAttribute("data-disabled")).not.toBeNull();
    expect(row.textContent).toContain("has no reviewer that can approve for you.");
  });

  it("offers plan mode where the vendor has one and disables it, named, where it does not", async () => {
    const user = userEvent.setup();
    // Two renders rather than a `rerender`: the vendor decides the whole option set, and reusing
    // the tree would leave the first menu's rows in the portal for the second query to find.
    const claude = render(<PermissionModePicker vendor="claude" mode="ask" onChange={vi.fn()} />);
    await user.click(label());
    expect(
      (await screen.findByRole("option", { name: /Plan only/ })).getAttribute("data-disabled"),
    ).toBeNull();
    await user.keyboard("{Escape}");
    claude.unmount();

    render(<PermissionModePicker vendor="codex" mode="ask" onChange={vi.fn()} />);
    await user.click(label());
    const plan = await screen.findByRole("option", { name: /Plan only/ });
    expect(plan.getAttribute("data-disabled")).not.toBeNull();
    expect(plan.textContent).toContain("Codex has no plan mode.");
  });

  /**
   * A mode from a newer daemon is **preserved and named as unknown**, not shown as `ask`.
   *
   * `PermissionMode` is an open enum precisely so this string survives the wire, and the whole
   * argument for that over a `catch`-degrade is here: drawing "Ask me" over a session in some other
   * mode would be this control telling its one load-bearing lie.
   *
   * It also has to be a *row*, not only a label — a Radix trigger holding a value no item carries
   * renders blank and gets cleared (see `ui/select.tsx`), so the pill would have gone empty.
   */
  it("names a mode this build does not know rather than drawing it as `ask`", () => {
    render(<PermissionModePicker vendor="claude" mode="read" onChange={vi.fn()} />);

    expect(label().getAttribute("aria-label")).toBe("Approvals for this conversation: Unknown (read)");
    expect(label().textContent).toContain("Unknown (read)");
    /*
      And it does **not** wear the reassuring appearance, which an independent review was right to
      press on: a mode this build cannot name might be gated or ungated, so drawing it with the same
      tick and the same neutral tone as "Ask me" would be the one lie this control must not tell.
    */
    expect(label().className).toContain("text-warn");
    expect(label().querySelector("svg")?.getAttribute("class")).toContain("shield-question");
    expect(tooltipLabel(label())).toBe(
      "This session is in a mode this version of CADRE does not know about.",
    );
  });

  it("goes dead where the reader cannot write, with the reason as its title", () => {
    render(
      <PermissionModePicker
        vendor="claude"
        mode="ask"
        disabled
        disabledWhy="This session cannot be written to from here."
        onChange={vi.fn()}
      />,
    );

    expect((label() as HTMLButtonElement).disabled).toBe(true);
    expect(tooltipLabel(label())).toBe("This session cannot be written to from here.");
  });
});
