import { mount, signal, Text, View } from "nsh";
import type { PendingAttachment } from "./src/attachments";
import { AttachmentChips } from "./src/components/transcript/AttachmentChips";

mount(() => {
  const files = signal<PendingAttachment[]>([
    {id:"clip",name:"clip.mp4",bytes:3,payload:"AP+A"},
    {id:"plain",name:"notes.txt",bytes:1,payload:"QQ=="},
  ]);
  return <View class="bg-background flex-1 p-2">
    <AttachmentChips files={files} disabled={() => false}/>
    <Text class="text-foreground">{files().length} selected</Text>
  </View>;
});
