import { Bot } from "lucide-react";
import type { SessionEventMsg, Vendor } from "@cadre/protocol";
import { useOptionalSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { sessionActivity } from "./transcript/activity.js";
import { VENDOR_LABELS } from "./machine/sections.js";

const ICONS: Record<Vendor, string> = {
  claude: new URL("../assets/providers/claude.svg", import.meta.url).href,
  codex: new URL("../assets/providers/codex.svg", import.meta.url).href,
  gemini: new URL("../assets/providers/gemini.svg", import.meta.url).href,
};

const activityCache = new WeakMap<readonly SessionEventMsg[], boolean>();
function transcriptWorking(events: readonly SessionEventMsg[] | undefined): boolean {
  if (events === undefined) return false;
  const cached = activityCache.get(events);
  if (cached !== undefined) return cached;
  const working = sessionActivity(events).kind === "running";
  activityCache.set(events, working);
  return working;
}

export function ProviderIcon({ vendor, working = false, className }: {
  vendor?: Vendor;
  working?: boolean;
  className?: string;
}) {
  if (vendor === undefined) return <Bot aria-hidden className={cn("size-3.5 shrink-0", className)} />;
  const iconClass = cn("inline-block size-3.5 shrink-0", working && "motion-safe:animate-spin [animation-duration:4s]", className);
  if (vendor !== "codex") {
    return <img aria-hidden alt="" src={ICONS[vendor]} data-provider-icon={vendor} data-provider-working={working ? "true" : "false"} className={iconClass} />;
  }
  // Production inlines SVGs as data URLs, whose quotes require a quoted CSS URL.
  const mask = `url("${ICONS[vendor]}")`;
  return <span aria-hidden data-provider-icon={vendor} data-provider-working={working ? "true" : "false"}
    className={cn(iconClass, "bg-current")}
    style={{ maskImage: mask, WebkitMaskImage: mask, maskSize: "contain", WebkitMaskSize: "contain", maskRepeat: "no-repeat", WebkitMaskRepeat: "no-repeat" }} />;
}

/** Availability is not activity: animate only while a session actually works or a probe runs. */
export function MachineProviderIcon({ machineId, vendor, working = false, className }: {
  machineId: string;
  vendor: Vendor;
  working?: boolean;
  className?: string;
}) {
  const active = useOptionalSessionState((state) => [...state.sessions.values()].some((session) =>
    session.machineId === machineId && session.vendor === vendor && session.state !== "dead"
    && transcriptWorking(state.transcripts.get(session.sessionId))
  ), false);
  return <ProviderIcon vendor={vendor} working={working || active} className={className} />;
}

export function ProviderLabel({ machineId, vendor, label }: { machineId: string; vendor: Vendor; label?: string }) {
  return <span className="inline-flex min-w-0 items-center gap-1.5"><MachineProviderIcon machineId={machineId} vendor={vendor} />{label ?? VENDOR_LABELS[vendor]}</span>;
}

export function SessionProviderIcon({ sessionId, vendor, working = false, className }: { sessionId: string; vendor: Vendor; working?: boolean; className?: string }) {
  const active = useOptionalSessionState((state) => state.sessions.get(sessionId)?.state !== "dead"
    && transcriptWorking(state.transcripts.get(sessionId)), false);
  return <ProviderIcon vendor={vendor} working={working || active} className={className} />;
}
