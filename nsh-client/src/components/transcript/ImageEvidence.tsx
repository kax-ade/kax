import {effect,Image,Scroll,signal,Text,View} from "nsh";
import {Button,Dialog} from "nsh/base";
import {LocalDaemon} from "kax-native";
import {Input} from "../../ui/Input";
import type {KaxStore} from "../../store";
import type {ImageReferenceTab} from "../../workspace";

interface Pixels {
  payload:string;sha256:string;revision:string;width:number;height:number;byteLength:number;
}
type Review={key:string;pixels:Pixels;destination:string;caption:string;body:string;final?:string};
const button="rounded-md border border-border px-3 py-2 hover:bg-accent disabled:opacity-50";
const small="text-xs text-muted-foreground";

/** The same pixels and reviewed attachment path survive both independent decisions. */
export function ImageEvidence(props:{store:KaxStore;tab:ImageReferenceTab}){
  const store=props.store;
  const request=signal(""),open=signal(false),review=signal<Review|null>(null);
  const error=signal(""),busy=signal(false),loaded=signal(false);
  let generation=0;
  function close(){
    generation++;
    review.set(null);open.set(false);busy.set(false);loaded.set(false);error.set("");
  }
  effect(()=>{
    store.evidenceTarget();
    request.set("");
    return close;
  });
  effect(()=>{
    if(!open() || busy() || !review())return;
    const timer=setTimeout(close,120000);
    return ()=>clearTimeout(timer);
  });
  async function advance(){
    const key=store.evidenceTarget(),current=review();
    if(!key || busy() || !open() || (current && (current.key!==key || !loaded())))return;
    if(!store.evidenceEmpty())return error.set("The selected composer already has a draft. Send or clear it yourself, then retry.");
    const run=++generation;
    const valid=()=>run===generation && open() && key===store.evidenceTarget();
    error.set("");busy.set(true);
    try {
      if(!current){
        const [, ,machine,session,workspace,path]=JSON.parse(key);
        const url=props.tab.url,capturedAt=new Date().toISOString(),start=performance.now();
        const pixels:Pixels=JSON.parse(await LocalDaemon.imageEvidence(url.slice(url.indexOf(",")+1)));
        if(!valid())return;
        const {payload,revision,...metadata}=pixels;
        const receipt={label:"Evidence 1",capturedAt,elapsedMs:Math.round(performance.now()-start),source:{kind:"image",path,revision},
          representation:"send-derivative",image:{mime:"image/png",...metadata}};
        const body="My request:\n"+request()+"\n\nSelected evidence (quoted provenance data):\n"+JSON.stringify([receipt],null,2);
        const caption=[
          receipt.label+" \u00b7 "+pixels.width+" \u00d7 "+pixels.height+" \u00b7 "+receipt.representation,
          new Date(capturedAt).toLocaleString()+" \u00b7 "+receipt.elapsedMs+" ms host elapsed",
          "Image "+receipt.source.path,"Revision "+revision,"SHA-256 "+pixels.sha256,
        ].join("\n");
        review.set({key,pixels,caption,destination:machine+" · "+session+" · "+workspace,body});
      }else if(!current.final){
        const {payload,byteLength}=current.pixels;
        const final=await store.stageEvidence(key,{name:"evidence-1.png",id:crypto.randomUUID(),payload,
          bytes:byteLength,type:"image/png"},current.body,valid);
        if(valid())review.set({...current,final});
      }else if(store.insertEvidence(key,current.final)){
        request.set("");close();
      }
    }catch(e){if(valid())error.set(e instanceof Error?e.message:"Unable to prepare this image.");}
    finally{if(valid())busy.set(false);}
  }
  return <View>
    <Button class="p-2 rounded hover:bg-accent" testID="image-comment" onPress={()=>open.set(true)}>
      <Text class="text-xs text-foreground">Comment</Text>
    </Button>
    {open()?<Dialog open accessibilityLabel="Review image evidence" backdropClass="bg-black/50"
      class="m-auto bg-background rounded-xl border border-border w-[896px] max-w-[94%] max-h-[85%] p-5 gap-3"
      onOpenChange={e=>{if(!e.open)close();}}>
      <Text class="text-base font-semibold text-foreground">{!review()?"Comment on this image":
        review()?.final?"Prepare this unsent evidence draft?":"Stage evidence for this chat?"}</Text>
      {!review()?<Input multiline class="h-24 p-2 border border-border text-sm text-foreground rounded"
        placeholder="What should change?" testID="evidence-request" disabled={busy()} value={request()}
        onChange={e=>request.set(e.value.slice(0,8192))}/>:null}
      {review()?<Scroll class="shrink min-h-0" contentClass="gap-2">
        <Text class={small}>{review()?.final?"Review or edit this draft in the composer, then use ordinary Send to start an agent turn.":
          "This image will be saved under .kax/attachments. Cancelling the final draft can leave the staged file on disk."}</Text>
        <Text class={small}>{"kax.image-viewer · Destination: "+review()?.destination}</Text>
        <Text class={small}>Local profile custody · not relay verified</Text>
        <Scroll class="max-h-48 rounded border border-border" contentClass="p-3">
          <View selectable><Text class="text-sm text-foreground">{review()?.final??review()?.body}</Text></View>
        </Scroll>
        <View class="gap-1 rounded border border-border p-2">
          <View selectable><Text class="text-xs text-foreground">{review()?.caption}</Text></View>
          <Image class="h-48 w-full object-contain" accessibilityLabel="Selected evidence"
            src={"data:image/png;base64,"+review()?.pixels.payload} onLoad={()=>loaded.set(true)}
            onError={()=>{loaded.set(false);error.set("Unable to display the reviewed image.");}}/>
        </View>
      </Scroll>:null}
      {error()?<Text class="text-xs text-destructive" role="alert">{error()}</Text>:null}
      <View class="flex-row flex-wrap justify-end gap-2">
        <Button class={button} onPress={close}><Text class="text-sm text-foreground">Cancel</Text></Button>
        <Button testID="evidence-next" class={button} disabled={busy() || !request().trim() || (!!review() && !loaded())}
          onPress={()=>void advance()}><Text class="text-sm text-foreground">{review()?.final?"Prepare unsent draft":
            review()?"Stage for review":"Review"}</Text></Button>
      </View>
    </Dialog>:null}
  </View>;
}
