import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { PendingAttachment } from "./src/attachments";
import { AttachmentChips } from "./src/components/transcript/AttachmentChips";

mount(() => {
  const locale = signal<"en"|"zh-CN">("en");
  const files = signal<PendingAttachment[]>([
    {id:"clip",name:"clip.mp4",bytes:3,payload:"AP+A"},
    {id:"plain",name:"notes.txt",bytes:1,payload:"QQ=="},
  ]);
  return <View class="bg-background flex-1 p-2">
    <Button testID="zh" onPress={()=>locale.set("zh-CN")}><Text>中文</Text></Button>
    <AttachmentChips locale={locale()} files={files} disabled={() => false}/>
    <Text class="text-foreground">{files().length} selected</Text>
  </View>;
});
