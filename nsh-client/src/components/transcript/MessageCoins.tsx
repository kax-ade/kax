import { Scroll, Text, View } from "nsh";
import { Button, Dialog, Switch } from "nsh/base";
import type { KaxStore } from "../../store";
import { Input } from "../../ui/Input";

const caption="text-xs text-muted-foreground";
const body="text-xs text-foreground";
const button="px-2 py-1 border border-border rounded-md hover:bg-accent disabled:opacity-50";
const field="px-2 h-7 text-xs text-foreground border border-input rounded-md";

export function MessageCoins(props:{store:KaxStore}) {
  const c=props.store.coins;
  const locked=()=>c.busy() || !!props.store.composerBlock();
  const receipt=()=>c.status()?.receipt;
  const summary=()=>c.status()?.mode==="message"?c.status()?.paused?" · paused":" · "+(c.status()?.allowance?.remaining??0)+" remaining":"";
  return <View class="gap-1">
    <Button testID="message-coins" class="self-start px-2 py-1 rounded hover:bg-accent" onPress={()=>{
      c.expanded.set(!c.expanded());
      if(c.expanded()) c.refresh();
    }}><Text class={body}>{"Message coins"+summary()}</Text></Button>
    {c.expanded()?<Scroll class="max-h-60 border border-border rounded-md">
      <View class="p-2 gap-2">
        <View class="flex-row gap-2 items-center">
          <Switch testID="review-coins" checked={c.selected()} disabled={locked()} accessibilityLabel="Review message coins on Send"
            class="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5"
            thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5" onChange={e=>c.selected.set(e.checked)}/>
          <Text class={body}>Review message coins on Send</Text>
        </View>
        <View class="flex-row gap-2 items-center">
          <Text class={body}>Proposed coins per message (0–200)</Text>
          <Input testID="coin-limit" accessibilityLabel="Proposed coins per message" class={field+" w-16"}
            disabled={locked()} value={c.limit()} onChange={e=>c.change(e.value)}/>
        </View>
        {c.status()?.automaticEnabled?<Text class="text-xs text-warn">Automatic spending is enabled in Settings → Account. This finite message allowance does not impose a total cap.</Text>:null}
        <Text class={caption}>Each nonzero Send needs review. Zero records the accepted words for a later grant. Attachments, mentions and terminal input use ordinary Send.</Text>
        <Text class={caption}>{c.busy()?"Waiting for native review or submission…":c.status()?.mode==="message"?
          (c.status()?.paused?"Funding paused":"Accepted message")+" · "+c.status()?.pendingDeliveries+" unresolved deliveries. Ordinary Send grants no message coins.":
          "Standing chat mode. Message mode starts with the next reviewed Send."}</Text>
        {receipt()?<View class="gap-2">
          <Text class={body}>{receipt()?.text}</Text>
          <Text class={caption}>{"Account: "+receipt()?.accountId+" · "+receipt()?.server}</Text>
          {c.status()?.proposal?<Text class={caption}>{"Spoken proposal: “"+c.status()?.proposal?.words+"” · "+c.status()?.proposal?.limit+" coins. Owner review required."}</Text>:null}
          <Text class={caption}>Exact words from this accepted message</Text>
          <Input testID="coin-words" accessibilityLabel="Exact spoken allowance words" class={field} disabled={locked()}
            value={c.words()} onChange={e=>c.words.set(e.value.slice(0,200))}/>
          <View class="flex-row flex-wrap gap-2 items-center">
            <Text class={body}>Total spoken allowance</Text>
            <Input accessibilityLabel="Total spoken allowance" class={field+" w-16"} disabled={locked()}
              value={c.spoken()} onChange={e=>c.spoken.set(e.value)}/>
            <Button testID="coin-grant" disabled={locked() || !c.words() || !c.valid(c.spoken()) || !!c.status()?.pendingDeliveries}
              class={button} onPress={c.grant}><Text class={body}>Review spoken grant</Text></Button>
            <Button testID="coin-revoke" disabled={locked()} class={button} onPress={c.revoke}><Text class={body}>Revoke message allowance</Text></Button>
          </View>
        </View>:null}
        {c.problem()?<Text role="alert" class="text-xs text-destructive">{c.problem()}</Text>:null}
        {c.retained().map(row=><View class="gap-2">
          <Text class={caption}>{row.uncertain?"Submission uncertain. Inspect this text before sending again.":"Unsent message draft."}</Text>
          <Text class={body}>{row.text}</Text>
          <View class="flex-row flex-wrap gap-2">
            {!row.uncertain?<Button testID="coin-ordinary" disabled={locked() || props.store.sending()} class={button} onPress={()=>c.forget(row,true)}>
              <Text class={body}>Send without a message grant</Text></Button>:null}
            <Button disabled={c.busy()} class={button} onPress={()=>c.forget(row)}><Text class={body}>Discard retained copy</Text></Button>
          </View>
        </View>)}
      </View>
    </Scroll>:null}
    {(() => {
      const q=c.quote();
      if(!q) return null;
      return <Dialog open accessibilityLabel="Review message coins" backdropClass="bg-black/50"
        class="m-auto w-[520px] max-w-[95%] max-h-[90%] bg-background border border-border rounded-xl p-5 gap-3"
        onOpenChange={e=>{if(!e.open)c.cancel(q);}}>
        <Text class="text-base font-semibold text-foreground">{(q.kind==="spoken"?"Set the accepted message's total allowance":"Send this message with an allowance")+": "+q.limit+" Gear Zero coins"}</Text>
        <Scroll class="shrink max-h-80"><View class="gap-2">
          <Text class={caption}>Gear Zero Assets · kax.gear-zero-assets</Text>
          <Text class={body}>{"Machine: "+q.machineId+"\nChat: "+q.sessionId+"\nProject: "+q.project+"\nAccount: "+q.accountId+"\nEnvironment: "+q.server+"\nSpent: "+q.spent+"; held: "+q.held+"; remaining: "+q.remaining+"\nBalance read: "+q.coins+" coins"}</Text>
          <Text class={caption}>Exact message:</Text>
          <Text class={body}>{q.text}</Text>
          {q.words?<Text class={body}>{"Exact quoted words: "+q.words}</Text>:null}
          <Text class={caption}>This replaces the same message's finite total. New accepted input pauses prior funding. Queued input is not accepted. Uncertain submissions are never automatically retried.</Text>
        </View></Scroll>
        <View class="flex-row justify-end gap-2">
          <Button class={button} onPress={()=>c.cancel(q)}><Text class={body}>Don't allow</Text></Button>
          <Button testID="coin-approve" class={button} disabled={!!props.store.composerBlock()} onPress={()=>c.approve(q)}>
            <Text class={body}>Allow once</Text>
          </Button>
        </View>
      </Dialog>;
    })()}
  </View>;
}
