import { cleanup, Image, openUrl, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Switch } from "nsh/base";
import { Input } from "../ui/Input";
import { FEEDBACK_TEXT_LIMIT, feedbackJson, feedbackText, type FeedbackPicture } from "../../../packages/client/src/diagnostics/feedbackReport";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import type { KaxStore } from "../store";
import { reportSnapshot, type Log } from "./CopyDiagnostics";

const t=settings.feedback;
const issue="https://github.com/kax-ade/kax/issues/new";
const button="h-8 rounded-md px-3 bg-accent hover:bg-row-selected justify-center disabled:opacity-40";
const label="text-xs text-foreground";
const input="px-2 py-1 border border-border rounded-md text-xs text-foreground bg-background";

export function Feedback(props:{store:KaxStore;version:string}) {
  const open=signal(false);
  return <View>
    <Button testID="feedback-open" class={button+" self-start"} onPress={()=>open.set(true)}>
      <Text class={label}>{t.title}</Text>
    </Button>
    {open()?<Report store={props.store} version={props.version} close={()=>open.set(false)}/>:null}
  </View>;
}

function Report(props:{store:KaxStore;version:string;close:()=>void}) {
  const store=props.store;
  const title=signal("");
  const description=signal("");
  const include=signal(false);
  const log=signal<Log|null>(null);
  const picture=signal<FeedbackPicture|null>(null);
  const reading=signal(false);
  const choosing=signal(false);
  const preview=signal("");
  const busy=signal(false);
  const message=signal("");
  const error=signal("");
  let live=true;
  let pick=0;
  let read=0;
  cleanup(()=>{live=false;read++;pick++;});
  const edit=()=>{preview.set("");message.set("");error.set("");};
  const close=()=>{if (!busy()) props.close();};
  async function diagnostics(checked:boolean) {
    const ticket=++read;
    edit();
    include.set(checked);
    reading.set(checked);
    log.set(null);
    if (!checked) return;
    try {
      const next=JSON.parse(await store.diagnosticsSnapshot()) as Log;
      if (ticket===read) log.set(next);
    } catch { /* The report tells the reader the log was unavailable. */ }
    finally { if (ticket===read) reading.set(false); }
  }
  async function choose() {
    const ticket=++pick;
    choosing.set(true);
    edit();
    try {
      const raw=await store.feedbackScreenshot();
      if (ticket===pick && raw) picture.set(JSON.parse(raw) as FeedbackPicture);
    } catch { if (ticket===pick) error.set(t.imageFailed); }
    finally { if (ticket===pick) choosing.set(false); }
  }
  const locked=()=>busy() || reading() || choosing();
  const ready=()=>!locked() && !!title().trim() && !!description().trim();
  function review() {
    if (!ready()) return;
    edit();
    try {
      const details=include()?reportSnapshot(store,props.version,log(),!log()):undefined;
      preview.set(feedbackText(title(),description(),details,log()?.home??store.redactionHome()));
    } catch {error.set(t.previewFailed);}
  }
  async function save() {
    if (!preview() || locked()) return;
    busy.set(true);
    message.set("");
    error.set("");
    try {
      const saved=await store.saveFeedback(feedbackJson(preview(),picture()));
      if (live) message.set(saved?t.saved:t.cancelled);
    } catch { if (live) error.set(t.saveFailed); }
    finally { if (live) busy.set(false); }
  }
  async function openIssue() {
    error.set("");
    try { if (!(await openUrl(issue)).opened) throw Error(); }
    catch { if (live) error.set(t.browserFailed.replace("{{url}}",issue)); }
  }
  return <Dialog open accessibilityLabel={t.title} backdropClass="bg-black/50"
    class="m-auto w-[640px] max-w-[95%] max-h-[90%] bg-background shadow-lg rounded-xl p-4 gap-3"
    onOpenChange={e=>{if (!e.open) close();}}>
    <Text class="text-base font-semibold text-foreground">{t.title}</Text>
    <Scroll class="shrink" contentClass="gap-2">
      <Text class="text-xs text-muted-foreground">{t.hint}</Text>
      <Text class={label}>{t.subject}</Text>
      <Input testID="feedback-subject" class={input+" h-8"} accessibilityLabel={t.subject} disabled={busy()}
        maxLength={200} value={title()} onChange={e=>{edit();title.set(e.value);}}/>
      <Text class={label}>{t.description}</Text>
      <Input testID="feedback-description" class={input+" h-24"} accessibilityLabel={t.description} disabled={busy()}
        multiline maxLength={FEEDBACK_TEXT_LIMIT} value={description()} onChange={e=>{edit();description.set(e.value);}}/>
      <View class="flex-row items-center gap-2">
        <Switch testID="feedback-diagnostics" checked={include()} disabled={busy()} accessibilityLabel={t.diagnostics}
          class="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5" thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
          onChange={e=>void diagnostics(e.checked)}/>
        <Text class={label}>{t.diagnostics}</Text>
      </View>
      <View class="flex-row flex-wrap gap-2">
        <Button testID="feedback-picture" disabled={busy()||choosing()} class={button} onPress={()=>void choose()}>
          <Text class={label}>{choosing()?t.imageLoading:t.picture}</Text>
        </Button>
        {picture()||choosing()?<Button testID="feedback-remove" class={button} disabled={busy()}
          onPress={()=>{pick++;edit();picture.set(null);choosing.set(false);}}>
          <Text class={label}>{t.removePicture}</Text>
        </Button>:null}
      </View>
      <Text class="text-xs text-muted-foreground">{t.pictureHint}</Text>
      {picture()?<Image class="w-full h-48 object-contain" src={picture()!.dataUrl} accessibilityLabel={t.picturePreview}/>:null}
      <Button testID="feedback-review" class={button+" self-start"} disabled={!ready()} onPress={review}>
        <Text class={label}>{t.review}</Text>
      </Button>
      {preview()?<View testID="feedback-preview" class="gap-1">
        <Text class={label}>{t.preview}</Text>
        <View selectable><Text class="text-xs font-mono text-foreground bg-muted p-2 rounded">{preview()}</Text></View>
      </View>:null}
    </Scroll>
    {message()?<Text class="text-xs text-muted-foreground" accessibilityLiveRegion="polite">{message()}</Text>:null}
    {error()?<Text role="alert" class="text-xs text-destructive">{error()}</Text>:null}
    <View class="flex-row flex-wrap justify-end gap-2">
      <Button testID="feedback-close" class={button} disabled={busy()} onPress={close}><Text class={label}>{t.close}</Text></Button>
      <Button class={button} disabled={busy()} onPress={()=>void openIssue()}><Text class={label}>{t.openIssue}</Text></Button>
      <Button testID="feedback-save" class="h-8 justify-center rounded-md px-3 bg-primary disabled:opacity-40"
        disabled={locked() || !preview()} onPress={()=>void save()}>
        <Text class="text-xs text-primary-foreground">{busy()?t.saving:t.save}</Text>
      </Button>
    </View>
  </Dialog>;
}
