import {
  MachineInfo,
  RegistrySession,
  type MachineInfo as MachineInfoType,
  type RegistrySession as RegistrySessionType,
} from "@cadre/protocol";
import { z } from "zod";

export type { MachineInfoType as MachineInfo, RegistrySessionType as RegistrySession };

const MachineInfoList = z.array(MachineInfo);
const RegistrySessionList = z.array(RegistrySession);

function relayPath(relayUrl: string, path: string): string {
  return `${relayUrl.replace(/\/$/, "")}${path}`;
}

export async function fetchMachines(
  relayUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MachineInfoType[]> {
  const res = await fetchImpl(relayPath(relayUrl, "/machines"), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`relay machines failed: ${res.status}`);
  return MachineInfoList.parse(await res.json());
}

export async function resolveSessionMachine(
  relayUrl: string,
  token: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const machines = await fetchMachines(relayUrl, token, fetchImpl);
  const ordered = [...machines].sort((a, b) => Number(b.online) - Number(a.online));

  for (const machine of ordered) {
    const res = await fetchImpl(relayPath(relayUrl, `/machines/${encodeURIComponent(machine.machineId)}/sessions`), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`relay sessions failed for ${machine.machineId}: ${res.status}`);
    const sessions = RegistrySessionList.parse(await res.json());
    if (sessions.some((session) => session.sessionId === sessionId)) return machine.machineId;
  }

  return null;
}
