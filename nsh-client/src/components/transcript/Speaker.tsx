import { Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { resolveUserTurn } from "../../../../packages/client/src/components/transcript/userTurn";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { misc } from "../../../../packages/client/src/i18n/catalogs/en/misc";
import type { KaxStore } from "../../store";
import type { TranscriptEntry } from "../../types";
import { MessageProfile } from "../ViewerCard";

const t=session.transcript;

export function speakerFor(store:KaxStore,entry:TranscriptEntry) {
  const chat=store.activeSession();
  const userId=store.viewerId() || undefined;
  const localId=store.daemonInfo()?.machineId;
  const here=!!localId && chat?.machineId.toLowerCase()===localId.toLowerCase();
  const machine=chat?.origin==="relay"?store.remoteMachines().find(m=>m.machineId===chat.machineId):undefined;
  const owner=machine?.ownerUserId;
  const ownsUnattributed=!!chat?.origin && !chat.tracked && (here || (!!owner && userId===owner));
  const name=owner && !ownsUnattributed ? machine?.ownerName || store.people().directory.get(owner)?.name : undefined;
  const turn=resolveUserTurn(entry.authorId??"",entry.title??"",{
    userId,onlyHumanIsReader:chat?.origin==="local",ownsUnattributed,ownsLocalInstallTurns:here,
    unattributedAuthor:name && owner ? {userId:owner,name} : undefined,
  });
  return {...turn,label:turn.mine?t.you:turn.name || t.unnamedSpeaker};
}

function composedBy(entry:TranscriptEntry) {
  const plugin=entry.pluginOrigin;
  if (plugin) return t.composedByPlugin.replace("{{plugin}}",()=>plugin.name??plugin.pluginId);
  switch(entry.automationOrigin) {
    case undefined:return;
    case "goal_continuation":return t.composedByGoal;
    case "loop_fire":return t.composedByLoop;
    case "plugin":return t.composedByPluginUnnamed;
    case "reply_command":return misc.replyCommand.result;
    default:return t.composedAutomatically;
  }
}

export function Speaker(props:{store:KaxStore;entry:TranscriptEntry;turn:ReturnType<typeof speakerFor>}) {
  const id=()=>props.turn.userId;
  const label=()=>session.profile.openCardAria.replace("{{name}}",()=>props.turn.label);
  const heading=()=> <Text class="text-primary-ink text-[11px] font-medium pr-1 truncate">{props.turn.label}</Text>;
  return <>
    {id()?<Popover placement="bottom" align="end" margin={8} offset={5}
      popupClass="w-64 rounded-lg bg-popover shadow-md border border-border p-3 gap-2"
      trigger={<Button class="max-w-full rounded hover:bg-row-hover" testID={"speaker-"+props.entry.id}
        accessibilityLabel={label()}>{heading()}</Button>}>
      <MessageProfile store={props.store} userId={id()} fallback={props.turn.name || props.turn.label} label={label()}/>
    </Popover>:heading()}
    {composedBy(props.entry)?<View class="flex-row items-center gap-1 flex-wrap justify-end">
      <Text class="text-xs text-muted-foreground truncate">{composedBy(props.entry)}</Text>
      {props.entry.pluginOrigin?<Text class="font-mono text-xs text-muted-foreground">{props.entry.pluginOrigin.pluginId}</Text>:null}
    </View>:null}
  </>;
}
