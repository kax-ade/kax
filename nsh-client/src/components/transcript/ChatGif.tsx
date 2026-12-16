import { cleanup, effect, Image, reduceMotion, signal, Text, untracked, View, windowSize, type ViewRef } from "nsh";
import { Button, Slider, Tooltip } from "nsh/base";
import { LocalDaemon } from "kax-native";
import { GifCompositor, isGif, nextFrame, parseGif, playable } from "../../../../packages/client/src/components/chatImages/gif";
import { sessionCatalog } from "../../locale";
import { Icon } from "../../ui/icons";
import { TOOLTIP_CLASS } from "../../ui/tokens";
import type { KaxStore } from "../../store";

export function gifSource(url:string) {
  if (!url.startsWith("data:image/gif;base64,")) return;
  try {
    const bytes = Uint8Array.from(atob(url.slice(url.indexOf(",")+1)), c=>c.charCodeAt(0));
    if (!isGif(bytes)) return;
    const gif = parseGif(bytes);
    return playable(gif) ? {bytes,gif} : undefined;
  } catch {
    return undefined;
  }
}

export function ChatGif(props:{
  store:KaxStore;
  source:NonNullable<ReturnType<typeof gifSource>>;
  id:string;
  name:string;
  open:()=>void;
  fallback:()=>void;
}) {
  const labels=()=>sessionCatalog(props.store.settings().locale).images;
  const {bytes,gif} = props.source;
  const count = gif.frames.length;
  const compositor = new GifCompositor(bytes,gif);
  const playing = signal(!reduceMotion());
  const frame = signal(0);
  const loop = signal(gif.loops);
  const visible = signal(false);
  const src = signal("");
  const painted = signal(-1);
  let url = "";
  let previous = "";
  let live = true;
  let observer: ReturnType<typeof setTimeout> | undefined;
  let host:ViewRef | null = null;
  cleanup(()=>{
    live = false;
    clearTimeout(observer);
    compositor.trim();
    if (url) URL.revokeObjectURL(url);
    if (previous) URL.revokeObjectURL(previous);
  });
  async function observe(view:ViewRef) {
    const position = await view.measure().catch(()=>null);
    if (!live || host!==view) return;
    const screen = windowSize();
    const shown = position && position.pagePosition.y<screen.height &&
      position.pagePosition.y+position.bounds.size.height>0 &&
      position.pagePosition.x<screen.width && position.pagePosition.x+position.bounds.size.width>0;
    visible.set(!!shown);
    if (!shown) compositor.trim();
    observer = setTimeout(()=>void observe(view),350);
  }

  // The compositor and timeline are Tauri's. NSH has no putImageData:
  // expose just the current frame through a short-lived image blob.
  effect(()=>{
    if (!visible()) return;
    const target = frame();
    if (target===untracked(painted)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function paint() {
      try {
        if (!compositor.seek(target, performance.now()+8)) {
          timer = setTimeout(()=>void paint(),0);
          return;
        }
        const pixels = new Uint8Array(compositor.picture.buffer);
        const png = await LocalDaemon.gifFrame(gif.width,gif.height,pixels);
        if (cancelled || !live) return;
        if (previous) URL.revokeObjectURL(previous);
        previous = url;
        url = URL.createObjectURL(new Blob([png],{type:"image/png"}));
        src.set(url);
        painted.set(target);
      } catch {
        if (live && !cancelled) props.fallback();
      }
    }
    void paint();
    return ()=>{cancelled=true;clearTimeout(timer);};
  });
  effect(()=>{
    if (!visible() || !playing() || painted()!==frame()) return;
    const n = frame();
    const next = nextFrame(n,count,loop());
    const timer = setTimeout(()=>{
      if (next===undefined) playing.set(false);
      else frame.set(next);
    },gif.frames[n].delayMs);
    return ()=>clearTimeout(timer);
  });
  function toggle() {
    if (!playing() && frame()===count-1 && !loop()) frame.set(0);
    playing.update(value=>!value);
  }
  const openLabel=()=>labels().open.replace("{{name}}",()=>props.name);
  const playLabel=()=>playing()?labels().pause:labels().play;
  const action="size-7 items-center justify-center rounded bg-secondary hover:bg-accent";
  return <View class="relative w-[152px] h-[112px] rounded-md overflow-hidden bg-muted"
    ref={v=>{if(host===v)return;host=v;clearTimeout(observer);if(v)void observe(v);}}>
    <Button class="flex-1 w-full rounded-md border border-border overflow-hidden" testID={"image-"+props.id} accessibilityLabel={openLabel()} onPress={props.open}>
      {src()?<Image src={src()} class="w-full h-full object-contain" accessibilityLabel={props.name}
        onLoad={()=>{if(previous) URL.revokeObjectURL(previous);previous="";}}
        onError={props.fallback}/>:null}
    </Button>
    <View testID={"gif-controls-"+props.id}
      class={"absolute bottom-1 left-1 right-1 rounded-md bg-background/95 border border-border p-0.5 shadow-md flex-row items-center gap-1 transition-opacity "+
        (playing()?"opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto":"opacity-100")}>
      <Button testID={"gif-toggle-"+props.id} class={action} onPress={toggle} accessibilityLabel={playLabel()}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{playLabel()}</Text></Tooltip>}>
        {playing()?<Icon name="pause" tone="foreground"/>:<Icon name="play" tone="foreground"/>}
      </Button>
      <Slider testID={"gif-seek-"+props.id} class="flex-1 min-w-0 px-1" min={0} max={count-1} step={1}
        trackClass="h-7 justify-center" indicatorClass="h-1 rounded bg-border"
        rangeClass="rounded bg-primary" thumbClass="size-3 rounded-full bg-background border-2 border-primary"
        accessibilityLabel={labels().seek+" · "+labels().gifPosition.replace("{{frame}}",String(frame()+1)).replace("{{count}}",String(count))}
        value={frame()} onChange={e=>{if(typeof e.value==="number") frame.set(e.value);}}/>
      <Button testID={"gif-loop-"+props.id} role="checkbox" accessibilityState={{checked:loop()}} accessibilityLabel={labels().loop}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().loop}</Text></Tooltip>}
        class={loop()?"size-7 items-center justify-center rounded bg-primary":action} onPress={()=>loop.update(v=>!v)}>
        {loop()?<Icon name="repeat" tone="primaryFg"/>:<Icon name="repeat" tone="foreground"/>}
      </Button>
      <Button testID={"gif-open-"+props.id} class={action} onPress={props.open} accessibilityLabel={openLabel()}
        tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{labels().openLarger}</Text></Tooltip>}>
        <Icon name="maximize" tone="foreground"/>
      </Button>
    </View>
  </View>;
}
