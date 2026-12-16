import { cleanup, effect, signal, Text, Video, View } from "nsh";
import { Button, Tooltip, type TextViewBlock, type TextViewImage } from "nsh/base";
import { VideoPreview } from "kax-native";
import { chatImagePath, videoMimeType } from "../../../../packages/client/src/components/markdown/images";
import { baseName } from "../../../../packages/client/src/components/transcript/turnImages";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import { FileActions } from "./FileActions";
import { ImageStrip } from "./ToolImages";

type VideoIssue="videoUnavailable"|"timedOut"|"videoFailed"|"tooLarge"|"videoDenied"|"videoMissing"|"unplayable";

export const IMAGE_ROW="kax-image-row";

// Match remarkImageRows after parsing: a link or even one word ends a
// run. List items and quotes have independent runs. Keep the parsed
// nodes out of the custom block's attributes (a path can contain anything).
export function imageRows(blocks:TextViewBlock[]) {
  const rows:TextViewImage[][]=[];
  function group(input:TextViewBlock[]):TextViewBlock[] {
    const result:TextViewBlock[]=[];
    let pending:TextViewImage[]=[];
    let first:TextViewBlock|undefined;
    function flush() {
      if (!first) return;
      if (pending.length===1) result.push(first);
      else result.push({type:"custom",name:IMAGE_ROW,attributes:{row:String(rows.push(pending)-1)}});
      pending=[];
      first=undefined;
    }
    for (const block of input) {
      if (block.type==="paragraph") {
        const images=block.content.filter(node=>node.type==="image");
        if (images.length && block.content.every(node=>node.type==="image" || node.type==="break" ||
          (node.type==="text" && !node.text.trim()))) {
          first??=block;
          pending.push(...images);
          continue;
        }
      }
      flush();
      if (block.type==="list") result.push({...block,items:block.items.map(item=>({...item,children:group(item.children)}))});
      else if (block.type==="details" || block.type==="blockquote") result.push({...block,children:group(block.children)});
      else result.push(block);
    }
    flush();
    return result;
  }
  return {blocks:group(blocks),rows};
}

export function ChatMediaRow(props:{store:KaxStore;items:TextViewImage[];index:number}) {
  const store=props.store;
  const items=props.items.map(image=>{
    const path=chatImagePath(image.src);
    if (path && store.activeSession()?.origin && !videoMimeType(path)) {
      return {kind:"file" as const,key:path,path,name:baseName(path),alt:image.alt};
    }
    return {kind:"other" as const,render:()=>embeddedMedia(store,image,true)};
  });
  return <ImageStrip store={store} id={"row-"+props.index} images={items} size="row"
    label={sessionCatalog(store.settings().locale).images.rowLabel}/>;
}

export function embeddedMedia(store: KaxStore, {src,alt}: {src:string;alt?:string},row=false) {
  const path = chatImagePath(src);
  if (!path || !store.activeSession()?.origin) {
    if (/^https?:\/\//i.test(src)) {
      return <Button class="rounded hover:bg-accent" onPress={() => store.openLinkInReference(src)}
        tooltip={<Tooltip><Text class="text-xs text-popover-foreground">{src}</Text></Tooltip>}>
        <Text class="text-sm text-primary-ink underline">{alt?.trim() || src}</Text>
      </Button>;
    }
    return <Text class="text-muted-foreground text-sm">{alt?.trim() || src}</Text>;
  }
  if (videoMimeType(path)) return <ChatVideo store={store} path={path} alt={alt} row={row}/>;
  const name = baseName(path);
  return <ImageStrip store={store} id={"inline-"+path} label={alt?.trim() || name} size="inline"
    images={[{kind:"file",key:path,path,name,alt}]}/>;
}

