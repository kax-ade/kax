import { cleanup, computed, Scroll, signal, Text, Video, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { VideoPreview } from "kax-native";
import type { LocaleSetting } from "../../../../packages/client/src/i18n/locale";
import { sessionCatalog, spawnCatalog } from "../../locale";
import { isVideo, type PendingAttachment } from "../../attachments";
import { Icon } from "../../ui/icons";

function prepare(file: PendingAttachment) {
  const preview = new VideoPreview();
  const source = signal("");
  const failed = signal(false);
  let live = true;
  function close() {
    live = false;
    preview.close();
  }
  function fail() {
    if (!live) return;
    failed.set(true);
    close();
  }
  const formats: Record<string,string> = {
    "video/webm":"webm", "video/quicktime":"mov", "video/x-matroska":"mkv", "video/x-msvideo":"avi",
    "video/ogg":"ogv", "video/mpeg":"mpeg", "video/3gpp":"3gp", "video/x-m4v":"m4v", "video/mp4":"mp4",
  };
  const extension = formats[file.type?.split(";")[0].toLowerCase() ?? ""] ?? /\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase() ?? "";
  void preview.prepare(file.payload, extension).then(path => {
    if (live) source.set(path);
  }, fail);
  return {source,failed,close,fail};
}

function videoCard(file: PendingAttachment, {source,failed,fail}: ReturnType<typeof prepare>, locale:LocaleSetting) {
  const t = sessionCatalog(locale).transcript;
  const label = t.videoPreview.replace("{{name}}", () => file.name);
  return <View class="w-[256px] max-w-full gap-1 p-1">
    {failed() ? <Text class="text-muted-foreground text-xs">{t.videoPreviewUnavailable}</Text> :
      source() ? <Video class="w-full h-[144px] rounded bg-black" accessibilityLabel={label}
        src={source()} controls paused onError={fail}/> : null}
    <Text class="text-muted-foreground text-xs">{t.videoSource.replace("{{bytes}}", String(file.bytes))
      .replace("{{name}}", () => file.name)}</Text>
    <Text class="text-muted-foreground text-xs">{t.videoPathOnly}</Text>
  </View>;
}

export function AttachmentChips(props: {
  locale: LocaleSetting;
  files: (() => PendingAttachment[]) & { update(change: (items: PendingAttachment[]) => PendingAttachment[]): void };
  disabled: () => boolean;
}) {
  // Keep the decoder source for each unchanged selection across sibling edits.
  const labels=()=>spawnCatalog(props.locale).draft;
  const previews = new Map<PendingAttachment, ReturnType<typeof prepare>>();
  cleanup(() => previews.forEach(p => p.close()));
  const rows = computed(() => {
    const files = props.files();
    for (const [file,preview] of previews) {
      if (files.includes(file)) continue;
      preview.close();
      previews.delete(file);
    }
    for (const file of files) {
      if (isVideo(file) && !previews.has(file)) previews.set(file, prepare(file));
    }
    return files;
  });
  return <>{rows().length ? <Scroll class="max-h-[306px]" accessibilityLabel={labels().attachmentsAria}>
    <View class="px-3 pt-2 flex-row flex-wrap items-start gap-1">
      {rows().map(file => {
        const preview = previews.get(file);
        const remove = labels().attachmentRemoveAria.replace("{{name}}", () => file.name);
        return <View class="pl-1.5 pr-0.5 py-0.5 rounded-md bg-accent max-w-full">
          <View class="flex-row items-center justify-between gap-1">
            <Icon name={file.type?.startsWith("image/")?"image":"fileText"} size={12} tone="muted" />
            <Text class={"text-foreground text-xs truncate "+(preview?"flex-1":"shrink max-w-[172px]")}>{file.name}</Text>
            <Button testID={"remove-attachment-"+file.id} disabled={props.disabled()} accessibilityLabel={remove}
              tooltip={<Tooltip><Text class="text-xs text-popover-foreground">{remove}</Text></Tooltip>}
              class="w-6 h-6 shrink-0 rounded items-center justify-center hover:bg-row-selected focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
              onPress={() => props.files.update(items => items.filter(item => item.id !== file.id))}>
              <Icon name="x" size={12} tone="muted" />
            </Button>
          </View>
          {preview ? videoCard(file, preview, props.locale) : null}
        </View>;
      })}
    </View>
  </Scroll> : null}</>;
}
