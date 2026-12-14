import { cleanup, effect, signal, Text, Video, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { VideoPreview } from "kax-native";
import { chatImagePath, videoMimeType } from "../../../../packages/client/src/components/markdown/images";
import { baseName } from "../../../../packages/client/src/components/transcript/turnImages";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import type { KaxStore } from "../../store";
import { FileActions } from "./FileActions";
import { ImageStrip } from "./ToolImages";

const t = session.images;

export function embeddedMedia(store: KaxStore, {src,alt}: {src:string;alt?:string}) {
  const path = chatImagePath(src);
  if (!path || !store.activeSession()?.origin) {
    if (/^https?:\/\//i.test(src)) {
      return <Button class="rounded hover:bg-accent" onPress={() => store.openLinkInReference(src)}
        tooltip={<Tooltip><Text class="text-xs text-popover-foreground">{src}</Text></Tooltip>}>
        <Text class="text-sm text-primary-ink underline">{alt || src}</Text>
      </Button>;
    }
    return <Text class="text-muted-foreground text-sm">{alt || src}</Text>;
  }
  if (videoMimeType(path)) return <ChatVideo store={store} path={path} alt={alt}/>;
  const name = baseName(path);
  return <ImageStrip store={store} id={"inline-"+path} label={alt || name}
    images={[{kind:"file",key:path,path,name}]}/>;
}

export function ChatVideo(props:{store:KaxStore;path:string;alt?:string;quiet?:boolean}) {
  const store = props.store;
  const path = props.path;
  const chat = store.activeSession();
  const machine = chat?.machineId ?? "";
  const origin = chat?.origin;
  const context = origin && store.pluginContext(origin);
  const source = signal("");
  const failure = signal("");
  const retryable = signal(false);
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
  function fail(label:string) {
    source.set("");
    release();
    retryable.set(label === t.videoUnavailable || label === t.timedOut || label === t.videoFailed);
    failure.set(label.replace("{{machine}}", () => machine));
  }
  async function load() {
    if (!current()) return fail(t.videoUnavailable);
    release();
    retryable.set(false);
    failure.set("");
    const request = new VideoPreview();
    preview = request;
    try {
      const payload = await store.readChatImage(path);
      if (request !== preview) return;
      if (!current()) return fail(t.videoUnavailable);
      const url = await request.prepare(payload, path.split(".").pop()!.toLowerCase());
      if (request !== preview) return;
      if (!current()) return fail(t.videoUnavailable);
      source.set(url);
    } catch (error) {
      if (request !== preview) return;
      const detail = String(error);
      fail(/too large|invalid preview size/i.test(detail) ? t.tooLarge :
        /timed out/i.test(detail) ? t.timedOut :
        /permission|denied|EACCES/i.test(detail) ? t.videoDenied :
        /not found|ENOENT/i.test(detail) ? t.videoMissing :
        detail.includes(t.unavailable) ? t.videoUnavailable : t.videoFailed);
    }
  }
  void load();
  effect(() => {
    if (!current()) fail(t.videoUnavailable);
  });
  const label = t.video.replace("{{name}}", () => props.alt || baseName(path));
  const compact = () => props.quiet && !!failure();
  return <View class={compact() ? "max-w-full" : "group relative w-[420px] max-w-full h-[240px] items-center justify-center rounded-md overflow-hidden bg-muted border border-border"}>
    {source() && current() ? <>
      <Video testID={"video-"+path} class="w-full h-full bg-black" accessibilityLabel={label}
        src={source()} controls paused repeat={loop()} onError={() => fail(t.unplayable)}/>
      <View class="absolute left-1 top-1"><FileActions store={store} file={path} id={"video-"+path}/></View>
      <Button role="checkbox" accessibilityState={{checked:loop()}} accessibilityLabel={t.loop}
        class={"absolute right-1 top-1 rounded-md border border-border px-2 py-1 "+
          (loop()?"bg-primary":"bg-background opacity-0 group-hover:opacity-100 group-focus-within:opacity-100")}
        testID={"loop-video-"+path} onPress={() => loop.update(on => !on)}>
        <Text testID={loop()?"looping-"+path:undefined} class={loop()?"text-xs text-primary-foreground":"text-xs text-foreground"}>{t.loop}</Text>
      </Button>
    </> : <View class={compact()?"flex-row items-center gap-1":"items-center gap-1"}>
      <Text class={compact()?"text-xs text-muted-foreground max-w-32 truncate":"text-sm text-foreground"}>{baseName(path)}</Text>
      <Text class="text-xs text-muted-foreground">{current() ? failure() || t.loadingVideo : t.videoUnavailable}</Text>
      {current() && retryable() ?
        <Button testID={"retry-video-"+path} class="px-2 py-1 rounded hover:bg-accent" onPress={() => void load()}>
          <Text class="text-xs text-foreground underline">{t.retry}</Text>
        </Button> : null}
    </View>}
  </View>;
}
