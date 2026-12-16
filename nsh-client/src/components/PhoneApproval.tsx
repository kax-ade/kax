import { Clipboard, computed, Image, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { SigninCatalog } from "../locale";
import { encodeQr, qrSvgPath } from "../../../packages/client/src/lib/qrcode";

export interface ApprovalRequest {
  userCode:string;
  verificationUrl:string;
  interval:number;
  expiresAt:number;
  keyFingerprint:string;
}

const subtle="text-xs text-muted-foreground";
const action="px-2 py-1 rounded border border-border hover:bg-accent";

function qrSource(url:string) {
  try {
    const {viewBoxSize,path}=qrSvgPath(encodeQr(url));
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${path}" fill="black"/></svg>`;
    return "data:image/svg+xml;utf8,"+encodeURIComponent(svg);
  } catch { return ""; } // Long origins can exceed the QR encoder's capacity.
}

export function PhoneApproval(props:{copy:SigninCatalog;request:ApprovalRequest;retryAfter:()=>number}) {
  const qr=computed(()=>qrSource(props.request.verificationUrl));
  const code=()=>props.request.userCode.trim().toUpperCase().replace(/[\s-]+/g,"").replace(/^(.{4})(.{4})$/,"$1-$2");
  const copied=signal("");
  async function copy(which:"url"|"code") {
    try {
      const result=await Clipboard.writeText(which==="url"?props.request.verificationUrl:code());
      copied.set(result==="failed"?"":which);
    } catch { copied.set(""); }
  }
  return <View class="gap-3">
    <Text class={subtle}>{props.copy.phone.intro}</Text>
    {qr()?<Image testID="phone-qr" class="self-center w-44 h-44" src={qr()} accessibilityLabel={props.copy.phone.qrAria}/>:null}
    <View class="gap-2 p-3 rounded-md bg-muted/30 border border-border">
      <View class="flex-row items-center">
        <View class="flex-1">
          <Text class={subtle}>{props.copy.phone.codeLabel}</Text>
          <Text class="text-lg font-mono text-foreground">{code()}</Text>
        </View>
        <Button testID="phone-copy-code" class={action} onPress={()=>void copy("code")}>
          <Text class="text-xs text-foreground">{copied()==="code"?props.copy.phone.copied:props.copy.phone.copyCode}</Text>
        </Button>
      </View>
      <View class="flex-row items-center border-t border-divider pt-2">
        <Text class="flex-1 text-xs text-muted-foreground">{props.copy.phone.urlLabel}</Text>
        <Button testID="phone-copy-link" class={action} onPress={()=>void copy("url")}>
          <Text class="text-xs text-foreground">{copied()==="url"?props.copy.phone.copied:props.copy.phone.copyUrl}</Text>
        </Button>
      </View>
      <View selectable><Text class="text-xs font-mono text-muted-foreground">{props.request.verificationUrl}</Text></View>
      <View class="border-t border-divider pt-2 gap-1">
        <Text class={subtle}>{props.copy.phone.fingerprintLabel}</Text>
        <Text class="text-base font-mono text-foreground">{props.request.keyFingerprint}</Text>
        <Text class={subtle}>{props.copy.phone.fingerprintHint}</Text>
      </View>
    </View>
    <Text class={props.retryAfter()?"text-xs text-warn":subtle}>
      {props.retryAfter()?props.copy.phone.rateLimited.replace("{{seconds}}",String(props.retryAfter())):props.copy.phone.waiting}
    </Text>
  </View>;
}
