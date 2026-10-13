import { Play } from "lucide-react";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import { useT } from "../../i18n/index.js";
import { requestQuickSetup } from "../setup/intent.js";
import { Button } from "../ui/button.js";

export function QuickSetupButton() {
  const t = useT();
  const platform = usePlatform();
  const progress = useSessionState((s) => s.quickSetup);
  if (!platform.hasLocalDaemon) return null;
  return <Button variant="outline" data-quick-setup-target="full" onClick={() => requestQuickSetup("full", true)}>
    <Play aria-hidden />
    {t(["pending", "deferred"].includes(progress.state) ? "settings.quickSetup.resume" : "settings.quickSetup.full")}
  </Button>;
}
