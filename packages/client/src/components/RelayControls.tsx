import { useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { useController, useSessionState } from "../react/context.js";
import { SharePanel } from "./SharePanel.js";

/** Relay onboarding + machine roster. fetchImpl is a test seam. */
export function RelayControls({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const relayUser = useSessionState((s) => s.relayUser);
  const machines = useSessionState((s) => s.machines);
  const setRelayUser = useSessionState((s) => s.setRelayUser);
  const controller = useController();
  const [open, setOpen] = useState(false);
  const [relayUrl, setRelayUrl] = useState("");
  const [code, setCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string>();
  const [sharingMachineId, setSharingMachineId] = useState<string>();

  async function join() {
    setError(undefined);
    const doFetch = fetchImpl ?? fetch;
    const url = relayUrl.replace(/\/$/, "");
    const keyPair = generateSigningKeyPair();
    try {
      const res = await doFetch(`${url}/enroll/user`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, publicKey: keyPair.publicKey, displayName }),
      });
      if (!res.ok) throw new Error(`enroll failed (${res.status})`);
      const { userId } = (await res.json()) as { userId: string };
      setRelayUser({ relayUrl: url, userId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey, displayName });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="relative">
      <button
        type="button"
        className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
        onClick={() => setOpen((value) => !value)}
      >
        Relay
      </button>
      {open ? (
        <div className="absolute right-0 z-10 mt-2 w-72 rounded-md border border-border bg-card p-2 shadow">
          {relayUser ? (
            <>
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={relayUser.relayOnly ?? false}
                  onChange={(event) => setRelayUser({ ...relayUser, relayOnly: event.target.checked })}
                />
                relay-only (hide IP from peers)
              </label>
              <button
                type="button"
                className="mt-2 w-full rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground hover:opacity-90"
                onClick={() => void controller.connectRelayFanout()}
              >
                Connect
              </button>
              <ul className="mt-2">
                {[...machines.values()].map((machine) => (
                  <li key={machine.machineId}>
                    <div className="flex items-center">
                      <div className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm">
                        <span
                          aria-label={machine.online ? "online" : "offline"}
                          className={`h-2 w-2 rounded-full ${machine.online ? "bg-ok" : "bg-muted-foreground"}`}
                        />
                        <span>{machine.name}</span>
                      </div>
                      <button
                        type="button"
                        title={`share ${machine.name}`}
                        className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                        onClick={() => setSharingMachineId((prev) => (prev === machine.machineId ? undefined : machine.machineId))}
                      >
                        share
                      </button>
                    </div>
                    {machine.capabilities.length > 0 ? (
                      <div className="flex flex-wrap gap-1 px-6 pb-1">
                        {machine.capabilities.map((capability) => (
                          <span key={capability} className="rounded border border-border px-1 text-[10px] text-muted-foreground">
                            {capability}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {sharingMachineId === machine.machineId ? (
                      <SharePanel machineId={machine.machineId} fetchImpl={fetchImpl} />
                    ) : null}
                  </li>
                ))}
                {machines.size === 0 ? <li className="px-2 py-1 text-xs text-muted-foreground">no machines paired</li> : null}
              </ul>
            </>
          ) : (
            <form
              className="flex flex-col gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                void join();
              }}
            >
              <input className="rounded-md border border-border bg-background px-2 py-1 text-xs" placeholder="relay url" value={relayUrl} onChange={(event) => setRelayUrl(event.target.value)} />
              <input className="rounded-md border border-border bg-background px-2 py-1 text-xs" placeholder="invite code" value={code} onChange={(event) => setCode(event.target.value)} />
              <input className="rounded-md border border-border bg-background px-2 py-1 text-xs" placeholder="display name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
              <button type="submit" className="rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground hover:opacity-90">Join</button>
              {error ? <span className="text-xs text-destructive">{error}</span> : null}
            </form>
          )}
        </div>
      ) : null}
    </div>
  );
}
