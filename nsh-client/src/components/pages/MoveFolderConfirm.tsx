import { cleanup, signal, Text, View } from "nsh";
import type { project } from "../../../../packages/client/src/i18n/catalogs/en/project";
import { Button, Dialog } from "nsh/base";

/** A closed page must resolve its pending question before an add can continue. */
export function moveConfirmation() {
  const pending = signal<{path:string; holder:string; resolve:(accepted:boolean)=>void} | null>(null);
  function answer(accepted:boolean) {
    const question = pending();
    pending.set(null);
    question?.resolve(accepted);
  }
  let closed = false;
  cleanup(() => { closed = true; answer(false); });
  function ask(path:string, holder:string) {
    return new Promise<boolean>(resolve => {
      if (closed || pending()) resolve(false);
      else pending.set({path,holder,resolve});
    });
  }
  return {ask,answer,pending};
}

export function MoveFolderConfirm(props:{move:ReturnType<typeof moveConfirmation>; labels:typeof project.moveFolder}) {
  const move=props.move;
  const holder=()=>move.pending()?.holder || props.labels.unnamedHolder;
  const button = "h-8 px-3 rounded-md justify-center";
  return <Dialog open accessibilityLabel={props.labels.title} backdropClass="bg-black/50"
    class="m-auto w-[448px] max-w-[90%] p-5 gap-3 rounded-xl shadow-lg bg-background"
    onOpenChange={e => {if (!e.open) move.answer(false);}}>
    <Text class="text-base font-semibold text-foreground">{props.labels.title}</Text>
    <Text class="text-sm text-foreground">{props.labels.lead.replace(/{{(path|project)}}/g,(_,key)=>key==="path"?move.pending()?.path??"":holder())}</Text>
    <Text class="text-sm text-muted-foreground">{props.labels.explain.replace("{{project}}",holder)}</Text>
    <Text class="text-sm text-muted-foreground">{props.labels.keeps}</Text>
    <View class="flex-row justify-end gap-2">
      <Button testID="decline-move" class={button + " hover:bg-accent"} onPress={() => move.answer(false)}><Text class="text-sm text-foreground">{props.labels.cancel}</Text></Button>
      <Button testID="accept-move" class={button + " bg-primary"} onPress={() => move.answer(true)}><Text class="text-sm text-primary-foreground">{props.labels.confirm}</Text></Button>
    </View>
  </Dialog>;
}
