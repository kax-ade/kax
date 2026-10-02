/**
 * The `plugin.data.*` seam, installed for a scenario.
 *
 * # Why this file exists, and why it installs the *real* registration
 *
 * `#1103` names this as the last gap between "the tests pass" and "we looked at it": **no scenario
 * could show a plugin section rendering real data**, because nothing in the scenario harness ever
 * installed `PluginHostRuntime.dataRegistration`. `assetStudioFixture.ts` builds its own runtime
 * with `canWrite`, `call`, `upload`, `download` and `sendInput`, and the panel fixture declares no
 * data permission at all — so the only `panelSection` a screenshot could show was drawing the
 * host's *refusal*. The git panel shipped that way, which is how the built-in-vs-plugin duplication
 * went unseen.
 *
 * What this adds is the missing wiring and **nothing else**. It does not reimplement a reader, a
 * projection or a redaction: `pluginDataRegistration` is the same function `installPluginHost` uses
 * in the app (`plugins/hostInstall.ts`), reading the same store through the same `pluginDataSourceOf`
 * seam. The only thing a scenario supplies that the app does not is the store, because a scenario's
 * store *is* its daemon.
 *
 * # What a scenario must do for the data to be there
 *
 * Two things, both already done by `workbenchScenario`'s summary branches:
 *
 * - seed the session's roster row with a `machineId` — {@link installPluginDataFixture} reads the
 *   live store, and a frame's anchors come from its session's own row;
 * - seed the plugin **enabled** on that machine, because `pluginDataRegistration` refuses a plugin
 *   the machine has not enabled (the same gate the app applies).
 *
 * The two surfaces a section reads are then ordinary store state: subagents are child session rows
 * carrying `parentSessionId` joined to the parent's `subagent` events by `parentToolCallId`, and a
 * plan is a `plan` event in the parent's transcript.
 */

