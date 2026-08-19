import { useEffect, useState } from "react";
import { Dot } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import { useT } from "../../i18n/index.js";

export function AboutSettings() {
  const t = useT();
  const platform = usePlatform();
  const [version, setVersion] = useState("dev");
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const v = await platform.getAppVersion();
        if (!cancelled) setVersion(v);
      } catch {
        /* keep "dev" fallback */
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [platform]);

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        <div className="font-display text-lg font-semibold tracking-tight">CADRE</div>
        <div className="text-xs text-muted-foreground">
          {t("settings.about.tagline")}
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        {t("settings.about.version")} <span className="font-mono text-foreground">{version}</span>
      </div>
      <div className="text-xs text-muted-foreground">
        {t("settings.about.connection")} <span className="text-foreground">{connection}</span>
        {transportMode ? <> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {transportMode.mode}</> : null}
      </div>
    </div>
  );
}
