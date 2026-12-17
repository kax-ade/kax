import { keymap, mount, View } from "nsh";
import { encodeGif } from "../packages/client/src/test-support/gifEncoder";
import { bytesToBase64 } from "./src/attachments";
import { createKaxStore } from "./src/store";
import { ImageStrip } from "./src/components/transcript/ToolImages";

mount(()=>{
  const frames = [1,2,3].map(index=>({width:6,height:4,pixels:Array(24).fill(index),delayCs:50}));
  const image = (key:string,count:number) => ({
    key, name:key+".gif", kind:"inline" as const, mime:"image/gif",
    base64:bytesToBase64(encodeGif(6,4,frames.slice(0,count))),
  });
  const store=createKaxStore();
  keymap.bind("f7",()=>store.updateSettings({locale:"ja"}),{when:"always",forFocus:true});
  return <View class="p-3 bg-background flex-1">
    <ImageStrip store={store} images={[image("animated",3),image("still",1)]}
      id="recordings" label="GIFs"/>
  </View>;
});
