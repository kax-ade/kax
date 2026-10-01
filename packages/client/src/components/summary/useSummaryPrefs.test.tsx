/**
 * The card's remembered state where there is **no store** (#1077).
 *
 * `SectionKit` is the plugin boundary: `GitSections` reads nothing out of the store - only `useT`
 * and its own daemon hooks - so the moment it is lifted into a plugin (`docs/design-system.md`,
 * "The git sections are a plugin boundary") it renders `Section` under a widget host with no
 * `AppProvider` above it. The card's own unit tests are the other case.
 *
 * The store-less path is a `useState` fallback, and a `useState` on a component that can be reused
 * for a different section id or session id is where a leak would live: the value outlives the key it
 * was stored for. That is what this file holds down, because no store path can pose it.
 */

import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";

import { Section } from "./SectionKit.js";
import { useSectionFolds, useSubagentsView } from "./useSummaryPrefs.js";

/** The section under a *changing* id - what a reused component instance looks like. */
function Reused() {
  const [id, setId] = useState<"plan" | "outputs">("plan");
  return (
    <div>
      <button type="button" data-testid="switch" onClick={() => setId((held) => (held === "plan" ? "outputs" : "plan"))}>
        switch
      </button>
      <Section id={id} title={id}>
        <p data-testid="body">the body</p>
      </Section>
    </div>
  );
}

/** The session key under the same treatment. */
function ReusedSession() {
  const [sessionId, setSessionId] = useState("s-1");
  const { view, setView } = useSubagentsView(sessionId);
  return (
    <div>
      <button type="button" data-testid="switch" onClick={() => setSessionId((held) => (held === "s-1" ? "s-2" : "s-1"))}>
        switch
      </button>
      <span data-testid="view">{view}</span>
      <button type="button" data-testid="unfold" onClick={() => setView("all")}>
        unfold
      </button>
    </div>
  );
}

describe("the card's state with no store above it", () => {
  it("still folds, so the control works in a widget host", () => {
    render(
      <Section id="plan" title="Goals">
        <p data-testid="body">the body</p>
      </Section>,
    );
    const toggle = screen.getByTestId("summary-section-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("body")).toBeNull();
  });

  it("does not carry a fold onto a different section id", () => {
    render(<Reused />);
    fireEvent.click(screen.getByTestId("summary-section-toggle"));
    expect(screen.queryByTestId("body")).toBeNull();

    // The same component instance, now drawing another section. A fallback keyed on nothing would
    // hand `outputs` the fold that belongs to `plan`.
    fireEvent.click(screen.getByTestId("switch"));
    expect(screen.getByTestId("summary-section-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("body")).toBeDefined();
  });

  it("does not carry a subagents view onto a different session", () => {
    render(<ReusedSession />);
    fireEvent.click(screen.getByTestId("unfold"));
    expect(screen.getByTestId("view").textContent).toBe("all");

    fireEvent.click(screen.getByTestId("switch"));
    expect(screen.getByTestId("view").textContent).toBe("default");
  });
});

/**
 * Two sections of the same kind, which is what two open cards are.
 *
 * The body id has to be unique per *instance* while the persisted fold stays keyed per section id:
 * an `aria-controls` naming a body that is not the one it controls is an accessibility defect that
 * no store path can pose, because it is about the DOM rather than the preference.
 */
describe("two sections of the same kind", () => {
  it("give their bodies distinct ids, so each button controls its own", () => {
    render(
      <>
        <Section id="plan" title="Goals">
          <p data-testid="one">one</p>
        </Section>
        <Section id="plan" title="Goals">
          <p data-testid="two">two</p>
        </Section>
      </>,
    );
    const [first, second] = screen.getAllByTestId("summary-section-toggle");
    const controls = [first!.getAttribute("aria-controls"), second!.getAttribute("aria-controls")];
    expect(controls[0]).not.toBeNull();
    expect(controls[1]).not.toBeNull();
    expect(controls[0]).not.toBe(controls[1]);
    // And each names a body that exists, in its own document order.
    expect(document.getElementById(controls[0]!)?.textContent).toBe("one");
    expect(document.getElementById(controls[1]!)?.textContent).toBe("two");
  });
});

/**
 * The plugin sections' fold, with no store.
 *
 * A plugin section cannot call a hook of its own, so the card reads `useSectionFolds()` for it. With
 * no store, that hook's snapshot stays empty - and an earlier revision returned the snapshot and
 * ignored its own fallback, so a plugin section could never fold there while a built-in `Section`
 * beside it folded fine.
 */
describe("useSectionFolds with no store", () => {
  function Folds() {
    const { folded, toggle } = useSectionFolds();
    return (
      <div>
        <span data-testid="folded">{[...folded].sort().join(",")}</span>
        <button type="button" data-testid="toggle" onClick={() => toggle("acme.notes:sec")}>
          toggle
        </button>
      </div>
    );
  }

  it("folds and unfolds a plugin section through its own fallback", () => {
    render(<Folds />);
    expect(screen.getByTestId("folded").textContent).toBe("");
    fireEvent.click(screen.getByTestId("toggle"));
    expect(screen.getByTestId("folded").textContent).toBe("acme.notes:sec");
    fireEvent.click(screen.getByTestId("toggle"));
    expect(screen.getByTestId("folded").textContent).toBe("");
  });
});
