import { Text, View } from "nsh";
import { Button, Progress } from "nsh/base";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import { describeEstimate, etaMessage } from "../../../packages/client/src/platform/updateProgress";
import { formatBytes } from "../../../packages/client/src/components/project/idleWorktrees";
import type { createUpdates } from "../updates";

type Updates=ReturnType<typeof createUpdates>;
const t=connection.appUpdate;

function progress(u:Updates) {
  const d=describeEstimate(u.estimate());
  const size=(d.total===null?t.progressOfUnknown:t.progressOf.replace("{{total}}",formatBytes(d.total)))
    .replace("{{downloaded}}",formatBytes(d.downloaded));
  const speed=d.bytesPerSecond===null?t.speedUnknown:t.speed.replace("{{speed}}",formatBytes(d.bytesPerSecond));
  const eta=d.secondsLeft===null?null:etaMessage(d.secondsLeft);
  let left:string=eta?t[eta.key]:t.etaUnknown;
  if(eta) for(const [key,value] of Object.entries(eta.params)) left=left.replace("{{"+key+"}}",String(value));
  return [d.fraction===null?t.downloading:Math.round(d.fraction*100)+"%",size,speed,left].join(" · ");
}

export function AppUpdateNotice(props:{updates:Updates;settings?:boolean}) {
  const u=props.updates;
  const fraction=()=>describeEstimate(u.estimate()).fraction;
  const button=(label:string,press:()=>void,disabled=false)=><Button onPress={press} disabled={disabled}
    class="h-7 px-2 rounded-md border border-border justify-center hover:bg-row-hover disabled:opacity-40">
    <Text class="text-xs text-foreground">{label}</Text>
  </Button>;
  return <View>
    {(props.settings?!!u.release():u.visible())?<View class="m-2 p-2 gap-1.5 rounded-md bg-accent">
      {u.release()?<View class="gap-1.5">
        <Text role="header" class="text-xs font-medium text-foreground">{u.release()!.canInstall?
          t.title.replace("{{version}}",()=>u.release()!.version):"KAX "+u.release()!.version+" is available to download"}</Text>
        <Text class="text-xs text-muted-foreground">{t.body}</Text>
        {u.phase()==="downloading"?<View class="gap-1">
          <Progress accessibilityLabel={t.downloadingAria} value={(fraction()??0)*100} indeterminate={fraction()===null}
            trackClass="h-1.5 rounded-full bg-muted" indicatorClass={fraction()===null?"h-full w-1/3 rounded-full bg-primary animate-pulse":"h-full rounded-full bg-primary"}/>
          <Text class="text-xs text-foreground">{progress(u)}</Text>
        </View>:null}
        {u.phase()==="cancelled"?<Text class="text-xs text-muted-foreground">{t.cancelled}</Text>:null}
        {u.phase()==="failed"?<Text class="text-xs text-destructive">{t.failed.replace("{{reason}}",u.installError)}</Text>:null}
        {u.manualFailure()?<Text class="text-xs text-destructive">{t.manualFailed.replace("{{url}}",u.manualFailure)}</Text>:null}
        <View class="flex-row flex-wrap gap-2">
          {u.phase()==="downloading"?button(t.cancel,u.cancel):u.release()?.canInstall?
            button(u.phase()==="installing"?t.installing:u.phase()==="failed"?t.retry:t.install,()=>void u.install(),u.busy()):null}
          {!u.auto() && u.release()?.canInstall && !u.busy()?button(t.always,()=>void u.install(true)):null}
          {!props.settings && !u.installing()?button(t.dismiss,u.dismiss):null}
          {u.phase()!=="installing"?button(t.manual,()=>void u.manual()):null}
        </View>
      </View>:<View class="flex-row items-start gap-2">
        <Text class="flex-1 text-xs text-muted-foreground" role="alert">{t.checkFailed.replace("{{reason}}",u.failure)}</Text>
        {button(t.checkFailedDismiss,u.dismiss)}
      </View>}
    </View>:null}
  </View>;
}
