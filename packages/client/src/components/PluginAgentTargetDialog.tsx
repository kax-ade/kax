import { useEffect, useState, useSyncExternalStore } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { onPluginAgentTarget, pluginAgentTarget } from "../plugins/agentTarget.js";
import { pluginAgentSessions } from "../plugins/hostInstall.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";

export function PluginAgentTargetDialog() {
  const t = useT();
  const request = useSyncExternalStore(onPluginAgentTarget, pluginAgentTarget);
  const state = useSessionState((s) => s);
  const [selected, setSelected] = useState("");
  useEffect(() => { setSelected(""); }, [request]);
  useEffect(() => {
    if (request?.identity.contextId !== undefined && request.identity.contextId !== state.active.contextId) request.finish();
  }, [request, state.active.contextId]);
  useEffect(() => () => request?.finish(), [request]);
  const sessions = request ? pluginAgentSessions(state, request.identity) : [];
  return <Dialog open={request !== undefined} onOpenChange={(open) => { if (!open) request?.finish(); }}>
    <DialogContent><DialogHeader><DialogTitle>{t("workspace.pluginSidebar.chooseChat")}</DialogTitle>
      <DialogDescription>{request?.identity.workspacePath}</DialogDescription></DialogHeader>
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground">{request?.text}</p>
      {sessions.length ? <select aria-label={t("workspace.pluginSidebar.chooseChat")} value={selected} onChange={(event) => setSelected(event.target.value)}
        className="w-full rounded-md border bg-background p-2 text-sm">
        <option value="">{t("workspace.pluginSidebar.chooseChat")}</option>
        {sessions.map((session) => <option key={session.sessionId} value={session.sessionId}>{session.state === "dead"
          ? t("workspace.pluginSidebar.resumeChat", { chat: session.name || session.sessionId }) : session.name || session.sessionId}</option>)}
      </select> : <p role="status" className="text-sm text-muted-foreground">{t("workspace.pluginSidebar.noChats")}</p>}
      <DialogFooter><Button variant="ghost" onClick={() => request?.finish()}>{t("workspace.pluginSidebar.cancel")}</Button>
        <Button disabled={!sessions.some((s) => s.sessionId === selected)} onClick={() => request?.finish(selected)}>{t("workspace.pluginSidebar.send")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
