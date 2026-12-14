import { Scroll, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { session } from "../../../packages/client/src/i18n/catalogs/en/session";
import { BULK_DONE_THRESHOLDS } from "../../../packages/client/src/components/bulkDoneRules";
import { activityTime, chatTitle } from "../sessionView";
import type { KaxStore } from "../store";
import { Icon } from "../ui/icons";
import { formatRelativeTime } from "../ui/tokens";

const l=session.bulkDone;
const countText=(label:"previewCount"|"confirm"|"undoBanner",count:number)=>
  l[`${label}_${count===1?"one":"other"}`].replace("{{count}}",String(count));

export function BulkDone(props:{store:KaxStore}) {
  const store=props.store;
  const f=store.filing;
  const count=()=>f.preview().length;
  const prompt=()=>!f.days() ? l.choosePrompt :
    (count()?countText("previewCount",count()):l.noneMatching).replace("{{days}}",String(f.days()));
  const banner="mx-1 mb-1 flex-row items-center gap-1.5 rounded-md border border-border bg-accent px-2 py-1.5";
  const dismiss=(action:()=>void,id:string)=><Button accessibilityLabel={l.dismiss} testID={id} onPress={action}
    class="w-5 h-5 items-center justify-center rounded hover:bg-background"><Icon name="x" size={13}/></Button>;
  return <View>
    {f.error()?<View class={banner}>
      <Text class="flex-1 text-xs text-destructive">{f.error()}</Text>
      {dismiss(()=>f.error.set(""),"filing-error-dismiss")}
    </View>:null}
    {f.undoCount()?<View class={banner} testID="bulk-done-undo-banner">
      <Text class="flex-1 text-xs text-foreground">{countText("undoBanner",f.undoCount())}</Text>
      <Button testID="bulk-done-undo" class="rounded px-1.5 py-0.5 hover:bg-background disabled:opacity-50"
        disabled={f.outstanding()} onPress={f.undo}><Text class="text-xs text-foreground font-medium">{l.undo}</Text></Button>
      {dismiss(f.dismiss,"bulk-done-undo-dismiss")}
    </View>:null}
    {f.visible()?<Dialog open accessibilityLabel={l.title} onOpenChange={e=>{if (!e.open) f.close();}}
      backdropClass="bg-black/50" class="m-auto w-[512px] max-w-[94%] bg-background rounded-xl border border-border p-6 gap-4">
      <View class="gap-1">
        <Text class="text-lg font-semibold text-foreground">{l.title}</Text>
        <Text class="text-sm text-muted-foreground">{l.description}</Text>
      </View>
      <View class="flex-row items-center gap-2">
        <Text class="text-sm text-foreground">{l.thresholdLabel}</Text>
        {BULK_DONE_THRESHOLDS.map(d=><Button testID={"bulk-days-"+d} onPress={()=>f.days.set(d)}
          accessibilityState={{selected:f.days()===d}}
          class={"rounded-md px-3 py-1.5 border border-border "+(f.days()===d?"bg-primary":"hover:bg-accent")}>
          <Text class={"text-sm "+(f.days()===d?"text-primary-foreground":"text-foreground")}>{d===7?l.days7:l.days30}</Text>
        </Button>)}
      </View>
      <View class="gap-1.5">
        <Text testID="bulk-done-summary" class="text-xs text-muted-foreground">{prompt()}</Text>
        {count()?<Scroll accessibilityLabel={l.previewListAria} testID="bulk-done-preview"
          class="rounded-md border border-border bg-muted/30" style={{height:Math.min(240,2+30*count())}}>
          {f.preview().map(row=><View class="flex-row items-center gap-2 px-3 h-[30px]">
            <Text class="text-xs text-foreground flex-1 truncate">{chatTitle(row)}</Text>
            <Text class="text-xs text-muted-foreground">{formatRelativeTime(new Date(activityTime(store,row)).toISOString())}</Text>
          </View>)}
        </Scroll>:null}
      </View>
      <View class="flex-row justify-end gap-2">
        <Button testID="bulk-done-cancel" onPress={f.close} class="border border-border rounded-md px-3 py-2 hover:bg-accent">
          <Text class="text-sm text-foreground">{l.cancel}</Text>
        </Button>
        <Button testID="bulk-done-confirm" onPress={f.confirm} disabled={!count()}
          class="rounded-md px-3 py-2 bg-primary disabled:opacity-50">
          <Text class="text-sm text-primary-foreground">{countText("confirm",count())}</Text>
        </Button>
      </View>
    </Dialog>:null}
  </View>;
}
