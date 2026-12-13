import { cleanup, signal, Text, View } from "nsh";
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

export function MoveFolderConfirm({move}:{move:ReturnType<typeof moveConfirmation>}) {
  const button = "h-8 px-3 rounded-md justify-center";
  return <Dialog open accessibilityLabel="Move this folder?" backdropClass="bg-black/50"
    class="m-auto w-[448px] max-w-[90%] p-5 gap-3 rounded-xl shadow-lg bg-background"
    onOpenChange={e => {if (!e.open) move.answer(false);}}>
    <Text class="text-base font-semibold text-foreground">Move this folder?</Text>
    <Text class="text-sm text-foreground">{move.pending()?.path + " is already part of " + move.pending()?.holder + "."}</Text>
    <Text class="text-sm text-muted-foreground">{"A folder can belong to only one project, so adding it here removes it from " + move.pending()?.holder + "."}</Text>
    <Text class="text-sm text-muted-foreground">Nothing on disk changes: the folder keeps its git detection and any worktrees, and only the project it is filed under moves.</Text>
    <View class="flex-row justify-end gap-2">
      <Button testID="decline-move" class={button + " hover:bg-accent"} onPress={() => move.answer(false)}><Text class="text-sm text-foreground">Cancel</Text></Button>
      <Button testID="accept-move" class={button + " bg-primary"} onPress={() => move.answer(true)}><Text class="text-sm text-primary-foreground">Move it here</Text></Button>
    </View>
  </Dialog>;
}
