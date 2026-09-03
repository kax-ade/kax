# Take-over Composer Overlay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the three-part "occupied session" note block with the ordinary composer, disabled, under a one-line clickable overlay that opens a confirmation dialog for the take-over.

**Architecture:** `SessionPanel`'s `occupied` arm renders `TranscriptComposer` (already disabled via `writable`) inside a `relative` wrapper with an absolutely positioned overlay: a `<button>` for a collaborator, a `role="note"` for an observer. A new `TakeoverDialog` (Radix `Dialog` from `ui/dialog.tsx`) carries the process line and the caveat; confirming runs the existing `sentCommand` + `controller.takeover` path unchanged.

**Tech Stack:** React 18, Radix Dialog, Tailwind, vitest + testing-library, Playwright.

Spec: `docs/superpowers/specs/2026-09-03-takeover-overlay-design.md`.

---

## File structure

- Create `packages/client/src/components/TakeoverDialog.tsx` — the confirmation dialog, presentation only (props: `open`, `process`, `caveat`, `confirmLabel`, `onConfirm`, `onClose`).
- Create `packages/client/src/components/TakeoverDialog.test.tsx` — dialog unit tests.
- Modify `packages/client/src/components/SessionPanel.tsx` — the `occupancy` derivation (~L411), `composerReason` (~L87), the `occupied` arm (~L1523), new `confirmingTakeover` state.
- Modify `packages/client/src/i18n/catalogs/en/session.ts` and `zh-CN/session.ts` — keys under `sessionPanel`.
- Modify `packages/client/src/components/SessionPanel.test.tsx`, `components.test.tsx`, `e2e/scenarios.spec.ts`, `scenarios/registry.tsx` (descriptions only).

## Task 1: i18n keys

**Files:** `packages/client/src/i18n/catalogs/en/session.ts`, `packages/client/src/i18n/catalogs/zh-CN/session.ts`

- [ ] **Step 1: en** — inside `sessionPanel`, replace `occupiedByPidInCwd` and `takeOverStopsProcess` with:

```ts
    /**
     * The one line over the disabled composer. No cwd: it is what made the old sentence wrap, and it
     * moved into the dialog beside the caveat it qualifies. "Click to take over" is the affordance -
     * the whole region is the control and there is no button to carry a verb.
     */
    occupiedLine:
      "Another program outside CADRE is running this conversation (process {{pid}}) — click to take over.",
    occupiedLineUnnamed:
      "Another program outside CADRE appears to be running this conversation — click to take over.",
    /** The composer's own reason while occupied. Never rendered - the overlay is - but true. */
    composerOccupied: "Another program outside CADRE is running this conversation, so it is read-only here.",
    takeOverDialogTitle: "Take over this conversation?",
    takeOverDialogProcess: "Process {{pid}} is running it.",
    takeOverDialogProcessInCwd: "Process {{pid}}, working in {{cwd}}, is running it.",
    /** Names what it ends. The unnamed path uses `takeOverCta`, because that path stops nothing. */
    takeOverConfirmPid: "Take over (stops process {{pid}})",
    takeOverCancel: "Cancel",
```

Keep `occupiedByPid`, `occupiedUnnamed`, `takeOverPidCaveat`, `takeOverUnnamedCaveat`, `takeOverCta`, `stoppingProcess`, `takingOver`, `takeoverUnavailableAria`, `occupiedAria`.

- [ ] **Step 2: zh-CN** — same keys:

```ts
    occupiedLine: "CADRE 之外的另一个程序正在运行这段对话（进程 {{pid}}）——点击接管。",
    occupiedLineUnnamed: "CADRE 之外的另一个程序似乎正在运行这段对话——点击接管。",
    composerOccupied: "CADRE 之外的另一个程序正在运行这段对话，因此这里只能只读查看。",
    takeOverDialogTitle: "要接管这段对话吗？",
    takeOverDialogProcess: "进程 {{pid}} 正在运行它。",
    takeOverDialogProcessInCwd: "进程 {{pid}}（工作目录 {{cwd}}）正在运行它。",
    takeOverConfirmPid: "接管（停止进程 {{pid}}）",
    takeOverCancel: "取消",
```

