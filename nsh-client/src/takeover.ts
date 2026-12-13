import { computed, signal } from "nsh";
import type { SessionSummary } from "./types";

type State = { request?: string; kill: boolean; forceable: boolean; timer?: ReturnType<typeof setTimeout> };

// A stop confirmation is about the specific writer the user saw. Never carry
// it across a process replacement, a new connection or a session change.
function key(s: SessionSummary) {
  const p = s.occupant;
  return JSON.stringify([s.origin, s.machineId, s.sessionId, p?.kind, p?.pid, p?.procStart, p?.processName, p?.cwd]);
}

export function takeoverState(
  active: () => SessionSummary | null,
  allowed: (s: SessionSummary) => boolean,
  dispatch: (s: SessionSummary, kill: boolean) => string,
  refresh: (s: SessionSummary) => void,
  report: (text: string) => void,
) {
  const stops = signal(new Map<string,State>());
  const target = computed(() => {
    const s = active();
    return s?.state === "occupied" && !s.parentSessionId && allowed(s) ? key(s) : null;
  });
  const state = computed(() => stops().get(target() ?? ""));
  const canForce = () => state()?.forceable === true;
  const pending = () => !!state()?.request;
  function set(id: string, next?: State) {
    const map = new Map(stops());
    const previous = map.get(id);
    if (previous?.timer) clearTimeout(previous.timer);
    if (next) map.set(id, next);
    else map.delete(id);
    stops.set(map);
  }
  function reconcile(sessions: SessionSummary[]) {
    for (const id of stops().keys()) {
      if (!sessions.some(s => s.state === "occupied" && key(s) === id && allowed(s))) set(id);
    }
  }
  function confirm(id: string, kill: boolean) {
    const s = active();
    if (!s || !id || target() !== id || pending() || kill !== canForce()) return;
    try {
      const request = dispatch(s,kill);
      const timer = setTimeout(() => {
        if (stops().get(id)?.request !== request) return;
        set(id);
        if (target() === id) report("No answer from the machine. Retry to check this session.");
      },60_000);
      set(id,{request,kill,forceable:false,timer});
    } catch (err) { report(String(err)); }
  }
  function refused(s: SessionSummary, requestId: unknown, data?: Record<string, unknown>) {
    const id = key(s);
    const stop = stops().get(id);
    if (!stop?.request || stop.request !== requestId) return false;
    const offer = !stop.kill && data?.takeover === "stopFailed" && s.occupant?.kind === "process" &&
      !!s.occupant.pid && allowed(s);
    set(id,offer ? {kill:false,forceable:true} : undefined);
    const current = active();
    if (!offer && current && key(current) === id) report(String(data?.message || "Takeover refused."));
    return true;
  }
  function retry() {
    const s = active();
    if (!s || !target() || pending()) return;
    try { refresh(s); } catch (err) { report(String(err)); }
  }
  return {target,canForce,pending,confirm,refused,reconcile,retry,stoppingForcibly:() => state()?.kill === true};
}
