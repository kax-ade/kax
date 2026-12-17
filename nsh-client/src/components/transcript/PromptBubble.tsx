import { Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { misc } from "../../../../packages/client/src/i18n/catalogs/en/misc";
import type { KaxStore } from "../../store";
import type { TranscriptEntry } from "../../types";
import type { KaxSentPayload } from "../../../../packages/client/src/components/transcript/convert";
import { Icon } from "../../ui/icons";
import { MentionedText } from "./MentionedText";
import { ReplyMarkdown } from "./ReplyMarkdown";

// Virtual rows can remount on the next event. An entry is stable across
// updates, while its sequence number is shared by unrelated chats.
const disclosure=()=>signal(false);
const choices=new WeakMap<TranscriptEntry,ReturnType<typeof disclosure>>();
function choice(entry:TranscriptEntry) {
  const state=choices.get(entry)??disclosure();
  choices.set(entry,state);
  return state;
}

export function SentInput(props:{store:KaxStore;turn:object;id:string;sent:KaxSentPayload}) {
  const open=props.store.sentDisclosure(props.turn);
  const label=()=>{
    const chars=props.sent.injected.reduce((n,span)=>n+(Number.isSafeInteger(span?.chars) && span.chars>0?span.chars:0),0);
    return "full input sent to the model"+(chars>0?" (+"+chars.toLocaleString()+" injected chars)":"");
  };
  return <View class="max-w-[85%] self-end gap-1">
    <Button class="flex-row items-center gap-1" testID={"sent-input-"+props.id} accessibilityLabel={label()}
      accessibilityState={{expanded:open()}} onPress={()=>open.set(!open())}>
      <Text class="text-xs text-muted-foreground">{open()?"▾":"▸"}</Text>
      <Text class="text-xs text-muted-foreground shrink">{label()}</Text>
    </Button>
    {open()?<Scroll class="max-h-64"><View selectable>
      <Text class="text-xs text-muted-foreground font-mono">{props.sent.fullText}</Text>
    </View></Scroll>:null}
  </View>;
}

export function CommandResult(props:{entry:TranscriptEntry}) {
  const open=choice(props.entry);
  return <View class="max-w-full rounded border border-border p-2 gap-2">
    <Button class="flex-row gap-1 items-center self-start" testID={"command-result-"+props.entry.id}
      accessibilityState={{expanded:open()}} onPress={()=>open.set(!open())}>
      <Icon name={open()?"chevronDown":"chevronRight"} size={14}/>
      <Text class="text-xs text-muted-foreground">{misc.replyCommand.result}</Text>
    </Button>
    {open()?<Scroll class="max-h-64"><View selectable>
      <Text class="text-xs font-mono text-muted-foreground">{props.entry.text}</Text>
    </View></Scroll>:null}
  </View>;
}

export function PromptBubble(props:{store:KaxStore;entry:TranscriptEntry;text:string;mine:boolean}) {
  const expanded=choice(props.entry),overflow=signal(false);
  const held=()=>!!props.entry.mentions?.length;
  const filled=()=>props.mine && !held();
  const ink=()=>filled()?"text-primary-foreground":"text-foreground";
  // Measure the unclipped child so wrapping and late media can change the
  // disclosure without truncating Markdown or changing mention offsets.
  const cap=20*22;
  return <View class={"max-w-[85%] px-3.5 py-2 rounded-lg rounded-tr-sm "+(filled()?"bg-primary":"bg-primary/25")}>
    <View testID={"prompt-body-"+props.entry.id} class="overflow-hidden" style={expanded()?{}:{maxHeight:cap}}>
      <View class="shrink-0" selectable={held()} onLayout={e=>overflow.set(e.bounds.size.height>cap)}
        onFocusIn={()=>{if (overflow()) expanded.set(true);}}>
        {held()?<MentionedText store={props.store} entry={props.entry}/>:
          <ReplyMarkdown store={props.store} text={props.text} entry={props.entry} promptInk={ink()}/>}
      </View>
    </View>
    {overflow()?<Button testID={"prompt-toggle-"+props.entry.id}
      class="mt-2 self-start flex-row items-center gap-1" accessibilityState={{expanded:expanded()}}
      onPress={()=>expanded.set(!expanded())}>
      <Text class={"text-xs font-medium "+ink()}>{expanded()?session.transcript.showLess:session.transcript.showMore}</Text>
      <Icon name={expanded()?"chevronUp":"chevronDown"} size={14} tone={filled()?"primaryFg":"foreground"}/>
    </Button>:null}
  </View>;
}