and delete `occupiedByPidInCwd`, `takeOverStopsProcess`.

- [ ] **Step 3:** `pnpm --filter @cadre/client typecheck` — expected: errors only in `SessionPanel.tsx` for the two removed keys (fixed in Task 3).

## Task 2: TakeoverDialog

**Files:** create `TakeoverDialog.tsx`, `TakeoverDialog.test.tsx`

- [ ] **Step 1: failing test**

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { TakeoverDialog } from "./TakeoverDialog.js";

function show(over: Partial<Parameters<typeof TakeoverDialog>[0]> = {}) {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  render(
    <TakeoverDialog
      open
      process="Process 4821, working in /x, is running it."
      caveat="Taking over asks process 4821 to finish what it is writing and exit."
      confirmLabel="Take over (stops process 4821)"
      onConfirm={onConfirm}
      onClose={onClose}
      {...over}
    />,
  );
  return { onConfirm, onClose };
}

describe("TakeoverDialog", () => {
  it("names the process and the caveat, and confirms with the label it was given", () => {
    const { onConfirm, onClose } = show();
    const dialog = screen.getByRole("dialog", { name: "Take over this conversation?" });
    expect(dialog.textContent).toMatch(/process 4821, working in \/x/i);
    expect(dialog.textContent).toMatch(/finish what it is writing/i);
    fireEvent.click(screen.getByRole("button", { name: "Take over (stops process 4821)" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cancels without confirming, and focus starts on Cancel", () => {
    const { onConfirm, onClose } = show();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("renders nothing while closed", () => {
    show({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
```

- [ ] **Step 2:** run `pnpm --filter @cadre/client exec vitest run src/components/TakeoverDialog.test.tsx` — expected FAIL: cannot resolve `./TakeoverDialog.js`.

- [ ] **Step 3: implement**

```tsx
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";

/**
 * The question asked before `session.takeover` is sent for an occupied conversation.
 *
 * Presentation only: the caller decides what the process is and what the confirm promises, because
 * the two differ by whether the daemon could name the process (see `occupancy` in `SessionPanel`).
 * Cancel is first in the DOM so Radix's open-focus lands on the answer that ends nothing - the same
 * rule `TakeKeyboardConfirm` follows for the other take-over.
 */
export function TakeoverDialog({ open, process, caveat, confirmLabel, onConfirm, onClose }: {
  open: boolean;
  process: string;
  caveat: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle className="text-base">{t("session.sessionPanel.takeOverDialogTitle")}</DialogTitle>
          {/* `asChild`: the description is two sentences and Radix's default is a single `<p>`. */}
          <DialogDescription asChild>
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>{process}</p>
              <p>{caveat}</p>
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("session.sessionPanel.takeOverCancel")}</Button>
          <Button onClick={onConfirm}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 4:** rerun — expected PASS (3 tests).
- [ ] **Step 5:** `git add … && git commit -m "feat(desktop): a confirmation dialog for the process take-over"`.

## Task 3: SessionPanel — overlay and dialog

**Files:** `SessionPanel.tsx`, `SessionPanel.test.tsx`

- [ ] **Step 1: failing tests** — replace the four cases that click `Take over (stops that process)` / find `note "session occupied"` with these (in the top-level `describe("SessionPanel")`, replacing `shows a Take over button…`):

```tsx
  describe("a session another process is running", () => {
    const occupiedSeed = (store: ReturnType<typeof createSessionStore>) =>
      seed(store, "occupied", { occupant: { kind: "process", pid: 4821, cwd: "/x" } });

    it("draws the composer disabled under one line, with no take-over button", () => {
      const store = createSessionStore(); occupiedSeed(store);
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true);
      const region = screen.getByRole("button", { name: /process 4821\) — click to take over/ });
      expect(region.textContent).not.toMatch(/working in/);
      expect(screen.queryByRole("button", { name: /^Take over/ })).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("asks before it stops anything, and Cancel sends nothing", () => {
      const store = createSessionStore(); occupiedSeed(store);
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: /click to take over/ }));
      const dialog = screen.getByRole("dialog", { name: "Take over this conversation?" });
      expect(dialog.textContent).toMatch(/Process 4821, working in \/x, is running it/);
      expect(dialog.textContent).toMatch(/asks process 4821 to finish what it is writing and exit/);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(controller.takeover).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("sends one take-over on confirm and acknowledges it on the overlay", () => {
      const store = createSessionStore(); occupiedSeed(store);
      const controller = noop();
      render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
      fireEvent.click(screen.getByRole("button", { name: /click to take over/ }));
      fireEvent.click(screen.getByRole("button", { name: "Take over (stops process 4821)" }));
      expect(controller.takeover).toHaveBeenCalledTimes(1);
      expect(controller.takeover).toHaveBeenCalledWith("s-1");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /Stopping that process/ }).disabled).toBe(true);
    });

    it("promises nothing for a process it cannot name", () => {
      const store = createSessionStore();
      seed(store, "occupied", { occupant: { kind: "unnamed", detail: "a codex process holds this conversation's writer lock" } });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      const region = screen.getByRole("button", { name: /appears to be running this conversation — click to take over/ });
      expect(region.textContent).not.toMatch(/writer lock/);
      fireEvent.click(region);
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toMatch(/close this conversation in that program first/i);
      expect(dialog.textContent).not.toMatch(/stops process/i);
      expect(within(dialog).getByRole("button", { name: "Take over" })).toBeDefined();
    });
  });
```

Then update the existing cases: `still offers the take-over when … gone quiet` (assert the overlay button by `/click to take over/`, textarea present but disabled); `does not offer it for a session another process is running` (assert one `/click to take over/` button, no `^Take over` button); `names the process holding a session above the composer…` (rewritten to click → dialog → confirm); `says a process was found but unidentifiable…` (assert on the dialog); `names the process above the composer and leaves the gate…` (overlay button by name); `does not answer an occupancy with a machine diagnosis…` (read the overlay region's text); `offers an observer no take-over…` and `still names the process to an observer…` (unchanged — `takeover unavailable` stays); `still offers a collaborator the take-over…` (click → confirm).

- [ ] **Step 2:** run `pnpm --filter @cadre/client exec vitest run src/components/SessionPanel.test.tsx` — expected: the new cases FAIL (no `/click to take over/` button; composer absent).

- [ ] **Step 3: implement** in `SessionPanel.tsx`:

  a. Import `TakeoverDialog`.
  b. `composerReason`: add `if (args.state === "occupied") return translate("session.sessionPanel.composerOccupied");` before the `alive`/`dead` line, and a doc bullet saying it is never rendered because the overlay is.
  c. Replace the `occupancy` object with:

```ts
  const occupancy: { line: string; says: string; process: string; caveat: string; confirm: string; pending: string } =
    occupant?.kind === "process" && occupant.pid !== undefined
      ? {
          line: t("session.sessionPanel.occupiedLine", { pid: occupant.pid }),
          says: t("session.sessionPanel.occupiedByPid", { pid: occupant.pid }),
          process: occupant.cwd === undefined
            ? t("session.sessionPanel.takeOverDialogProcess", { pid: occupant.pid })
            : t("session.sessionPanel.takeOverDialogProcessInCwd", { pid: occupant.pid, cwd: occupant.cwd }),
          caveat: t("session.sessionPanel.takeOverPidCaveat", { pid: occupant.pid }),
          confirm: t("session.sessionPanel.takeOverConfirmPid", { pid: occupant.pid }),
          pending: t("session.sessionPanel.stoppingProcess"),
        }
      : {
          line: t("session.sessionPanel.occupiedLineUnnamed"),
          says: t("session.sessionPanel.occupiedUnnamed"),
          process: t("session.sessionPanel.occupiedUnnamed"),
          caveat: t("session.sessionPanel.takeOverUnnamedCaveat"),
          confirm: t("session.sessionPanel.takeOverCta"),
          pending: t("session.sessionPanel.takingOver"),
        };
```

  d. State: `const [confirmingTakeover, setConfirmingTakeover] = useState(false);` next to `takingLease`.
  e. Replace the `occupied ? (...) : (...)` block's first arm with:

```tsx
          <div className="relative">
            <TranscriptComposer
              footer={<ComposerModelPicker sessionId={sessionId} writable={false} busy={turnRunning} vendorName={vendorName} />}
            />
            {isObserver ? (
              <p role="note" aria-label={t("session.sessionPanel.takeoverUnavailableAria")} className={OCCUPIED_OVERLAY}>
                {occupancy.says} {t(OBSERVER_NO_TAKEOVER)}
              </p>
            ) : (
              <button
                type="button"
                className={cn(OCCUPIED_OVERLAY, "cursor-pointer hover:text-foreground disabled:cursor-wait", FOCUS_RING)}
                disabled={takeoverSent}
                onClick={() => setConfirmingTakeover(true)}
              >
                {takeoverSent ? occupancy.pending : occupancy.line}
              </button>
            )}
            <TakeoverDialog
              open={confirmingTakeover}
              process={occupancy.process}
              caveat={occupancy.caveat}
              confirmLabel={occupancy.confirm}
              onConfirm={() => { setConfirmingTakeover(false); setSentCommand("takeover"); controller.takeover(sessionId); }}
              onClose={() => setConfirmingTakeover(false)}
            />
          </div>
```

  with, at module level:

```ts
/** Covers the composer card exactly (`ComposerPrimitive.Root` is `p-2`, the card `rounded-xl`). */
const OCCUPIED_OVERLAY =
  "absolute inset-2 z-10 flex items-center justify-center rounded-xl bg-background/75 px-4 text-center text-xs text-muted-foreground backdrop-blur-[2px]";
```

  Check `cn` and `FOCUS_RING` are imported (`@/lib/utils`, `./ui/focus.js`); add the imports if not.

- [ ] **Step 4:** rerun `SessionPanel.test.tsx` — expected PASS. Then `pnpm --filter @cadre/client typecheck` — expected clean.
- [ ] **Step 5:** commit `feat(desktop): the take-over is one line over the locked composer`.

## Task 4: components.test.tsx, e2e spec, scenarios

- [ ] **Step 1:** `components.test.tsx` L171-197: rename the describe to `SessionPanel take-over overlay for occupied running sessions`; the case clicks `getByRole("button", { name: /click to take over/i })`, then `getByRole("button", { name: /take over \(stops process 4821\)/i })`, then asserts `takeover` called with `"s-1"`. Add `expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true)` before the click.
- [ ] **Step 2:** `e2e/scenarios.spec.ts` L326-337:

```ts
test("an occupied session locks the composer under one line, and asks before it stops the process", async ({ page }) => {
  await gotoScenario(page, "occupied-session");
  await expect(page.getByLabel("Message")).toBeDisabled();
  const region = page.getByRole("button", { name: /process 4821\) — click to take over/i });
  await expect(region).toBeVisible();
  await expect(page.getByRole("button", { name: /^take over/i })).toHaveCount(0);
  await region.click();
  const dialog = page.getByRole("dialog", { name: "Take over this conversation?" });
  await expect(dialog).toContainText(/process 4821, working in \/home\/dev\/acme/i);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("note", { name: "terminal unavailable" })).toHaveCount(0);
});
```

- [ ] **Step 3:** `registry.tsx` — update the two scenario comments/descriptions to describe the overlay + dialog (no code change).
- [ ] **Step 4:** run `pnpm --filter @cadre/client test` (with `CADRE_TEST_BINARY` pointing at this worktree's fresh `crates/target/debug/cadre.exe`) and `pnpm --filter @cadre/client test:e2e -g "occupied"`.
- [ ] **Step 5:** `pnpm --filter @cadre/client screenshots` filtered to the two occupied scenarios; Read the PNGs; fix layout if the line is not centred or the composer shows through wrongly.
- [ ] **Step 6:** commit `test(desktop): follow the take-over into the overlay and dialog`.

## Task 5: review, PR, merge

- [ ] Claude review of the full diff; Codex pass via the CLI with the diff on stdin; triage; fix.
- [ ] Full local suites: `pnpm test`, `pnpm --filter @cadre/client test:e2e`.
- [ ] `HOME=/c/Users/ADMIN git push -u origin worktree-takeover-overlay`, `gh pr create`, confirm `mergeable`, merge, watch the run.
