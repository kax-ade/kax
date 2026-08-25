import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MachineModel, Vendor } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { useMachineReadOnlyReason, useMachineWritable } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";

/**
 * Every vendor CADRE supports, in the order the composer offers them, and *all three* even where a
 * machine cannot run one.
 *
 * The section is not filtered by `capabilities`, deliberately. A custom id is exactly what someone
 * configures **before** the vendor has ever run here -- that is the whole reason the config file
 * exists -- so hiding gemini on a machine that has not launched it would hide the only surface that
 * could make it launchable with the model the user wants.
 */
const VENDORS: readonly Vendor[] = ["claude", "codex", "gemini"];

/**
 * Untranslated, for the reason `SessionPanel` gives about the same map: these are product names, and
 * they are spelled the same in every language.
 */
const VENDOR_LABELS: Record<Vendor, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * Vendors whose model list CADRE can **never** harvest, as opposed to has not harvested yet.
 *
 * Gemini's `gemini --acp` really does answer `session/new` with `availableModels`, and
 * `agent-client-protocol` 2.0.0's `NewSessionResponse` has no field for it -- so serde discards it
 * before CADRE can read a single entry (design 2026-08-21 §5.2). That is a property of the library,
 * not of the machine, so its section must not say "nothing harvested yet": that sentence promises a
 * list that will never arrive, and sends the user off to start a session instead of adding an id.
 */
const NEVER_HARVESTED: ReadonlySet<Vendor> = new Set<Vendor>(["gemini"]);

/** What the read is currently telling us. `undefined` models means "not answered yet". */
interface Loaded {
  models: readonly MachineModel[] | undefined;
  error?: string;
}

/**
 * "Which models can this machine start each agent with" -- the read/write surface design 2026-08-21
 * §3.4 asks for over the commands §5.3 defines.
 *
 * Two kinds of row per vendor, and the difference between them is the point of the section:
 *
 * - **What the vendor said**, read-only and labelled with its source. CADRE harvests it from the
 *   `initialize` reply of a real session, so there is nothing here to edit -- and an *absent* list
 *   means the machine has not started that vendor yet, never that it runs no models. The two are said
 *   with different sentences because reading one as the other would be a claim the machine never made.
 * - **What the user added**, with an add field and a Remove on each row. These live in the machine's
 *   `~/.cadre/config.json`, and they are the only route to a model on a vendor whose list cannot be
 *   read at all.
 *
 * Every write is a **whole-list replace** of one vendor's custom ids, because that is the command's
 * contract (`MachineModelsWriteCmd`) rather than a simplification here: the file is hand-editable and
 * a relay may retry, so an incremental add could double an id and a replace cannot.
 *
 * That contract has a cost, stated here rather than discovered: a replace built from the list this
 * page last read **drops an id a second editor added in between** -- another client's write, or a hand
 * edit of `config.json`. It is inherent to a replace with no version token, so closing it would be a
 * protocol change (compare-and-set, or a server-side add/remove) rather than anything this component
 * can do; re-reading immediately before each write would only narrow the window. What is done instead
 * is convergence: the daemon answers a write with the state *after* it, and that answer replaces the
 * whole list here, so the page is never left disagreeing with the machine for longer than one round
 * trip. (Raised by an independent review, which called the same thing a defect; it is the documented
 * trade, and #5.3 of the design is where it was made.)
 *
 * The list is read through the controller rather than off the machine roster, even though the roster
 * carries one. The roster's copy arrives once per connection and would not move after a write, so an
 * added id would appear only after a reconnect; `useAvailableModels` keeps reading the roster, which
 * is right for the composer and wrong for the surface doing the editing.
 */
