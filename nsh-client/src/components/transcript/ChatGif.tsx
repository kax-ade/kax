import { cleanup, effect, Image, reduceMotion, signal, Text, untracked, View, windowSize, type ViewRef } from "nsh";
import { Button, Slider } from "nsh/base";
import { LocalDaemon } from "kax-native";
import { GifCompositor, isGif, nextFrame, parseGif, playable } from "../../../../packages/client/src/components/chatImages/gif";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";

const labels = session.images;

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
  source:NonNullable<ReturnType<typeof gifSource>>;
  id:string;
  name:string;
  open:()=>void;
  fallback:()=>void;
}) {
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
  return <View class="w-[152px] h-[112px] rounded-md overflow-hidden bg-muted"
    ref={v=>{if(host===v)return;host=v;clearTimeout(observer);if(v)void observe(v);}}>
    <Button class="flex-1 w-full" testID={"image-"+props.id} accessibilityLabel={labels.openLarger} onPress={props.open}>
      {src()?<Image src={src()} class="w-full h-full object-contain" accessibilityLabel={props.name}
        onLoad={()=>{if(previous) URL.revokeObjectURL(previous);previous="";}}
        onError={props.fallback}/>:null}
    </Button>
    <View class="bg-background px-1">
      <Slider testID={"gif-seek-"+props.id} class="w-full px-2" min={0} max={count-1} step={1}
        trackClass="h-4 justify-center" indicatorClass="h-1 rounded bg-border"
        rangeClass="rounded bg-primary" thumbClass="size-3 rounded-full bg-background border-2 border-primary"
        accessibilityLabel={labels.seek+" · "+labels.gifPosition.replace("{{frame}}",String(frame()+1)).replace("{{count}}",String(count))}
        value={frame()} onChange={e=>{if(typeof e.value==="number") frame.set(e.value);}}/>
      <View class="flex-row items-center justify-between">
        <Button testID={"gif-toggle-"+props.id} class="p-1 hover:bg-accent rounded" onPress={toggle}>
          <Text class="text-xs text-foreground">{playing()?labels.pause:labels.play}</Text>
        </Button>
        <Text class="text-xs text-muted-foreground">{frame()+1}/{count}</Text>
        <Button testID={"gif-loop-"+props.id} role="checkbox" accessibilityState={{checked:loop()}}
          class={loop()?"p-1 bg-primary rounded":"p-1 hover:bg-accent rounded"} onPress={()=>loop.update(v=>!v)}>
          <Text class={loop()?"text-xs text-primary-foreground":"text-xs text-foreground"}>{labels.loop}</Text>
        </Button>
      </View>
    </View>
  </View>;
}
