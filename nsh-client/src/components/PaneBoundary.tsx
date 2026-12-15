import { effect, ErrorBoundary, platform, Scroll, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { shellInfo } from "nsh/updater";
import { buildDiagnostics, redactDiagnostics } from "../../../packages/client/src/diagnostics/bundle";
import { misc } from "../../../packages/client/src/i18n/catalogs/en/misc";
import { CopyDiagnostics } from "./CopyDiagnostics";

function describe(error:unknown) {
  try {
    if (error instanceof Error) return error.message || error.name;
    return typeof error==="string"?error:JSON.stringify(error)??String(error);
  } catch { return "Unknown error"; }
}

function fallback(label:string,error:unknown,retry:()=>void,target?:()=>unknown) {
  if (target) {
    const failed=untracked(target);
    effect(()=>{if (target()!==failed) untracked(retry);});
  }
  const t=misc.errorBoundary;
  const message=redactDiagnostics(describe(error) || "Unknown error");
  const stack=error instanceof Error && error.stack?redactDiagnostics(error.stack):"";
  const detail=stack.includes(message)?stack:[message,stack].filter(Boolean).join("\n");
  console.warn(label,detail);
  const build=()=>{
    let version="dev";
    try { version=shellInfo().version || version; } catch { /* unavailable during startup */ }
    return buildDiagnostics({appVersion:version,platform:platform.os+" "+platform.version,engine:null,
      engineNote:misc.diagnostics.engineFromBoundary,relayUrls:[],transportMode:undefined,transportLog:[],
      daemonLog:null,daemonLogNote:misc.diagnostics.logUnavailable,error:{label,message:detail},now:new Date()});
  };
  return <Scroll class="flex-1 bg-background" contentClass="grow p-6 gap-3">
    <Text role="alert" accessibilityLabel={t.failedAria.replace("{{label}}",label)}
      class="text-sm font-medium text-foreground">{t.failed.replace("{{label}}",label)}</Text>
    <Text class="text-xs font-mono text-destructive">{message}</Text>
    <Button class="self-start h-8 px-3 rounded-md bg-accent justify-center" testID="pane-retry" onPress={retry}>
      <Text class="text-sm text-foreground">{t.tryAgain}</Text>
    </Button>
    <CopyDiagnostics build={build}/>
  </Scroll>;
}

export function PaneBoundary(props:{label:string;render:()=>ReturnType<typeof View>;target?:()=>unknown}) {
  return <ErrorBoundary fallback={(error,retry)=>fallback(props.label,error,retry,props.target)}>{props.render}</ErrorBoundary>;
}
