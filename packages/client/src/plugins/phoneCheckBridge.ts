import { fixBrief } from "@cadre/phone-check-plugin/report";
import { registerMachinePluginBridgeMethod } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime, pluginHostRuntime } from "./hostRuntime.js";
/** The host fetches the saved report itself; the frame cannot replace the report in a fix request. */
export function registerPhoneCheckBridge(): () => void {
  return registerMachinePluginBridgeMethod(
    "cadre.phone-check",
    "cadre.phone-check.editor",
    "host.askFix",
    {
      requiresWrite: true,
      handler: async (params, identity, context) => {
        if (!identity.sessionId)
          throw new Error(
            "Open Phone Check inside a chat, or copy the request.",
          );
        if (
          !params ||
          typeof params !== "object" ||
          Array.isArray(params) ||
          Object.keys(params).join() !== "reportId" ||
          typeof (params as { reportId?: unknown }).reportId !== "string" ||
          (params as { reportId: string }).reportId.length > 100
        )
          throw new Error("Invalid report request.");
        const runtime = requirePluginHostRuntime(),
          abort = new AbortController(),
          off = context.registerCleanup(() => abort.abort());
        try {
          const result = (await runtime.call(identity, "report", {
            id: (params as { reportId: string }).reportId,
          })) as { ok?: boolean; value?: unknown };
          if (result?.ok !== true || !result.value)
            throw new Error("Refresh Phone Check before asking for a fix.");
          if (
            abort.signal.aborted ||
            pluginHostRuntime() !== runtime ||
            !runtime.canWrite(
              identity.machineId,
              identity.sessionId,
              identity.workspacePath,
              identity.contextId,
            )
          )
            throw new Error("The Phone Check context changed.");
          return {
            sent: await runtime.sendInput(
              identity,
              fixBrief(result.value),
              abort.signal,
            ),
          };
        } finally {
          off();
        }
      },
    },
  );
}
