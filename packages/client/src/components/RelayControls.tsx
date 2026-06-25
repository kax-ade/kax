import { useState } from "react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../store/context.js";
import { SharePanel } from "./SharePanel.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import { Switch } from "./ui/switch.js";

/** Relay onboarding + machine roster. fetchImpl is a test seam. */
export function RelayControls({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const account = useSessionState(selectActiveRelayAccount);
  const machines = useSessionState((s) => s.machines);
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);
  const setActiveScope = useSessionState((s) => s.setActiveScope);
  const controller = useController();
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
      const account: PersistedRelayAccount = { relayUrl: url, userId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey, displayName };
      addRelayAccount(account);
      ensureContextForAccount(account);
      setActiveScope({ contextId: account.relayUrl });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm">Relay</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        {account ? (
          <>
            <div className="flex items-center gap-2">
              <Switch
                id="relay-controls-relay-only"
                checked={account.relayOnly ?? false}
                onCheckedChange={(checked) => {
                  const next = { ...account, relayOnly: checked };
                  addRelayAccount(next);
                  ensureContextForAccount(next);
                }}
                aria-label="relay-only (hide IP from peers)"
              />
              <Label htmlFor="relay-controls-relay-only" className="text-xs text-muted-foreground">
                relay-only (hide IP from peers)
              </Label>
            </div>
            <Button
              type="button"
              size="sm"
              className="mt-2 w-full"
              onClick={() => void controller.connectRelayFanout()}
            >
              Connect
            </Button>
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
            <Button type="submit" size="sm">Join</Button>
            {error ? <span className="text-xs text-destructive">{error}</span> : null}
          </form>
        )}
      </PopoverContent>
    </Popover>
  );
}