export function ChatVideo(props:{store:KaxStore;path:string;alt?:string;quiet?:boolean;row?:boolean}) {
  const store = props.store;
  const path = props.path;
  const chat = store.activeSession();
  const machine = chat?.machineId ?? "";
  const origin = chat?.origin;
  const context = origin && store.pluginContext(origin);
  const source = signal("");
  const t=()=>sessionCatalog(store.settings().locale).images;
  const issue=signal<VideoIssue|undefined>(undefined);
  const failure=()=>{
    const key=issue();
    return key?t()[key].replace("{{machine}}",()=>machine):"";
  };
  const retryable=()=>issue()==="videoUnavailable" || issue()==="timedOut" || issue()==="videoFailed";
  const loop = signal(false);
  let preview: VideoPreview | undefined;
  function current() {
    const now = store.activeSession();
    return origin && now?.origin === origin && now.sessionId === chat?.sessionId &&
      now.machineId === machine && now.cwd === chat?.cwd && store.pluginContext(origin) === context;
  }
  function release() {
    preview?.close();
    preview = undefined;
  }
  cleanup(release);
  function fail(key:VideoIssue) {
    source.set("");
    release();
    issue.set(key);
  }
  async function load() {
    if (!current()) return fail("videoUnavailable");
    release();
    issue.set(undefined);
    const request = new VideoPreview();
    preview = request;
    try {
      const payload = await store.readChatImage(path);
      if (request !== preview) return;
      if (!current()) return fail("videoUnavailable");
      const url = await request.prepare(payload, path.split(".").pop()!.toLowerCase());
      if (request !== preview) return;
      if (!current()) return fail("videoUnavailable");
      source.set(url);
    } catch (error) {
      if (request !== preview) return;
      const detail = String(error);
      fail(/too large|invalid preview size/i.test(detail) ? "tooLarge" :
        /timed out/i.test(detail) ? "timedOut" :
        /permission|denied|EACCES/i.test(detail) ? "videoDenied" :
        /not found|ENOENT/i.test(detail) ? "videoMissing" :
        detail.includes(session.images.unavailable) ? "videoUnavailable" : "videoFailed");
    }
  }
  void load();
  effect(() => {
    if (!current()) fail("videoUnavailable");
  });
  const label = ()=>t().video.replace("{{name}}", () => props.alt?.trim() || baseName(path));
  const compact = () => props.quiet && !!failure();
  return <View class={compact() ? "max-w-full" : (props.row?"flex-1 min-w-44 max-w-96 h-44 ":"w-[420px] max-w-full h-[240px] ")+"group relative items-center justify-center rounded-md overflow-hidden bg-muted border border-border"}>
    {source() && current() ? <>
      <Video testID={"video-"+path} class="w-full h-full bg-black" accessibilityLabel={label()}
        src={source()} controls paused repeat={loop()} onError={() => fail("unplayable")}/>
      <View class="absolute left-1 top-1"><FileActions store={store} file={path} id={"video-"+path}/></View>
      <Button role="checkbox" accessibilityState={{checked:loop()}} accessibilityLabel={t().loop}
        class={"absolute right-1 top-1 rounded-md border border-border px-2 py-1 "+
          (loop()?"bg-primary":"bg-background opacity-0 group-hover:opacity-100 group-focus-within:opacity-100")}
        testID={"loop-video-"+path} onPress={() => loop.update(on => !on)}>
        <Text testID={loop()?"looping-"+path:undefined} class={loop()?"text-xs text-primary-foreground":"text-xs text-foreground"}>{t().loop}</Text>
      </Button>
    </> : <View class={compact()?"flex-row items-center gap-1":"items-center gap-1"}>
      <Text class={compact()?"text-xs text-muted-foreground max-w-32 truncate":"text-sm text-foreground"}>{baseName(path)}</Text>
      <Text class="text-xs text-muted-foreground">{current() ? failure() || t().loadingVideo : t().videoUnavailable}</Text>
      {current() && retryable() ?
        <Button testID={"retry-video-"+path} class="px-2 py-1 rounded hover:bg-accent" onPress={() => void load()}>
          <Text class="text-xs text-foreground underline">{t().retry}</Text>
        </Button> : null}
    </View>}
  </View>;
}
