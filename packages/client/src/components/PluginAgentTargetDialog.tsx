import { useEffect, useState, useSyncExternalStore } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { onPluginAgentTarget, pluginAgentTarget } from "../plugins/agentTarget.js";
import { pluginAgentSessions } from "../plugins/hostInstall.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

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
      <DialogDescription className="break-all font-mono text-xs">{request?.identity.workspacePath}</DialogDescription></DialogHeader>
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground [overflow-wrap:anywhere]">{request?.text}</p>
      {/* The app's own `Select`, as every other picker is: a native `<select>` here drew the platform's
          popup and an outlined field that no sibling dialog has. An empty `value` shows the placeholder,
          which is what the native element's blank first option used to be - and the same goes for a
          chat that was chosen and then revoked, which would otherwise leave a blank trigger. */}
      {sessions.length ? <Select value={sessions.some((s) => s.sessionId === selected) ? selected : ""} onValueChange={setSelected}>
        <SelectTrigger aria-label={t("workspace.pluginSidebar.chooseChat")} className="w-full">
          <SelectValue placeholder={t("workspace.pluginSidebar.chooseChat")} />
        </SelectTrigger>
        <SelectContent>
          {sessions.map((session) => <SelectItem key={session.sessionId} value={session.sessionId}>{session.state === "dead"
            ? t("workspace.pluginSidebar.resumeChat", { chat: session.name || session.sessionId }) : session.name || session.sessionId}</SelectItem>)}
        </SelectContent>
      </Select> : <p role="status" className="text-sm text-muted-foreground">{t("workspace.pluginSidebar.noChats")}</p>}
      <DialogFooter><Button variant="ghost" onClick={() => request?.finish()}>{t("workspace.pluginSidebar.cancel")}</Button>
        <Button disabled={!sessions.some((s) => s.sessionId === selected)} onClick={() => request?.finish(selected)}>{t("workspace.pluginSidebar.send")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
