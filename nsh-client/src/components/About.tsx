import { cleanup, Clipboard, List, openUrl, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { settings } from "../../../packages/client/src/i18n/catalogs/en/settings";
import { signin } from "../../../packages/client/src/i18n/catalogs/en/signin";
import { officialKnownIssuesUrl, officialLegalUrls } from "../../../packages/client/src/platform/legalUrls";
import type { KaxStore } from "../store";
import { ReleaseNotes } from "./ReleaseNotes";

const t=settings.about;
const button="self-start px-3 py-1.5 rounded-md bg-accent hover:bg-row-selected";
type AboutProps={store:KaxStore;openExternal?:(url:string)=>Promise<boolean>};

export function AboutLinks(props:AboutProps) {
  const history=signal(false);
  const relay=props.store.officialRelay().trim();
  const urls=/^https?:\/\//i.test(relay)?officialLegalUrls(relay):null;
  const issues=urls?officialKnownIssuesUrl(relay):null;
  const failed=signal("");
  const copyStatus=signal("");
  let request=0;
  cleanup(()=>{request++;});
  async function visit(url:string) {
    const mine=++request;
    failed.set("");
    copyStatus.set("");
    try {
      if (props.openExternal?await props.openExternal(url):(await openUrl(url)).opened) return;
    } catch { /* Show the URL if the browser couldn't start. */ }
    if (mine===request) failed.set(url);
  }
  async function copy() {
    const mine=++request;
    try {
      const result=await Clipboard.writeText(failed());
      if (mine===request) copyStatus.set(result==="failed"?"Copy failed":"Copied");
    } catch {if (mine===request) copyStatus.set("Copy failed");}
  }
  const link=(id:string,label:string,url:string)=><Button testID={"about-"+id} class="py-1"
    onPress={()=>void visit(url)} onMouseUp={e=>{if (e.button==="middle") void visit(url);}}>
    <Text class="text-xs underline text-foreground">{label}</Text>
  </Button>;
  return <View class="gap-1">
    <Text class="text-xs text-muted-foreground">{t.tagline}</Text>
    <Text class="text-xs text-muted-foreground">{t.connection+" "+props.store.connectionState()+
      (props.store.relayState()==="connected"?" · relay":props.store.connectionState()==="connected"?" · direct":"")}</Text>
    <View class="flex-row items-center flex-wrap gap-3">
      <Button testID="about-history" class={button} onPress={()=>history.set(true)}>
        <Text class="text-xs text-foreground">{t.whatsNew}</Text>
      </Button>
      {issues?link("issues",t.knownIssues,issues):null}
    </View>
    {urls?<View class="flex-row items-center flex-wrap gap-2">
      {signin.legal.hosted.split(/(<terms>.*?<\/terms>|<privacy>.*?<\/privacy>)/).map(part=>
        part.startsWith("<terms>")?link("terms",part.slice(7,-8),urls.terms):
        part.startsWith("<privacy>")?link("privacy",part.slice(9,-10),urls.privacy):
        part?<Text class="text-xs text-muted-foreground">{part.replace("{{host}}",new URL(urls.terms).host)}</Text>:null)}
    </View>:null}
    {failed()?<View class="gap-1">
      <Text class="text-xs text-destructive">{signin.legal.openFailed.replace("{{url}}",failed())}</Text>
      <Button testID="about-copy-url" class={button} onPress={()=>void copy()}>
        <Text class="text-xs text-foreground">{copyStatus()||"Copy URL"}</Text>
      </Button>
    </View>:null}
    {history()?<ReleaseNotes store={props.store} close={()=>history.set(false)}/>:null}
  </View>;
}

export function Notices(props:{store:KaxStore}) {
  const status=signal<"hidden"|"loading"|"shown"|"failed">("hidden");
  const chunks=signal<string[]>([]);
  const expanded=()=>status()==="shown"||status()==="loading";
  let request=0;
  cleanup(()=>{request++;});
  async function toggle() {
    const mine=++request;
    chunks.set([]);
    if (expanded()) {status.set("hidden");return;}
    status.set("loading");
    try {
      const text=await props.store.thirdPartyNotices();
      if (mine!==request) return;
      // Virtualize the bundled licences, keeping original line boundaries.
      const lines=text.split(/\r?\n/);
      const parts:string[]=[];
      for(let i=0;i<lines.length;i+=32) parts.push(lines.slice(i,i+32).join("\n"));
      chunks.set(parts);
      status.set("shown");
    } catch { if (mine===request) status.set("failed"); }
  }
  return <View class="gap-2">
    <Text class="text-xs text-muted-foreground">{t.trademark}</Text>
    <View class="flex-row flex-wrap items-center gap-2">
      <Text class="text-xs text-muted-foreground">{t.license}</Text>
      <Button testID="about-notices" class={button} accessibilityState={{expanded:expanded()}} onPress={()=>void toggle()}>
        <Text class="text-xs text-foreground">{expanded()?t.hideNotices:t.showNotices}</Text>
      </Button>
    </View>
    {status()==="loading"?<Text class="text-xs text-muted-foreground">{t.noticesLoading}</Text>:null}
    {status()==="failed"?<Text class="text-xs text-destructive">{t.noticesFailed}</Text>:null}
    {status()==="shown"?<List class="h-72 rounded-md bg-muted" contentClass="p-3"
      accessibilityLabel={t.noticesAria} focusable each={chunks()} keyExtractor={(_,i)=>String(i)}>
      {part=><Text class="text-xs text-foreground">{part()}</Text>}
    </List>:null}
  </View>;
}
