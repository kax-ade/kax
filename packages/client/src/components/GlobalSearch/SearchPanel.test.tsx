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

/** What one `searchSessions` call does. Overridable so a case can hold the fan-out open. */
type Answering = (
  machineIds: readonly string[],
  query: SearchQuery,
  opts?: SearchRunOptions,
) => Promise<SearchProgress>;

function setup(answer: SearchProgress = progress(), answering?: Answering) {
  const store = createSessionStore();
  store.getState().setMachines([STUDIO, BUILDBOX]);
  // Typed against the controller's own signature rather than as `vi.fn(async () => answer)`:
  // a nullary mock gives `mock.calls[0]` the type `[]`, and the assertions below are entirely
  // about the two arguments the panel passes.
  const searchSessions = vi.fn(
    async (machineIds: readonly string[], query: SearchQuery, opts?: SearchRunOptions) =>
      answering ? await answering(machineIds, query, opts) : answer,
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

  /**
   * #977: the list hides agents' runs, so search asks the daemon to leave them out *before* its
   * limit, and drops any hit in a session the list is hiding (for a daemon older than the field).
   */
  it("leaves out sessions scripts and agents started, unless the setting shows them", async () => {
    const answer = progress({
      hits: [
        hit({ sessionId: "s-person", excerpt: "the deploy went out", sessionName: "Rollout by hand" }),
        hit({ sessionId: "s-agent", excerpt: "the deploy review", sessionName: "Agent review run" }),
      ],
    });
    const { store, searchSessions, user } = setup(answer);
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        { sessionId: "s-person", machineId: "m-studio", vendor: "claude", cwd: "/w", name: "Rollout by hand", status: "ended", startedAt: "2026-08-20T09:00:00.000Z", lastSeq: -1, state: "dead" },
        { sessionId: "s-agent", machineId: "m-studio", vendor: "claude", cwd: "/w", name: "Agent review run", status: "ended", startedAt: "2026-08-20T09:00:00.000Z", lastSeq: -1, state: "dead", automated: true },
      ],
    });

    await ask(user, "deploy");
    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
    expect(searchSessions.mock.calls[0]![1].excludeAutomated).toBe(true);
    await waitFor(() => expect(screen.getAllByText("Rollout by hand").length).toBeGreaterThan(0));
    expect(screen.queryAllByText("Agent review run")).toHaveLength(0);

    act(() => store.getState().setShowAutomatedSessions(true));
    await ask(user, " ");
    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(2));
    expect(searchSessions.mock.calls[1]![1].excludeAutomated).toBeUndefined();
    await waitFor(() => expect(screen.getAllByText("Agent review run").length).toBeGreaterThan(0));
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

    const row = await screen.findByRole("button", { name: /^open relay rollout/ });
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
    await user.click(await screen.findByRole("button", { name: /^open relay rollout/ }));

    expect(openSession).toHaveBeenCalledWith("s-1");
  });

  it("says when a hit happened, in the format the rest of the app uses", async () => {
    const { user } = setup();

    await ask(user, "deploy");

    const row = await screen.findByRole("button", { name: /^open relay rollout/ });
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

  it("does not offer a token's values for a query it was handed rather than typed", async () => {
    setup();

    // The mailbox `Ctrl+Shift+F` and the scoped `in:<session>` action both publish through. The
    // caret is nowhere, so the leading `from:me` is a token nobody is editing - and a box that came
    // up offering senders for it would be answering a question the user did not ask.
    await act(async () => requestSearch({ query: "from:me deploy", run: false }));

    const box = screen.getByLabelText("search query") as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe("from:me deploy"));
    expect(screen.queryByRole("listbox", { name: "filter suggestions" })).toBeNull();
    // What *is* open is the filter list, which is the honest answer to "I have just arrived here":
    // the chord focused the box, and focus is what Discord's flow opens the options on.
    expect(screen.getByRole("listbox", { name: "search options" })).toBeDefined();
    // Focused on mount, so the chord lands the user somewhere they can type.
    expect(document.activeElement).toBe(box);
  });

  /**
   * The scoped action runs a search *and* takes the keyboard, and focus is what opens the popup.
   *
   * So the one gesture that fetches an answer would have covered it with a list of filters. This is
   * why the dismissal is the panel's rather than the bar's Enter handler's: three of the four ways
   * a search starts never touch that handler, and this is the one where it shows.
   */
  it("does not leave the popup over the results of a search it was asked to run", async () => {
    const { searchSessions } = setup();

    await act(async () => requestSearch({ query: "deploy", run: true }));

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: /^open relay rollout/ })).toBeDefined();
    // Focused, so the user can retype - and *not* wearing a filter list over the answer.
    expect(document.activeElement).toBe(screen.getByLabelText("search query"));
    expect(screen.queryByRole("listbox", { name: "search options" })).toBeNull();
  });

  /**
   * Discord's opening move: the caret arrives and the vocabulary is already on screen.
   *
   * The whole point of the popup is that the grammar is *discovered*, not known. An empty box with
   * nothing under it teaches nobody that `from:` exists, and the syntax card further down the page
   * is not where a person who has just clicked into a search box is looking.
   */
  it("opens the search options the moment the box is focused, before anything is typed", async () => {
    const { user } = setup();

    await user.click(screen.getByLabelText("search query"));

    const list = await screen.findByRole("listbox", { name: "search options" });
    const rows = [...list.querySelectorAll('[role="option"]')].map((row) => row.textContent);
    expect(rows.join(" ")).toContain("from:");
    expect(rows.join(" ")).toContain("machine:");
    // `session:` is a synonym of `in:` in the grammar and deliberately not a second row here: two
    // rows doing one thing asks the reader to choose between them.
    expect(rows.filter((row) => row?.startsWith("session:"))).toEqual([]);
  });

  /**
   * A word that names no filter must not empty the list.
   *
   * Somebody typing `deploy` is searching, not failing to complete, and a popup that vanished on
   * the first real search term would take the grammar off screen exactly when a user is still
   * deciding how to narrow. A word that *is* a filter's prefix does narrow it - that is completion.
   */
  it("keeps the options list under a search term and narrows it under a filter's prefix", async () => {
    const { user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("deploy");
    const whole = await screen.findByRole("listbox", { name: "search options" });
    expect(whole.querySelectorAll('[role="option"]').length).toBeGreaterThan(1);

    await user.clear(box);
    await user.paste("fr");
    await waitFor(() => {
      const narrowed = screen.getByRole("listbox", { name: "search options" });
      const rows = [...narrowed.querySelectorAll('[role="option"]')].map((row) => row.textContent);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain("from:");
    });
  });

  /**
   * Picking a filter writes it and then offers what it can take, in one gesture.
   *
   * The caret has to land *inside* the token it just wrote, which is what flips the popup from the
   * filter list to that filter's values. A caret one character further on is in the space after the
   * token, the popup would fall back to the options list, and the user would be offered `machine:`
   * again having just chosen it.
   */
  it("writes the filter and offers its values when an option is taken", async () => {
    const { user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("mach");
    const option = await screen.findByRole("option", { name: /machine:/ });
    await user.click(option);

    // The half-typed name is replaced rather than glued to: `mach` was a prefix of this filter.
    await waitFor(() => expect(box.value).toBe("machine: "));
    expect(await screen.findByRole("option", { name: /Studio/ })).toBeDefined();
  });

  /**
   * A filter taken while a real term is typed must not eat the term.
   *
   * `deploy` is not a half-typed `from`, it is the thing the user came here to look for, and an
   * option that replaced the word under the caret would delete it. So the filter is appended and
   * the term survives - which is also the only order that leaves a searchable sentence behind.
   */
  it("appends the filter instead of swallowing a search term it does not complete", async () => {
    const { user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("deploy");
    await user.click(await screen.findByRole("option", { name: /from:/ }));

    await waitFor(() => expect(box.value).toBe("deploy from: "));
  });

  /**
   * Enter is what leaves the popup: it runs the search and puts the list away.
   *
   * Half of what Enter is for is seeing the answer, and a filter list hanging over the results
   * would cover the very thing it helped find. Typing asks for it back, so the dismissal is a pause
   * rather than a door shut for the session.
   */
  it("closes the popup when the search runs, and reopens it when typing resumes", async () => {
    const { searchSessions, user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("deploy");
    await screen.findByRole("listbox", { name: "search options" });

    await user.keyboard("{Enter}");

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "search options" })).toBeNull());
    // And the results the Enter was pressed for are underneath it.
    expect(await screen.findByRole("button", { name: /^open relay rollout/ })).toBeDefined();

    await user.paste(" more");
    expect(await screen.findByRole("listbox", { name: "search options" })).toBeDefined();
  });

  /**
   * Leaving the box and coming back must not leave a highlight behind.
   *
   * `navigated` is what makes Enter defer to the highlighted row instead of searching, and blur
   * did not clear it: arrow onto `from:`, click away, click back, and the box would look untouched
   * while an Enter meant for "search what I typed" typed a filter at somebody instead. Focus is a
   * fresh arrival at the list, so the highlight goes back to being a default.
   */
  it("forgets a highlight the user arrowed to before leaving the box", async () => {
    const { searchSessions, user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("deploy");
    await screen.findByRole("listbox", { name: "search options" });
    await user.keyboard("{ArrowDown}");

    box.blur();
    await user.click(box);
    await user.keyboard("{Enter}");

    expect(box.value).toBe("deploy");
    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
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
    // Walked onto, then taken. A bare Enter submits the sentence instead - see the case below,
    // which is the whole reason the highlight is not an instruction until somebody moves it.
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");

    await waitFor(() => expect(box.value).toBe("machine:Studio deploy"));
    // 14 and not 15. One past the token is the space before `deploy`, and stepping over it would
    // drop the next keystroke inside that word: `machine:Studio xdeploy`.
    await waitFor(() => expect(box.selectionStart).toBe(14));
  });

  /**
   * Enter submits what is typed, unless the user walked the list to something else.
   *
   * `active` resets to 0 on every keystroke and `suggestionsFor` drops the *exact* match, so a
   * finished `machine:Studio` leaves `Studio Two` sitting at row 0 with nobody having chosen it. An
   * Enter that always deferred to the highlighted row would search a machine that was never named,
   * and the box would rewrite itself under the reader's hands to say so.
   */
  it("submits the typed query on Enter when nothing in the list was walked to", async () => {
    const { store, searchSessions, user } = setup();
    act(() =>
      store
        .getState()
        .setMachines([STUDIO, { ...STUDIO, machineId: "m-studio-two", name: "Studio Two" }]),
    );
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("machine:Studio");
    // The list is open and non-empty: `Studio` itself is filtered out as already typed, so the only
    // offer is the neighbour nobody asked for.
    await screen.findByRole("option", { name: /Studio Two/ });
    await user.keyboard("{Enter}");

    expect(box.value).toBe("machine:Studio");
    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(1));
    expect(searchSessions.mock.calls[0]![0]).toEqual(["m-studio"]);
  });

  /**
   * One Escape closes the list; the next clears the query.
   *
   * The keydown handler took the caret away and the keyup of the *same press* put it straight back,
   * which reopened the list over its own dismissal - so Escape could never reach the branch that
   * clears the box, and the first press looked like the key had been ignored.
   */
  it("closes the completion list on one Escape and clears the query on the next", async () => {
    const { user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await user.click(box);
    await user.paste("machine:Stu");
    await screen.findByRole("option", { name: /Studio/ });

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    // Closed and *staying* closed: the keyup of this very press reads the caret back, and a popup
    // gated on the caret alone reopened over its own dismissal - so Escape could never reach the
    // branch below and the first press looked like the key had been ignored.
    // The query survives the press that only closed a dropdown; losing it would be the worse
    // surprise, and it is the whole reason these are two presses.
    expect(box.value).toBe("machine:Stu");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(box.value).toBe(""));
  });

  /**
   * An Escape this box does nothing with must reach the page that closes on it.
   *
   * `WorkspacePageHost` listens on the window and bails on `defaultPrevented` - that is how a
   * dropdown closes without the page closing behind it. An unconditional `preventDefault` here
   * therefore claimed *every* Escape and left the search page with no keyboard way out.
   */
  it("lets an Escape it does nothing with bubble out of the panel", async () => {
    const { user } = setup();
    const claimed: boolean[] = [];
    const listen = (event: KeyboardEvent) => {
      if (event.key === "Escape") claimed.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", listen);
    try {
      await user.click(screen.getByLabelText("search query"));
      // The first press has something to do: focus opened the options popup, so Escape closes it
      // and claims the key - that is how a dropdown gets to close without the page going with it.
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

      // The second has nothing. An empty box, no popup, and the page must get its key.
      await user.keyboard("{Escape}");

      expect(claimed).toEqual([true, false]);
    } finally {
      window.removeEventListener("keydown", listen);
    }
  });

  /**
   * A facet narrows to the thing that was clicked, which its *label* cannot say.
   *
   * `computeFacets` carries an id in `value` and a display name in `label`, and a name is not an
   * identity: two conversations can be called the same thing, and `matchSessions` resolves a name
   * to *every* session it matches. Appending the label therefore turns "show me only this one" into
   * "show me both", and the reader has no way to tell, because the sentence in the box reads
   * exactly like what they asked for.
   */
  it("narrows to the conversation that was clicked, not to its namesake", async () => {
    // Same name, different conversations - a fork and its parent, or two runs of one task. `s-1`
    // has the extra hit so it sorts first in the rail and the click below is unambiguous.
    const { searchSessions, user } = setup(
      progress({
        hits: [
          hit(),
          hit({ excerpt: "deploy again", ranges: [{ start: 0, len: 6 }] }),
          hit({ sessionId: "s-2", excerpt: "deploy elsewhere", ranges: [{ start: 0, len: 6 }] }),
        ],
      }),
    );

    await ask(user, "deploy");
    const facets = await screen.findAllByRole("button", { name: "narrow to relay rollout" });
    await user.click(facets[0]!);

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(2));
    expect(searchSessions.mock.calls[1]![1].sessionIds).toEqual(["s-1"]);
    // The token carries the id; the chip reads the name. The string is the truth and the chip is a
    // rendering of it, so narrowing by id does not turn the query into a row of hex.
    const chips = [...document.querySelectorAll("[data-cadre-search-chip]")].map((n) => n.textContent);
    expect(chips.join(" ")).toContain("relay rollout");
  });

  /** The same, for machines: two hosts can share a name and only one of them was clicked. */
  it("narrows to the machine that was clicked, not to its namesake", async () => {
    const { store, searchSessions, user } = setup(
      progress({
        hits: [hit(), hit({ machineId: "m-other", sessionId: "s-2", excerpt: "deploy elsewhere" })],
      }),
    );
    act(() =>
      store.getState().setMachines([STUDIO, { ...STUDIO, machineId: "m-other", name: "Studio" }]),
    );

    await ask(user, "deploy");
    const facets = await screen.findAllByRole("button", { name: "narrow to Studio" });
    await user.click(facets[0]!);

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(2));
    expect(searchSessions.mock.calls[1]![0]).toEqual(["m-studio"]);
  });

  /**
   * And a facet click must never *wipe* the results it was counted from.
   *
   * Hits are read off each machine's disk while the roster is what is running, so a conversation
   * that has since ended has a facet here and no roster entry. `refuse` takes the whole answer down
   * for an unresolved token, so without the results' own conversations in the roster the one
   * gesture the rail exists for would clear the screen.
   */
  it("narrows to a conversation the live roster has never heard of", async () => {
    const { searchSessions, user } = setup();

    await ask(user, "deploy");
    await screen.findByRole("button", { name: /^open relay rollout/ });
    // No session was ever put in the store, so `relay rollout` exists only in the hit.
    await user.click(screen.getByRole("button", { name: "narrow to relay rollout" }));

    await waitFor(() => expect(searchSessions).toHaveBeenCalledTimes(2));
    expect(searchSessions.mock.calls[1]![1].sessionIds).toEqual(["s-1"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await screen.findByRole("button", { name: /^open relay rollout/ })).toBeDefined();
  });

  it("names the unknown machine even when the filter is the whole query", async () => {
    const { searchSessions, user } = setup();

    await ask(user, "machine:typo");

    // `planSearch` marks this `empty` as well as `unresolved` - the filter contributed nothing
    // *because* it resolved to nothing - and answering with "type a word to look for" is advice
    // about a box the user has already typed in, which never mentions the one fact that matters.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("typo");
    expect(searchSessions).not.toHaveBeenCalled();
  });

  /**
   * A stopped search says it was stopped.
   *
   * `searchAll` never rejects for a machine's sake, so an abort resolves with no hits: byte for
   * byte what "there is nothing there" looks like. Rendering that as "Nothing matched deploy" is a
   * claim about the reader's history that nothing ever checked, and they would believe it.
   */
  it("says a search was stopped rather than that nothing matched", async () => {
    let release: (() => void) | undefined;
    const { user } = setup(progress(), async (_machineIds, _query, opts) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { hits: [], coverage: [], done: false };
    });

    await ask(user, "deploy");
    await user.click(await screen.findByRole("button", { name: "Stop" }));

    const empty = await screen.findByText("Search stopped.");
    expect(empty).toBeDefined();
    expect(document.body.textContent).not.toContain("Nothing matched");
    release?.();
  });

  it("takes the answer down with the text when the box is cleared", async () => {
    const { user } = setup();

    await ask(user, "deploy");
    await screen.findByRole("button", { name: /^open relay rollout/ });
    await user.click(screen.getByLabelText("clear search query"));

    // An empty box over a result count, a facet rail and a coverage banner reads as one screen, so
    // those numbers would look like the answer to a question that is no longer being asked.
    expect(screen.queryByRole("button", { name: /^open relay rollout/ })).toBeNull();
    expect(document.querySelector("[data-cadre-search-facets]")).toBeNull();
    expect(document.body.textContent).not.toContain("1 result");
  });

  /**
   * A roster change must not re-deliver an intent the panel has already applied.
   *
   * `run` closes over the roster, the effect that collects the intent is keyed on `run`, and the
   * roster is rebuilt every time a machine or a session is republished - a title landing, a daemon
   * reconnecting. An intent left in the slot after delivery is therefore collected again, seconds
   * later, and re-applies its query *and* bumps the focus signal that selects the whole box: what
   * the reader was typing disappears, with nothing on screen to say why.
   */
  it("does not re-apply a delivered intent when the roster is republished", async () => {
    const { store, user } = setup();
    const box = screen.getByLabelText("search query") as HTMLInputElement;

    await act(async () => requestSearch({ query: "deploy", run: false }));
    await waitFor(() => expect(box.value).toBe("deploy"));

    await user.click(box);
    await user.keyboard("{End} relay");
    expect(box.value).toBe("deploy relay");

    await act(async () => store.getState().setMachines([STUDIO, BUILDBOX]));

    expect(box.value).toBe("deploy relay");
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
    await screen.findByRole("button", { name: /^open relay rollout/ });
    await user.click(screen.getByLabelText("clear search query"));
    await user.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByRole("alert")).toBeDefined();
    // Otherwise the complaint about the empty box sits above hits, a count and a coverage banner
    // that all belong to a query the user has since deleted.
    expect(screen.queryByRole("button", { name: /^open relay rollout/ })).toBeNull();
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
    const row = await screen.findByRole("button", { name: /^open relay rollout/ });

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
