import { batch, computed, effect, signal } from "nsh";
import { SessionContextResult, type ProviderQuotaMsg, type SessionContextMsg, type SessionContextResultMsg } from "../../packages/protocol/src/context-controls";
import { quotaIsStale } from "../../packages/client/src/components/transcript/quotaFreshness";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import type { SessionSummary } from "./types";

type Action = SessionContextMsg["action"];

export function contextControlState(options: {
  current: () => SessionSummary | null | undefined;
  writable: () => boolean;
  online: (chat: SessionSummary) => boolean;
  busy: () => boolean;
  flush: () => void;
  send: (chat: SessionSummary, action: Action) => string;
}) {
  const t = session.contextControls;
  const binding = computed(() => {
    const s = options.current();
    return s?.origin ? JSON.stringify([s.origin,s.machineId,s.sessionId,s.vendor,s.mode,s.model]) : null;
  });
  const opened = signal<string|null>(null);
  const visible = computed(() => opened() !== null && opened() === binding());
  const capabilities = signal<SessionContextResultMsg|undefined>(undefined);
  const quota = signal<ProviderQuotaMsg|undefined>(undefined);
  const pending = signal<Action|undefined>(undefined);
  const error = signal<string|undefined>(undefined);
  const requested = signal(false);
  const failedRefresh = signal(false);
  const now = signal(Date.now());
  const stale = computed(() => {
    const reading = quota();
    return !!reading && (failedRefresh() || !options.writable() || quotaIsStale(reading, now()));
  });
  let request: {id:string; timer:ReturnType<typeof setTimeout>} | undefined;

  function finish(problem?:string) {
    if (request) clearTimeout(request.timer);
    request = undefined;
    if (problem !== undefined && pending() === "quota") failedRefresh.set(true);
    error.set(problem);
    pending.set(undefined);
  }

  function close() {
    batch(() => {
      opened.set(null);
      finish();
      capabilities.set(undefined);
      quota.set(undefined);
      requested.set(false);
      failedRefresh.set(false);
    });
  }

  effect(() => {
    if (!opened()) return;
    if (!visible()) return close();
    const s = options.current();
    if (!s || !options.online(s)) {
      if (pending()) finish("Connection lost before the agent confirmed the request.");
      if (quota()) failedRefresh.set(true);
    }
  });
  effect(() => {
    if (!visible()) return;
    const timer = setInterval(() => now.set(Date.now()), 10_000);
    return () => clearInterval(timer);
  });

  function allowed(action:Action, slash = false) {
    if (!visible() || pending()) return false;
    if (action === "read") return true;
    if (!options.writable()) return false;
    return action === "quota" ? capabilities()?.canReadQuota === true
      : (capabilities()?.canCompact ?? slash) && !options.busy();
  }

  function run(action:Action, slash = false) {
    options.flush();
    const s = options.current();
    if (!s || !allowed(action,slash)) return false;
    if (!options.online(s)) {
      finish(t.notSent);
      return false;
    }
    pending.set(action);
    error.set(undefined);
    if (action === "compact") requested.set(false);
    try {
      const id = options.send(s,action);
      request = {id,timer:setTimeout(() => {
        if (request?.id === id) finish(t.timeout);
      },35_000)};
      return true;
    } catch (e) {
      finish(e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  function open() {
    if (!binding()) return false;
    if (!visible()) {
      close();
      opened.set(binding());
      run("read");
    }
    return true;
  }

  // An explicit /compact is already a request. Never queue it behind a read:
  // a delayed capability reply could arrive after the user changed sessions.
  function compact() {
    options.flush();
    if (!binding() || !options.writable() || options.busy()) {
      open();
      return false;
    }
    if (!visible()) close();
    opened.set(binding());
    return run("compact",true);
  }

  function receive(origin:"local"|"relay", msg:Record<string,unknown>) {
    if (msg.type !== "session.context.result") return false;
    const s = options.current();
    if (!visible() || !s || !request || request.id !== msg.requestId || origin !== s.origin ||
        (origin === "relay" && msg.sourceMachineId !== s.machineId)) return true;
    const parsed = SessionContextResult.safeParse(msg);
    batch(() => {
      if (!parsed.success || parsed.data.sessionId !== s.sessionId) return finish(t.invalidResponse);
      const result = parsed.data;
      if (!result.ok) return finish(result.error ?? t.refused);
      capabilities.set(result);
      if (pending() === "quota") {
        if (!result.quota) return finish(t.quotaUnavailable);
        quota.set(result.quota);
        failedRefresh.set(false);
        now.set(Date.now());
      }
      if (pending() === "compact") requested.set(true);
      finish();
    });
    return true;
  }
  return {open,compact,close,visible,allowed,run,receive,capabilities,pending,requested,quota,stale,error,busy:options.busy};
}
