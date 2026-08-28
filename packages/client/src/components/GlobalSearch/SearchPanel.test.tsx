/**
 * The panel's load-bearing behaviours, in jsdom.
 *
 * The grammar, the fan-out and the ordering are unit-tested where they live (`search/query.ts`,
 * `search/searchClient.ts`, `search/results.ts`), so what is left to prove here is only what the
 * component itself decides:
 *
 * 1. The typed sentence really becomes the request - a machine *name* leaves as that machine's id,
 *    and `from:me` leaves as `authors: ["user"]`. This is the seam where a query that reads right
 *    could search for something else entirely.
 * 2. An empty query is refused before a fan-out, rather than asking every machine for everything.
 * 3. A partial answer says so. A machine that failed must reach the banner, because "no results"
 *    from half the fleet is the one answer this feature must never give silently.
 * 4. Opening a hit opens *that* session.
 * 5. It behaves like a page rather than like the sidebar panel it was: the syntax card and the
 *    recent searches are visible without focusing anything, and the results scroll with the page
 *    instead of inside the 42vh box that used to owe the chat list a floor.
 *
 * `SearchPanel` takes its opener as a prop for exactly this reason: the real one imports the
 * workbench, and none of the above needs an editor.
 */

import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MachineInfo, SessionSearchHitMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import type {
  SearchProgress,
  SearchQuery,
  SearchRunOptions,
} from "../../search/searchClient.js";
import { requestSearch, resetSearchIntent } from "../../search/intent.js";
import { createSessionStore } from "../../store/store.js";
import { SearchPanel } from "./SearchPanel.js";

const STUDIO: MachineInfo = {
  machineId: "m-studio",
  name: "Studio",
  online: true,
  capabilities: ["claude"],
  lastSeenAt: "2026-08-20T09:00:00.000Z",
};

/** Asleep, and therefore not a coverage gap: see the `reachable` filter in `SearchPanel`. */
const BUILDBOX: MachineInfo = {
  machineId: "m-build",
  name: "Buildbox",
  online: false,
  capabilities: ["codex"],
  lastSeenAt: "2026-08-19T09:00:00.000Z",
};

function hit(over: Partial<SessionSearchHitMsg> = {}): SessionSearchHitMsg {
  return {
    sessionId: "s-1",
    machineId: "m-studio",
    vendor: "claude",
    ts: "2026-08-20T10:00:00.000Z",
    author: "user",
    kind: "user_message",
    has: [],
    excerpt: "the deploy went out at noon",
    ranges: [{ start: 4, len: 6 }],
    score: 1,
    sessionName: "relay rollout",
    ...over,
  };
}

function progress(over: Partial<SearchProgress> = {}): SearchProgress {
  return { hits: [hit()], coverage: [], done: true, ...over };
}

function setup(answer: SearchProgress = progress()) {
  const store = createSessionStore();
  store.getState().setMachines([STUDIO, BUILDBOX]);
  // Typed against the controller's own signature rather than as `vi.fn(async () => answer)`:
  // a nullary mock gives `mock.calls[0]` the type `[]`, and the assertions below are entirely
  // about the two arguments the panel passes.
  const searchSessions = vi.fn(
    async (_machineIds: readonly string[], _query: SearchQuery, _opts?: SearchRunOptions) => answer,
  );
  const openSession = vi.fn(async () => {});
  render(
    <AppProvider value={{ store, controller: { searchSessions } as unknown as Controller }}>
      <SearchPanel opener={{ openSession }} />
    </AppProvider>,
  );
  return { store, searchSessions, openSession, user: userEvent.setup() };
}

async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
  // By label, not by role: the sort control is a `combobox` too, and "the only combobox" is a
  // claim about the layout rather than about the box the user types in.
  await user.click(screen.getByLabelText("search query"));
  await user.paste(text);
  await user.click(screen.getByRole("button", { name: "Search" }));
}

