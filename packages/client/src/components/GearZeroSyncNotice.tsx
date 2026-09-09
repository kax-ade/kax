import { useEffect, useState, useSyncExternalStore } from "react";
import { dismissSyncNotice, focusSyncProject, getSyncNotices, subscribeSyncNotices } from "../plugins/gearZeroSyncTasks.js";
import { useSessionState, useStoreApi } from "../react/context.js";
import { openPlugin } from "./openPlugin.js";

export function GearZeroSyncNotice() {
  const all = useSyncExternalStore(subscribeSyncNotices, getSyncNotices);
  const contextId = useSessionState(s => s.active.contextId);
  const store = useStoreApi();
  const [error, setError] = useState("");
  const notice = all.find(n => n.identity.contextId === contextId);
  useEffect(() => setError(""), [notice?.key]);
  if (!notice) return null;
  return <div role="status" className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-4 py-2 text-sm">
    <span className="min-w-0 flex-1 break-words">Gear Zero Sync · {notice.environment === "https://zero-staging.alayalab.ai" ? "Staging" : notice.environment === "https://zero.alayalab.ai" ? "Prod" : "本地测试"} · {notice.title}：{notice.message}</span>
    <button className="rounded px-2 py-1 text-primary focus-visible:outline" onClick={() => {
      focusSyncProject(notice.identity, notice.project, notice.environment);
      void openPlugin({ store }, { pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.editor", title: "Gear Zero Sync" },
        notice.identity, { contextId: notice.identity.contextId }).then(result => {
          if (result === "opened") { dismissSyncNotice(notice.key); setError(""); }
          else setError("请切回该项目并打开 Gear Zero Sync 查看结果。");
        }).catch(() => setError("暂时无法打开同步页，请稍后重试。"));
    }}>查看同步</button>
    <button aria-label="关闭同步提醒" className="rounded px-2 py-1 text-muted-foreground focus-visible:outline" onClick={() => { dismissSyncNotice(notice.key); setError(""); }}>关闭</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}
