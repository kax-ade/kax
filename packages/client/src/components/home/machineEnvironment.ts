import { useEffect, useState } from "react";
import type { EnvironmentIssueMsg } from "@cadre/protocol";
import { useController } from "../../react/context.js";

/** What the machine's own environment check said (#1380), or why it could not say. */
export interface MachineEnvironmentRead {
  issues?: readonly EnvironmentIssueMsg[];
  error?: string;
  /** A check is in flight: its findings may still arrive. */
  pending: boolean;
}

/**
 * Whether a failed check is worth saying. A daemon that predates `machine.environment.check` answers
 * nothing and the request times out, or there was no connection to send it on: neither is a fault
 * of this machine's setup, and the rest of the panel already says when the machine is unreachable.
 */
export function reportableEnvironmentError(message: string): boolean {
  return !/ timeout$/.test(message) && !/was not sent/.test(message);
}

/**
 * Run `machine.environment.check` on the local machine, again whenever `generation` changes — Check
 * again and every fix bump it. Deliberately **not** on every machine re-read: the check connects to
 * every address it finds, and Home re-reads the machine several times while it settles.
 */
export function useMachineEnvironment(machineId: string | undefined, generation: number): MachineEnvironmentRead {
  const controller = useController();
  const [read, setRead] = useState<MachineEnvironmentRead>({ pending: machineId !== undefined });
  useEffect(() => {
    if (machineId === undefined) return;
    let live = true;
    setRead((previous) => ({ ...previous, pending: true }));
    controller.checkMachineEnvironment(machineId).then(
      (issues) => { if (live) setRead({ issues, pending: false }); },
      (cause: unknown) => {
        if (!live) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        setRead(reportableEnvironmentError(message) ? { error: message, pending: false } : { pending: false });
      },
    );
    return () => { live = false; };
  }, [controller, machineId, generation]);
  return read;
}
