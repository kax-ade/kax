import { useCallback, useEffect, useRef, useState } from "react";
import type { Controller, MachineNodeSnapshot, MachineProvidersSnapshot } from "../../store/controller.js";
import { useController, useSessionState } from "../../react/context.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { agentStatuses } from "../home/setupSteps.js";

/** One observer shared by Home and the tutorial, with reads bound to a connection lifetime. */
export function useSetupMachine(poll = false, { node: observeNode = true, providers: observeProviders = true } = {}) {
  const controller = useController();
  const machineId = useLocalMachineId();
  const connected = useSessionState((s) => s.active.contextId === "local" && s.connection === "connected");
  const machine = useSessionState((s) => machineId ? s.machines.get(machineId) : undefined);
  const projectCount = useSessionState((s) => s.projects.size);
  const [snapshot, setSnapshot] = useState<{ controller: Controller; machineId: string; node?: MachineNodeSnapshot; providers?: MachineProvidersSnapshot; nodeSettled?: boolean; providersSettled?: boolean; nodeError?: string; providersError?: string }>();
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  /*
    Callers waiting on a re-read (the environment check's Check again), resolved once the read that
    the next attempt starts has **settled and been adopted** -- or once that attempt is abandoned, so
    a waiter never hangs on a disconnect.
  */
  const waiters = useRef<(() => void)[]>([]);
  const reread = useCallback(() => new Promise<void>((resolve) => {
    waiters.current.push(resolve);
    setAttempt((n) => n + 1);
  }), []);
  useEffect(() => {
    setSnapshot(undefined);
  }, [connected, controller, machineId]);
  useEffect(() => {
    const mine = waiters.current.splice(0);
    const release = () => { for (const resolve of mine.splice(0)) resolve(); };
    if (!connected || !machineId) { release(); return; }
    let live = true;
    let readingNode = false;
    let readingProviders = false;
    const adopt = (update: Partial<NonNullable<typeof snapshot>>) => {
      if (live) setSnapshot((previous) => ({ ...previous, controller, machineId, ...update }));
    };
    const message = (cause: unknown) => String(cause instanceof Error ? cause.message : cause);
    const read = (): Promise<unknown> => {
      const work: Promise<unknown>[] = [];
      // Independent reads let Runtime recover while agent discovery is still pending.
      if (observeNode && !readingNode) {
        readingNode = true;
        work.push(controller.readMachineNode(machineId).then(
          (node) => adopt({ node, nodeSettled: true, nodeError: undefined }),
          (cause: unknown) => adopt({ node: undefined, nodeSettled: true, nodeError: message(cause) }),
        ).finally(() => { readingNode = false; }));
      }
      if (observeProviders && !readingProviders) {
        readingProviders = true;
        work.push(controller.readMachineProviders(machineId).then(
          (providers) => adopt({ providers, providersSettled: true, providersError: undefined }),
          (cause: unknown) => adopt({ providers: undefined, providersSettled: true, providersError: message(cause) }),
        ).finally(() => { readingProviders = false; }));
      }
      return Promise.allSettled(work);
    };
    void read().then(release);
    const timer = poll ? setInterval(() => void read(), 5_000) : undefined;
    return () => { live = false; clearInterval(timer); release(); };
  }, [attempt, connected, controller, machineId, observeNode, observeProviders, poll]);
  const current = connected && snapshot?.controller === controller && snapshot.machineId === machineId ? snapshot : undefined;
  const providers = current?.providers?.providers;
  const node = current?.node ? machine?.nodeRuntime ?? current.node.resolution : undefined;
  const nodeSettled = !observeNode || current?.nodeSettled === true;
  const providersSettled = !observeProviders || current?.providersSettled === true;
  return { machineId, machine, connected, projectCount, providers, node, error: current?.nodeError ?? current?.providersError, nodeError: current?.nodeError, providersError: current?.providersError, nodeSettled, providersSettled, settled: nodeSettled && providersSettled, refresh, reread, agents: agentStatuses(machine, providers) };
}