import { pluginDataRegistration, type PluginDataDeps } from "../plugins/pluginDataBridge.js";
import { pluginHostRuntime, resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import { pluginAnchorState } from "../plugins/hostInstall.js";
import type { PluginBridgeCallRequest, PluginBridgeMethodRegistration } from "../workbench/pluginBridge.js";
import type { SessionState } from "../store/store.js";

/**
 * The store seam this fixture answers from, exactly as `hostInstall.ts` builds it for the app.
 *
 * The type is the **whole** state, not the data family's slice, because two readers want different
 * halves of it: `pluginDataRegistration` takes `PluginDataDeps["getState"]`'s narrow projection,
 * while `pluginAnchorState` wants the connection and identity rows the write gate reads. Both are
 * satisfied by a real store, and the narrowing happens at each call site. The seam is a *reader*
 * rather than a snapshot either way, so a scenario that seeds after installing still gets the later
 * answer.
 */
export interface PluginDataFixtureStore {
  getState(): SessionState;
}

/**
 * The daemon-sourced readers this fixture can answer, and the ones it cannot.
 *
 * **`vcs.*` refuses, and that is the app's behaviour rather than this fixture's invention.**
 * `EMPTY_DATA_READERS` rejects, because a data method that resolved an empty value would reach a
 * plugin as "there is nothing here" — the one answer a data read must never invent. A scenario
 * wanting git data supplies its own readers (`answerVcs` answers the *daemon* for the built-in
 * sections); `cadre.core` reads none of them.
 *
 * **`session.history` is answered, from the seeded transcript**, and it answers the **whole**
 * conversation in one page. In the app the daemon reads the vendor's transcript *file* and returns a
 * byte-bounded window with an opaque cursor; a scenario has no file, and the transcript seeded into
 * the store is the same conversation by the same normalizer — so the events are the daemon's, and
 * **the paging is not**.
 *
 * `before` and `maxBytes` are therefore ignored, deliberately and visibly: the fixture returns every
 * seeded event and `hasMore: false`, which is the shape a *short* session produces for real. A
 * scenario driving the paging path would be testing this fixture, not the product, so the one
 * consumer this exists for (`cadre.core`) reads a single page and stops.
 */
function historyReader(store: PluginDataFixtureStore, method: string) {
  return async (sessionId: string, before: string | undefined, maxBytes: number): Promise<unknown> => {
    void before;
    void maxBytes;
    const state = store.getState();
    const machineId = state.sessions.get(sessionId)?.machineId;
    if (machineId === undefined) throw new Error(`${method}: no such session in this scenario`);
    // Oldest first, as the file has them, and `hasMore: false` because a seeded transcript is the
    // whole conversation rather than a window onto a longer one. A plugin that pages gets the whole
    // thing on its first call and stops, which is the shape the real reader produces for a short
    // session — the case a scenario is a fixture of.
    return {
      type: "session.history.result",
      requestId: `scenario-${method}`,
      machineId,
      sessionId,
      events: (state.transcripts.get(sessionId) ?? []).map((event) => ({ ts: event.ts, event: { kind: event.event.kind, data: event.event.data } })),
      hasMore: false,
    };
  };
}

/** The readers this fixture serves. `vcs.*` refuses; see {@link historyReader}'s doc. */
function dataReaders(store: PluginDataFixtureStore) {
  const refuse = () => Promise.reject(new Error("no daemon answers vcs reads in this scenario"));
  return {
    readVcsSummary: refuse,
    readVcsDiff: refuse,
    readVcsRemote: refuse,
    readSessionHistory: historyReader(store, "session.history"),
  };
}

/**
 * Install the data family over `store`, layering onto whatever runtime is already there.
 *
 * Layered rather than replacing: the studio fixture installs a runtime for *its* plugin's methods,
 * and a scenario that wanted both would otherwise lose one. Every member this does not answer is
 * left as it was found.
 *
 * **A runtime with nothing installed is the ordinary case here, not an error.** `SessionPanel`
 * scenarios — which is where a Summary-card section lives — never install a seam at all, so
 * `requirePluginHostRuntime` would throw before the page could render. `undefined` is a documented
 * state (`pluginHostRuntime`'s own doc), so this builds the two members a frame needs and leaves
 * the rest of the seam absent, which is exactly what the app's own refusal path expects.
 */
export function installPluginDataFixture(store: PluginDataFixtureStore): () => void {
  const installed = pluginHostRuntime();
  const previous: PluginHostRuntime = installed ?? {
    currentContextId: () => store.getState().active.contextId,
    anchorState: (anchors) => pluginAnchorState(store.getState(), anchors),
    // The five members a frame would reach only for a *different* plugin's method. Absent here
    // rather than invented, and spelled as the refusals `EMPTY_DATA_READERS` spells: a call that
    // resolves without doing anything is indistinguishable, at the frame, from one that worked.
    canWrite: () => false,
    call: () => Promise.reject(new Error("no plugin service is wired in this scenario")),
    upload: () => Promise.reject(new Error("no plugin service is wired in this scenario")),
    download: () => Promise.reject(new Error("no plugin service is wired in this scenario")),
    sendInput: () => false,
  };
  setPluginHostRuntime({
    ...previous,
    dataRegistration: (request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined =>
      pluginDataRegistration(request, {
        getState: () => store.getState() as ReturnType<PluginDataDeps["getState"]>,
        ...dataReaders(store),
        // The same gate the app applies, read the same way: a plugin the machine has not enabled is
        // refused the family. A scenario that enables the plugin gets the answer; one that does not
        // still sees the honest refusal rather than a section that quietly works.
        isPluginInstalled: (pluginId) =>
          (store.getState() as { installedPlugins?: readonly string[] }).installedPlugins?.includes(pluginId) ?? false,
      }),
  });
  return () => {
    // **Absence is restored as absence.** Restoring the *fallback* would leave a runtime behind for a
    // scenario that never had one, and the closures it holds point at that scenario's store — which
    // the next scenario would inherit through `currentContextId` and `anchorState`. The distinction
    // only shows up across two scenarios in one page, which is exactly what a screenshot run does.
    if (installed === undefined) resetPluginHostRuntime();
    else setPluginHostRuntime(installed);
  };
}
