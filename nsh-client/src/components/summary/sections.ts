import { PluginContributionPanelSection, PluginId, PluginScope } from "../../../../packages/protocol/src/plugins";
import { type PluginAnchors, pluginLevelAtLeast, pluginLevelOf, truncatePluginAnchors } from "../../../../packages/protocol/src/plugin-anchors";
import type { KaxStore } from "../../store";

export const GIT_SECTION="kax.git-panel:kax.git-panel.summary";

export interface FrameTarget {
  origin:"local"|"relay"; context:string; rosterMachine:string; pluginId:string; contributionId:string;
  version:string; permissions:string[]; entry:string; anchors:PluginAnchors; methods:{name:string;contributionId:string;context:PluginAnchors}[];
}
export interface OfferedSection {
  id:string;installedAt:string;title?:string;icon?:{glyph:string};compact:boolean;frame?:FrameTarget;
}

// Match the host's install order and eligibility rules. The native Core
// group already supplies the harness sections, including Outputs.
export function summarySections(store:KaxStore){
  const settings=store.settings();
  const local=store.daemonInfo()?.machineId || "local";
  const remote=store.activeOrigin()==="relay";
  const machine=remote?store.activeMachineId():local;
  if(remote && (machine===local || machine==="local"))return [];
  const rows=store.machinePlugins()[machine];
  if(!Array.isArray(rows))return [];
  return rows.flatMap(row=>{
    const pluginId=row.manifest.id;
    if(!row.enabled || row.blocked?.length || !settings.installedPlugins?.includes(pluginId) ||
      settings.disabledAppPlugins?.includes(pluginId) || !PluginId.safeParse(pluginId).success)return [];
    return (row.manifest.contributions??[]).flatMap<OfferedSection>(c=>{
      if(c.kind!=="panelSection" || c.panel!=="summary" || !c.id)return [];
      const id=pluginId+":"+c.id;
      if(id==="kax.core:kax.core.summary")return [];
      const installedAt=row.installed?.installedAt??"";
      const base={id,installedAt,title:c.title,icon:c.icon,compact:c.sizeHint==="compact"};
      if(id===GIT_SECTION)return [{...base,frame:undefined}];
      const section=PluginContributionPanelSection.safeParse(c);
      const host=store.sectionHost();
      if(!section.success || !host || host.machineId!==machine || !row.manifest.permissions?.includes("panel"))return [];
      const {scope,entry}=section.data;
      const anchors=truncatePluginAnchors(host,scope.max);
      const level=pluginLevelOf(anchors);
      if(!level || !pluginLevelAtLeast(level,scope.min))return [];
      const methods=(row.manifest.contributions??[]).flatMap(service=>{
        if(service.kind!=="service" || !anchors.machineId)return [];
        const serviceScope=PluginScope.safeParse(service.scope);
        if(!serviceScope.success)return [];
        const context=truncatePluginAnchors(anchors,serviceScope.data.max);
        const effective=pluginLevelOf(context);
        if(!context.machineId || !effective || !pluginLevelAtLeast(effective,serviceScope.data.min))return [];
        // The daemon checks the named contribution's minimum. Use the service's
        // own id when the panel requires deeper anchors than the service accepts.
        const contributionId=pluginLevelAtLeast(effective,scope.min)?c.id:service.id;
        if(!contributionId)return [];
        return (service.methods??[]).filter(m=>m.access==="read" || (m.access==="write" && host.writable))
          .map(m=>m.name).filter(name=>!name.startsWith("plugin.data.") && !name.startsWith("host.") &&
            !name.startsWith("kax-plugin-bridge.")).map(name=>({name,contributionId,context}));
      });
      const frame={origin:host.origin,context:host.context,rosterMachine:machine,pluginId,contributionId:c.id,
        version:row.manifest.version,permissions:row.manifest.permissions,entry,anchors,methods};
      return [{...base,frame}];
    });
  }).sort((a,b)=>a.installedAt===b.installedAt?(a.id<b.id?-1:a.id>b.id?1:0):a.installedAt<b.installedAt?-1:1);
}
