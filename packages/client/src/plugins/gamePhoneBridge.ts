import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, gamePreviewFrame } from "./gamePreviewNative.js";
import { pluginHostRuntime, requirePluginHostRuntime } from "./hostRuntime.js";
import { evidenceScopeKey, type EvidenceScope } from "../evidence/schema.js";
import { reviewEvidence } from "../evidence/review.js";
import { evidenceComposers } from "../evidence/composer.js";
import { choosePluginTarget } from "../components/pluginTarget.js";
import { pluginAgentSessions, pluginTargetWritable, type PluginWriteState } from "./hostInstall.js";
import { phoneReport, phoneReportSchema, phoneReportText } from "./gamePhoneReport.js";

export interface GamePhoneOptions {
  store: { getState(): PluginWriteState };
  scopeFor(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  supported(identity: PluginMachineBridgeIdentity): boolean;
}
const storageKey = (scope: EvidenceScope) => `cadre.phone-report.v1:${evidenceScopeKey(scope)}`;
/** Only a fresh, explicit host confirmation starts LAN exposure. Never sends a turn. */
export function registerGamePhoneBridge(options: GamePhoneOptions): () => void {
  const disposers = ["phone.start", "phone.poll", "phone.stop", "phone.save", "phone.last", "phone.prepare"].map(method =>
    registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, method, {
      requiresWrite: true,
      async handler(params, identity, context) {
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid phone playtest request");
        const input = params as Record<string, unknown>;
        const keys = method === "phone.start" ? ["runId", "address"] : method === "phone.prepare" ? ["reportId"] : method === "phone.last" ? [] : ["runId"];
        if (Object.keys(input).length !== keys.length || keys.some(key => typeof input[key] !== "string" || !(input[key] as string).length || (input[key] as string).length > 256)) throw new Error("Invalid phone playtest request");
        const runtime = requirePluginHostRuntime(), frame = gamePreviewFrame(identity), scope = options.scopeFor(identity);
        if (!frame || !scope || !options.supported(identity)) throw new Error("Phone playtesting requires this local desktop profile");
        const current = () => {
          try { const now = options.scopeFor(identity); return !!now && evidenceScopeKey(now) === evidenceScopeKey(scope)
            && gamePreviewFrame(identity) === frame && pluginHostRuntime() === runtime && options.supported(identity)
            && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId); } catch { return false; }
        };
        if (!current()) throw new Error("Phone playtest authorization changed");
        context.registerCleanup(frame.revoke);
        if (method === "phone.last" || method === "phone.prepare") {
          const raw = localStorage.getItem(storageKey(scope));
          if (raw && raw.length > 32*1024) throw new Error("Saved phone report exceeds its limit");
          const report = raw ? phoneReportSchema.parse(JSON.parse(raw)) : undefined;
          if (method === "phone.last") return {ok:true,value:{report}};
          if (!report) throw new Error("Save a phone report before preparing a fix request");
          if (report.id !== input.reportId) throw new Error("The saved report changed; open it again before preparing a fix request");
          const eligible = () => pluginAgentSessions(options.store.getState(), {...identity, workspacePath:scope.workspace});
          const sessionId = await choosePluginTarget({link:"session",pluginTitle:"Phone playtest report",contextId:options.store.getState().active.contextId,
            options:eligible().map(session => ({key:session.sessionId,title:session.name??session.sessionId,subtitle:`${session.sessionId} · ${session.cwd}`}))});
          if (!sessionId) return {ok:true,value:{status:"cancelled"}};
          const targetCurrent = () => current() && localStorage.getItem(storageKey(scope)) === raw && pluginTargetWritable(options.store.getState(),identity) && eligible().some(session=>session.sessionId===sessionId);
          const composer = evidenceComposers.snapshot(scope,sessionId), text = phoneReportText(report);
          if (!targetCurrent() || !composer?.empty) throw new Error("Open this exact chat with an empty composer before preparing the report");
          if (!await reviewEvidence({title:"Prepare phone playtest fix request?",description:"This saved report becomes an unsent draft. Review it in the selected chat, then use ordinary Send.",confirmLabel:"Prepare unsent draft",pluginId:identity.pluginId,workspace:scope.workspace,destination:sessionId,text,evidence:[],current:targetCurrent})) return {ok:true,value:{status:"cancelled"}};
          if (!targetCurrent()) throw new Error("The report destination changed");
          const id=crypto.randomUUID();
          await evidenceComposers.outbox.intent({id,scope,sessionId,text,images:[],status:"pending",createdAt:Date.now()});
          try { await evidenceComposers.insert(scope,sessionId,id,text,composer.version,targetCurrent); return {ok:true,value:{status:"inserted",operationId:id,sessionId}}; }
          catch { return {ok:true,value:{status:"pending-inspection",operationId:id,sessionId}}; }
        }
        const runId = input.runId as string;
        if (frame.runId !== runId || !frame.nativeActive) throw new Error("This phone link belongs to another or stopped preview");
        const binding = frame.captureBinding;
        const runCurrent = () => current() && frame.runId === runId && frame.nativeActive && frame.captureBinding === binding;
        if (method === "phone.start") {
          const address = input.address as string;
          if (!binding || binding.runId !== runId) throw new Error("The frozen capture is unavailable");
          if (!/^(10\.(\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/.test(address) || address.split(".").some(part=>Number(part)>255)) throw new Error("Enter this machine's private LAN IPv4 address");
          if (!await reviewEvidence({title:"Start a phone playtest on your LAN?",description:`This opens an HTTP listener only on ${address} for frozen build ${binding.directory}/${binding.entry} (revision ${binding.revision}). Anyone with the QR/link on this LAN can play it and submit unverified browser measurements. Stop, preview loss, closing this tab, or 30 minutes ends access. No TLS, temperature, battery or device attestation is provided.`,confirmLabel:"Start LAN playtest",pluginId:identity.pluginId,workspace:scope.workspace,evidence:[],current:runCurrent})) return {ok:true,value:{cancelled:true}};
        }
        if (!runCurrent()) throw new Error("The preview changed before phone playtest");
        const answer = await runtime.call(identity,method === "phone.save" ? "phone.poll" : method,method === "phone.start" ? {runId,address:input.address} : {runId});
        if (!runCurrent()) {
          if (method === "phone.start") await runtime.call(identity,"phone.stop",{runId}).catch(()=>undefined);
          throw new Error("The preview changed during phone playtest");
        }
        if (method === "phone.save") {
          const report=phoneReport(answer,Date.now()), encoded=JSON.stringify(report);
          if (encoded.length > 32*1024) throw new Error("Phone report exceeds its storage limit");
          localStorage.setItem(storageKey(scope),encoded);
          if (!current() || localStorage.getItem(storageKey(scope)) !== encoded) throw new Error("Phone report was not retained");
          return {ok:true,value:{report}};
        }
        return answer;
      },
    }));
  return () => {for(const dispose of disposers)dispose();};
}