export function ModelsSection({ machineId, machineName }: { machineId: string; machineName: string }) {
  const t = useT();
  const controller = useController();
  /**
   * Whether the *editing* half of this page is offered. The reading half always is: `read` access is
   * read access, and hiding the list would be a larger refusal than the one the relay made.
   *
   * The relay's own `write`, never a rule this component derives -- see {@link useMachineWritable}.
   */
  const writable = useMachineWritable(machineId);
  /** Which refusal it is, for the one sentence this page shows above its disabled controls. */
  const readOnlyReason = useMachineReadOnlyReason(machineId);
  const online = useSessionState((s) => s.machines.get(machineId)?.online);
  /**
   * Offline only when the roster **says** offline.
   *
   * A machine the roster does not name at all is not evidence of anything -- the local context seeds
   * one row from a client-side literal, and a scenario or a test may hold none -- so `undefined` is
   * read as "ask and find out". The read has its own timeout, which is a far better answer than a
   * refusal based on a row that may simply not have arrived.
   */
  const offline = online === false;

  const [loaded, setLoaded] = useState<Loaded>({ models: undefined });
  /**
   * One flag for the whole section rather than one per vendor, and that is the conservative reading
   * of a whole-list replace: each write is computed from the list currently on screen, so two in
   * flight at once would both be built from the pre-write list and the second would undo the first.
   * A per-vendor flag would only make that collision harder to notice, since the lists are disjoint
   * per vendor but the *answer* replaces all of them.
   */
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  /**
   * Guards a `setState` after unmount, and -- more importantly -- a *stale* one.
   *
   * The modal stays mounted across machines in one sense and is torn down in another, so a read still
   * in flight when the pane closes would otherwise resolve into a component nobody is looking at. The
   * generation counter is what makes a re-read after a failed one safe: two reads in flight settle in
   * whatever order the daemon answers, and only the newest may write.
   */
  const generation = useRef(0);

  const read = useCallback(() => {
    if (offline) return;
    const mine = ++generation.current;
    setLoaded({ models: undefined });
    void controller
      .readMachineModels(machineId)
      .then((models) => {
        if (generation.current === mine) setLoaded({ models });
      })
      .catch((err: unknown) => {
        if (generation.current !== mine) return;
        setLoaded({ models: undefined, error: err instanceof Error ? err.message : String(err) });
      });
  }, [controller, machineId, offline]);

  useEffect(() => {
    read();
    // Invalidate whatever is in flight on the way out, so a late answer cannot write into an unmounted
    // component.
    return () => {
      generation.current += 1;
    };
  }, [read]);

  const models = loaded.models;

  /** One pass, so the per-vendor render below is a lookup rather than a filter per vendor per row. */
  const byVendor = useMemo(() => {
    const groups = new Map<Vendor, { vendor: MachineModel[]; custom: MachineModel[] }>();
    for (const v of VENDORS) groups.set(v, { vendor: [], custom: [] });
    for (const model of models ?? []) {
      const group = groups.get(model.vendor);
      // A vendor this build does not know about is dropped rather than rendered under a heading it
      // has no label for: the enum is generated from the schema, so a newer daemon can name one.
      if (!group) continue;
      (model.source === "custom" ? group.custom : group.vendor).push(model);
    }
    return groups;
  }, [models]);

  const write = useCallback(
    async (vendor: Vendor, ids: readonly string[]) => {
      // Belt as well as braces, the same guard `LocalFoldersSection.add` carries: every control that
      // reaches this is disabled, so arriving here means an access answer changed under a form that
      // was already open.
      if (!writable) return;
      setNotice(undefined);
      setBusy(true);
      const mine = ++generation.current;
      try {
        const next = await controller.writeMachineModels(machineId, vendor, ids);
        // The daemon's answer, not the `ids` that were sent: it drops a custom id the vendor already
        // reported, so echoing the request would show a row the machine does not hold.
        if (generation.current === mine) setLoaded({ models: next });
      } catch (err) {
        if (generation.current === mine) {
          setNotice(t("machine.models.writeFailed", { message: err instanceof Error ? err.message : String(err) }));
        }
      } finally {
        /*
          Unconditionally, and **outside** the generation guard on purpose -- an independent review read
          the guard as covering this and it deliberately does not.

          `busy` is a local latch on the controls, not data from the daemon. Skipping the reset when a
          newer operation has claimed the generation would leave it stuck at `true` with nothing left to
          clear it, and the section would be silently read-only until the modal was reopened. A React 18
          update on an unmounted component is a no-op, so the alternative buys nothing and costs that.
        */
        setBusy(false);
      }
    },
    [writable, controller, machineId, t],
  );

  if (offline) {
    return (
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-xs text-muted-foreground">{t("machine.models.lead", { machine: machineName })}</p>
        <p role="status" className="text-xs text-muted-foreground">
          {t("machine.models.offline", { machine: machineName })}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col text-xs text-muted-foreground">
        <p>{t("machine.models.lead", { machine: machineName })}</p>
        {/* Once, not once per vendor: the same sentence under three identical fields is noise, and
            it is a fact about the whole section rather than about any one agent. */}
        <p>{t("machine.models.customLead")}</p>
        {/* And once for the whole page when none of it can be changed, for the same reason. */}
        {readOnlyReason === undefined ? null : <p role="status">{t(readOnlyReason)}</p>}
      </div>

      {models === undefined ? (
        loaded.error === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("machine.models.loading")}
          </p>
        ) : (
          /*
            A failed read, with the daemon's own sentence and the likeliest cause named. The retry is
            here rather than only in the modal's close-and-reopen, because the commonest failure is a
            timeout and a timeout is exactly the thing worth trying once more.
          */
          <div role="alert" className="flex flex-col items-start gap-1">
            <p className="text-xs text-destructive">{t("machine.models.readFailed", { message: loaded.error })}</p>
            <p className="text-xs text-muted-foreground">{t("machine.models.readFailedHint")}</p>
            <Button variant="outline" size="sm" onClick={read}>
              {t("machine.models.retry")}
            </Button>
          </div>
        )
      ) : (
        VENDORS.map((vendor) => (
          <VendorModels
            key={vendor}
            vendor={vendor}
            vendorModels={byVendor.get(vendor)?.vendor ?? []}
            customModels={byVendor.get(vendor)?.custom ?? []}
            busy={busy}
            readOnly={!writable}
            onNotice={setNotice}
            onWrite={write}
          />
        ))
      )}

      {notice ? (
        <p role="status" className="text-xs text-destructive">
          {notice}
        </p>
      ) : null}
    </div>
  );
}

