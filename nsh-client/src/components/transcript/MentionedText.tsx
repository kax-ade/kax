import { Text, View } from "nsh";
import { Button, Popover, Tooltip } from "nsh/base";
import { segmentMessage, type MentionResolution } from "../../../../packages/client/src/components/transcript/mentions";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import type { TranscriptEntry } from "../../types";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import { MessageProfile } from "../ViewerCard";

function Mention(props:{store:KaxStore;mention:MentionResolution;text:string}) {
  const t = session.mentions;
  const m = props.mention;
  const title = (m.state==="foreign"?t.foreignTitle:m.state==="departed"?t.departedTitle:t.linkedTitle)
    .replace("{{name}}",()=>m.display);
  return <Popover placement="bottom" margin={8} offset={5} align="end"
    popupClass="w-64 rounded-lg bg-popover shadow-md border border-border p-3 gap-2"
    trigger={<Button testID={"mention-"+m.state+"-"+m.userId} accessibilityLabel={title}
      tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{title}</Text></Tooltip>}>
      <Text class={"text-sm font-medium underline "+(m.state==="linked"?"text-primary-ink":"text-muted-foreground")}>{props.text}</Text>
    </Button>}>
    <MessageProfile store={props.store} userId={m.userId} fallback={m.display} label={title} foreign={m.state==="foreign"}/>
  </Popover>;
}

export function MentionedText(props:{store:KaxStore;entry:TranscriptEntry}) {
  return <View class="flex-row flex-wrap items-center">
    {segmentMessage(props.entry.text,props.entry.mentions,props.store.people()).map(part=>
      part.kind==="text"?<Text class="text-sm text-foreground">{part.text}</Text>:
        <Mention store={props.store} mention={part.resolution} text={part.text}/>)}
  </View>;
}
