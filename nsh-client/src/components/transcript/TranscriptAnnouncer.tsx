import { computed, effect, signal, Text } from "nsh";
import { ANNOUNCE_QUIET_MS, announcementWords } from "../../../../packages/client/src/components/transcript/announcement";
import { sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import { speakerFor } from "./Speaker";

export function TranscriptAnnouncer(props:{store:KaxStore}) {
  const store=props.store;
  const message=signal("");
  // A tool or log appended during the quiet period must not cancel the speech.
  const last=computed(()=>store.activeTranscript().entries.findLast(entry=>
    (entry.kind==="assistant" || entry.kind==="user") && !!entry.text.trim()));
  let chat="";
  let spoken={key:"",text:""};
  effect(()=>{
    const current=store.chatKey();
    if (chat!==current) {
      chat=current;
      spoken={key:"",text:""};
      message.set("");
    }
    const entry=last();
    if (!entry) return;
    const timer=setTimeout(()=>{
      const tail={key:entry.id,text:entry.text.trim()};
      const words=announcementWords(tail,spoken);
      spoken=tail;
      if (!words) return;
      const t=sessionCatalog(store.settings().locale).transcript;
      const turn=entry.kind==="user"?speakerFor(store,entry):undefined;
      const speaker=turn?(turn.mine?t.you:turn.name || t.unnamedSpeaker):t.agentSpeaker;
      message.set(t.announcement.replace(/{{(speaker|words)}}/g,(_,part)=>part==="speaker"?speaker:words));
    },ANNOUNCE_QUIET_MS);
    return ()=>clearTimeout(timer);
  });
  return <Text testID="transcript-announcer" accessibilityLiveRegion="polite"
    style={{pointerEvents:"none"}} class="absolute w-px h-px overflow-hidden text-transparent">{message()}</Text>;
}