describe("SearchPanel", () => {
  // Recent searches are persisted, and the intent mailbox is a module global, so without these
  // each case inherits the last one's queries and can be handed the last one's intent on mount.
  beforeEach(() => {
    localStorage.clear();
    resetSearchIntent();
  });
  afterEach(() => {
    localStorage.clear();
    resetSearchIntent();
  });

  it("sends the sentence the user typed as the request it means", async () => {
    const { searchSessions, user } = setup();

    await ask(user, "machine:Studio from:me deploy");

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
    const [machineIds, query] = searchSessions.mock.calls[0]!;
    // The *name* was typed; the id is what leaves. A name passed through as an id would search a
    // machine nobody has and come back empty, which reads as "there is nothing there".
    expect(machineIds).toEqual(["m-studio"]);
    expect(query.terms).toEqual(["deploy"]);
    expect(query.authors).toEqual(["user"]);
  });

  it("searches every machine that is awake when none is named", async () => {
    const { searchSessions, user } = setup();

    await ask(user, "deploy");

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
    // Buildbox is offline, so it is not asked and does not become a gap in the banner.
    expect(searchSessions.mock.calls[0]![0]).toEqual(["m-studio"]);
  });

  it("refuses a query with nothing in it rather than asking for everything", async () => {
    const { searchSessions, user } = setup();

    await user.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByRole("alert")).toBeDefined();
    expect(searchSessions).not.toHaveBeenCalled();
  });

  it("renders hits grouped by session, with the match marked", async () => {
    const { user } = setup();

    await ask(user, "deploy");

    const row = await screen.findByRole("button", { name: "open relay rollout" });
    expect(row.querySelector("mark")?.textContent).toBe("deploy");
    // The machine is named on the card, so a hit from the wrong host is visible as one.
    expect(row.closest("[data-cadre-search-group]")?.textContent).toContain("Studio");
  });

  it("says the answer is partial when a machine failed", async () => {
    const { user } = setup(
      progress({
        coverage: [
          {
            machineId: "m-studio",
            state: "failed",
            hits: 0,
            scannedSessions: 0,
            scannedBytes: 0,
            truncated: false,
            error: "timed out",
          },
        ],
      }),
    );

    await ask(user, "deploy");

    const banner = await screen.findByLabelText("search coverage");
    // Named, not counted: "0 of 1 answered" alone leaves the user guessing which machine went dark.
    expect(banner.textContent).toContain("No answer from Studio.");
  });

  it("opens the session a hit came from", async () => {
    const { openSession, user } = setup();

    await ask(user, "deploy");
    await user.click(await screen.findByRole("button", { name: "open relay rollout" }));

    expect(openSession).toHaveBeenCalledWith("s-1");
  });

  it("says when a hit happened, in the format the rest of the app uses", async () => {
    const { user } = setup();

    await ask(user, "deploy");

    const row = await screen.findByRole("button", { name: "open relay rollout" });
    const when = row.querySelector("time");
    // The instant survives in the attribute; only the *label* is relative. Asserted as "carries no
    // T" rather than against a fixed string because the label past a week is the platform's own
    // date formatting, which is the runner's locale's business and not this test's.
    expect(when?.getAttribute("dateTime")).toBe("2026-08-20T10:00:00.000Z");
    expect(when?.textContent).toBeTruthy();
    expect(when?.textContent).not.toContain("T");
  });

  it("offers completions for the token the caret is in", async () => {
    const { user } = setup();

    await user.click(screen.getByLabelText("search query"));
    await user.paste("machine:");

    // Including with an empty value: `machine:|` is the moment a list of machines is useful.
    expect(await screen.findByRole("option", { name: /Studio/ })).toBeDefined();
  });

  it("does not open that list for a query it was handed rather than typed", async () => {
    setup();

    // The mailbox `Ctrl+Shift+F` and the scoped `in:<session>` action both publish through. The
    // caret is nowhere, so the leading `from:me` is a token nobody is editing - and a panel that
    // opens with a suggestion list already hanging under an untouched box is asking a question the
    // user did not ask.
    await act(async () => requestSearch({ query: "from:me deploy", run: false }));

    const box = screen.getByLabelText("search query") as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe("from:me deploy"));
    expect(screen.queryByRole("listbox")).toBeNull();
    // Focused on mount, so the chord lands the user somewhere they can type.
    expect(document.activeElement).toBe(box);
  });

  it("puts the caret straight after the token it just completed", async () => {
    const { user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("machine:Stu deploy");
    // Back inside the machine token: `deploy` is free text and offers nothing, so the list only
    // opens once the caret is in a filter.
    await user.keyboard("{ArrowLeft}".repeat(7));
    await screen.findByRole("option", { name: /Studio/ });
    await user.keyboard("{Enter}");

    await waitFor(() => expect(box.value).toBe("machine:Studio deploy"));
    // 14 and not 15. One past the token is the space before `deploy`, and stepping over it would
    // drop the next keystroke inside that word: `machine:Studio xdeploy`.
    await waitFor(() => expect(box.selectionStart).toBe(14));
  });

  it("refuses a filter that names nothing rather than searching everywhere", async () => {
    const { searchSessions, user } = setup();

    await ask(user, "machine:nowhere deploy");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("nowhere");
    // An unresolved token is dropped from the request, so running this would have gone to every
    // machine - the opposite of the sentence on screen, and the results would look like its answer.
    expect(searchSessions).not.toHaveBeenCalled();
  });

  it("takes the previous answer down when it refuses the next query", async () => {
    const { user } = setup();

    await ask(user, "deploy");
    await screen.findByRole("button", { name: "open relay rollout" });
    await user.click(screen.getByLabelText("clear search query"));
    await user.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByRole("alert")).toBeDefined();
    // Otherwise the complaint about the empty box sits above hits, a count and a coverage banner
    // that all belong to a query the user has since deleted.
    expect(screen.queryByRole("button", { name: "open relay rollout" })).toBeNull();
  });

  it("remembers the query, so the empty state can offer it back", async () => {
    const { store, user } = setup(progress({ hits: [] }));

    await ask(user, "deploy");

    await waitFor(() => expect(store.getState().recentSearches).toEqual(["deploy"]));
    expect(await screen.findByRole("button", { name: /deploy/ })).toBeDefined();
  });

  /*
   * There is no fold any more, and these two cases are what pin its absence.
   *
   * In the 288px sidebar everything under the box - the syntax card, the recent searches, the
   * results - was hidden until the box was focused, unfolded on focus, and folded again on a
   * completed click read from the capture phase. All of it was rent paid to the chat list beside
   * it. On a page there is room, so the grammar is readable by somebody who has touched nothing,
   * which is exactly the first-time user who needs it and the state that was hardest to reach.
   */
  it("shows the syntax card and its history without anybody focusing the box", async () => {
    const { store } = setup();
    act(() => store.getState().rememberSearch("deploy"));

    // Nothing was focused: the box takes the caret when an intent asks for it, and this is the
    // panel a user has merely opened the page onto.
    expect(document.activeElement).not.toBe(screen.getByLabelText("search query"));
    await waitFor(() => expect(document.querySelector("[data-cadre-search-empty]")).not.toBeNull());
    expect(await screen.findByRole("button", { name: /deploy/ })).toBeDefined();
  });

  /**
   * The results scroll with the page, not inside a capped box.
   *
   * The 42vh cap was the promise the panel made the chat list: without it fifty hits ran the
   * workspace title and every conversation off the bottom of the column. The page owes nobody that
   * floor - it is the whole editor area - and a cap there would strand results in a short box with
   * empty page under it.
   */
  it("lets the results scroll with the page rather than inside a capped box", async () => {
    const { user } = setup();

    await ask(user, "deploy");
    const row = await screen.findByRole("button", { name: "open relay rollout" });

    expect(row.closest('[style*="max-height"]')).toBeNull();
    expect(document.querySelector('[style*="max-height"]')).toBeNull();
  });

  /**
   * The box must not take the caret at boot, *including under StrictMode's rehearsal*.
   *
   * `main.tsx` renders the app inside `React.StrictMode`, which sets an effect up, tears it down
   * and sets it up again while refs survive in between - so a "have I run before" boolean is
   * already spent by the second setup and the focus effect honours a signal nobody sent. A panel
   * that grabs the keyboard at boot swallows the first thing typed anywhere else in the app - and
   * the page can be opened alongside a conversation somebody is mid-sentence in.
   */
  it("does not take the caret at boot, even when StrictMode rehearses the mount", async () => {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    render(
      <StrictMode>
        <AppProvider
          value={{ store, controller: { searchSessions: vi.fn() } as unknown as Controller }}
        >
          <SearchPanel opener={{ openSession: vi.fn(async () => {}) }} />
        </AppProvider>
      </StrictMode>,
    );

    const box = screen.getByLabelText("search query");
    expect(document.activeElement).not.toBe(box);
    // Nowhere, rather than merely not-the-box: the panel took the caret off whatever had it only if
    // something in here asked for focus at all.
    expect(document.activeElement).toBe(document.body);
  });

  it("puts the caret back in the box when it is asked for again", async () => {
    setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await act(async () => requestSearch({ query: "deploy", run: false }));
    await waitFor(() => expect(box.value).toBe("deploy"));
    await act(async () => box.blur());

    // `Ctrl+Shift+F` against an already-mounted panel. Nothing opens, so focus is the whole of
    // what the chord does - and the text is selected, so a second press retypes rather than
    // appending to yesterday's query.
    await act(async () => requestSearch({ query: "", run: false }));
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe("deploy".length);
  });
});
