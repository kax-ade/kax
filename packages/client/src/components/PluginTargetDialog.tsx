import { BrowsePath } from "./BrowsePath.js";
import { useEffect, useSyncExternalStore } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { onPluginTargetRequest, pluginTargetRequest } from "./pluginTarget.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";

/**
 * The generic "which one?" picker the plugin resolver opens -- one dialog for every entry point
 * that started with less than a contribution needs. Mounted once, in the app shell, beside the
 * agent-target dialog it is modelled on.
 */
export function PluginTargetDialog() {
  const t = useT();
  const request = useSyncExternalStore(onPluginTargetRequest, pluginTargetRequest);
  const contextId = useSessionState((s) => s.active.contextId);
  // A request belongs to the connection it was made in: switching connections cancels it rather
  // than opening a plugin in a context the reader has left.
  useEffect(() => { if (request && request.contextId !== contextId) request.finish(); }, [request, contextId]);
  useEffect(() => () => request?.finish(), [request]);
  if (request?.directory) return <BrowsePath {...request.directory} select="directory" onSelect={path => request.finish(path)} onCancel={() => request.finish()} />;
  return <Dialog open={request !== undefined} onOpenChange={(open) => { if (!open) request?.finish(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t(request?.link === "session" ? "workspace.pluginSidebar.chooseChat" : "workspace.pluginSidebar.chooseTarget")}</DialogTitle>
        <DialogDescription>{request?.pluginTitle}</DialogDescription>
      </DialogHeader>
      {request?.options.map((option) => <Button key={option.key} type="button" variant="ghost"
        className="h-auto w-full min-w-0 flex-col items-start gap-0.5 whitespace-normal px-3 py-2 text-left" onClick={() => request.finish(option.key)}>
        <span className="block max-w-full text-sm font-medium [overflow-wrap:anywhere]">{option.title}</span>
        {option.subtitle && <span className="block break-all text-xs font-normal text-muted-foreground">{option.subtitle}</span>}
      </Button>)}
    </DialogContent>
  </Dialog>;
}