/**
 * One vendor's two lists and its add field.
 *
 * Its own component because the add field is per-vendor *state*: three fields in one component would
 * either share one value -- typing a gemini id into the claude row -- or need a map keyed by vendor,
 * which is this component with extra bookkeeping.
 */
function VendorModels({
  vendor,
  vendorModels,
  customModels,
  busy,
  readOnly,
  onNotice,
  onWrite,
}: {
  vendor: Vendor;
  vendorModels: readonly MachineModel[];
  customModels: readonly MachineModel[];
  busy: boolean;
  /**
   * Kept separate from `busy` although both disable the same controls, because they are different
   * facts with different lifetimes: `busy` is a latch that clears in a round trip, and this is a
   * standing statement about the machine. Folding them would make a read-only page indistinguishable
   * from one that is permanently mid-write, which is how a stuck spinner gets reported as a bug.
   */
  readOnly: boolean;
  onNotice: (message: string | undefined) => void;
  onWrite: (vendor: Vendor, ids: readonly string[]) => Promise<void>;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const label = VENDOR_LABELS[vendor];

  const submit = () => {
    const id = draft.trim();
    if (id === "") return;
    /*
      A duplicate is not an error and is not sent. Both lists are checked, not just the custom one:
      an id the vendor already reported is one the daemon would drop from the custom list anyway
      (`crates/cadred/src/models.rs`), so adding it would look like a change that silently did nothing.
    */
    if ([...vendorModels, ...customModels].some((model) => model.id === id)) {
      onNotice(t("machine.models.duplicate", { id, vendor: label }));
      return;
    }
    onNotice(undefined);
    setDraft("");
    void onWrite(vendor, [...customModels.map((model) => model.id), id]);
  };

  return (
    <section className="flex flex-col gap-1">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</h4>

      {NEVER_HARVESTED.has(vendor) ? (
        // Said as a permanent property of the protocol library rather than as a machine that has not
        // run one yet, and it points at the field below -- which really is the answer here.
        <p className="text-xs text-muted-foreground">{t("machine.models.vendorNever")}</p>
      ) : vendorModels.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("machine.models.vendorUnknown", { vendor: label })}</p>
      ) : (
        <>
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground">
            {t("machine.models.vendorHeading", { vendor: label })}
          </p>
          <ul className="flex flex-col gap-1">
            {vendorModels.map((model) => (
              <li key={model.id} className="flex items-center gap-2 rounded bg-accent px-2 py-1">
                <span className="min-w-0 flex-1">
                  {/*
                    Label and id on one line, because both are short and the list is three vendors
                    long: a row per line each would push the last vendor -- gemini, the one whose
                    section says something a reader has to be told -- below the fold on every machine.
                  */}
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="truncate font-medium">{model.label}</span>
                    <span className="truncate text-[10px] text-muted-foreground">{model.id}</span>
                  </span>
                  {model.description ? (
                    <span className="block truncate text-[10px] text-muted-foreground">{model.description}</span>
                  ) : null}
                </span>
                {/* No Remove, and the badge is why: this row is the vendor's statement, not a setting. */}
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  {t("machine.models.vendorBadge", { vendor: label })}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      <p className="mt-1 text-[10px] uppercase tracking-wide text-muted-foreground">
        {t("machine.models.customHeading")}
      </p>
      {customModels.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("machine.models.customEmpty", { vendor: label })}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {customModels.map((model) => (
            <li key={model.id} className="flex items-center gap-2 rounded bg-accent px-2 py-1">
              <span className="min-w-0 flex-1 break-all font-medium">{model.id}</span>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy || readOnly}
                aria-label={t("machine.models.removeAria", { id: model.id, vendor: label })}
                onClick={() =>
                  // The whole list minus this one, which *is* the removal: the command replaces.
                  void onWrite(vendor, customModels.filter((other) => other.id !== model.id).map((other) => other.id))
                }
              >
                {t("machine.models.remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <form
        className="mt-1 flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Input
          value={draft}
          disabled={busy || readOnly}
          aria-label={t("machine.models.addAria", { vendor: label })}
          placeholder={t("machine.models.addPlaceholder")}
          className="h-7 flex-1 text-xs"
          onChange={(event) => setDraft(event.target.value)}
        />
        {/*
          An `aria-label`, because the visible word is "Add" on all three forms: a screen reader's
          button list would otherwise hold three controls with one name and no way to tell which agent
          each belongs to. (Raised by an independent review.)
        */}
        <Button
          type="submit"
          variant="outline"
          size="sm"
          disabled={busy || readOnly || draft.trim() === ""}
          aria-label={t("machine.models.addSubmitAria", { vendor: label })}
        >
          {t("machine.models.add")}
        </Button>
      </form>
    </section>
  );
}
