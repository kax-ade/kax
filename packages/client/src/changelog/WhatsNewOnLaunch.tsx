import { useEffect, useRef, useState } from "react";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { usePlatform } from "../platform/context.js";
import { useSessionState } from "../react/context.js";
import { loadChangelog } from "./changelog.js";
import { decideWhatsNew } from "./whatsNew.js";
import { WhatsNewDialog } from "./WhatsNewDialog.js";

/**
 * The first launch of a newer build opens its release notes - every version since the one last
 * seen - and closing them records this one. Desktop only: a browser tab is not "updated", it is
 * whatever the relay serves today. See `decideWhatsNew` for every case.
 */
export function WhatsNewOnLaunch({ load = loadChangelog }: { load?: () => Promise<ChangelogEntry[]> } = {}) {
  const platform = usePlatform();
  const lastSeen = useSessionState((s) => s.lastSeenVersion);
  const setLastSeen = useSessionState((s) => s.setLastSeenVersion);
  // The value this launch started with. Read once, so recording the version cannot re-run the
  // decision; and not guarded by a "decided" ref, which StrictMode's rehearsal would trip and leave
  // the real mount deciding nothing.
  const atLaunch = useRef(lastSeen);
  const [shown, setShown] = useState<{ version: string; entries: ChangelogEntry[] } | null>(null);

  useEffect(() => {
    if (platform.kind !== "tauri") return;
    let cancelled = false;
    void Promise.all([platform.getAppVersion(), load()]).then(([version, entries]) => {
      if (cancelled) return;
      const decision = decideWhatsNew(atLaunch.current, version, entries);
      if (decision.kind === "record") setLastSeen(version);
      else if (decision.kind === "show") setShown({ version, entries: decision.entries });
    }, () => { /* no notes is not worth an error on launch */ });
    return () => { cancelled = true; };
  }, [platform, load, setLastSeen]);

  if (shown === null) return null;
  return (
    <WhatsNewDialog
      open
      version={shown.version}
      entries={shown.entries}
      load={load}
      onClose={() => {
        setLastSeen(shown.version);
        setShown(null);
      }}
    />
  );
}
