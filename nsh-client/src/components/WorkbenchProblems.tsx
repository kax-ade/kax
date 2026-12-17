import { Scroll, Text, View, windowSize } from "nsh";
import { Button } from "nsh/base";
import type { createProblems } from "../problems";

export function WorkbenchProblems(props:{problems:ReturnType<typeof createProblems>}) {
  const {items,clear}=props.problems;
  const width=()=>Math.max(0,Math.min(576,windowSize().width-32));
  return <View class="absolute bottom-4 z-40"
    style={{width:width(),left:(windowSize().width-width())/2,maxHeight:Math.max(0,windowSize().height-32)}}>
    {items().length?<Scroll contentClass="gap-2">
      {items().map(problem=><View class="bg-card border border-destructive rounded-md p-3 gap-2 shadow-lg">
        <Text class="text-sm font-medium text-foreground" role="alert">{problem.what}</Text>
        <Scroll class="max-h-24"><Text class="font-mono text-xs text-destructive">{problem.detail}</Text></Scroll>
        <View class="flex-row justify-end gap-2">
          <Button class="h-8 px-3 rounded-md border border-border justify-center" onPress={()=>clear(problem.what)}>
            <Text class="text-sm text-foreground">Dismiss</Text>
          </Button>
          {problem.retry?<Button class="h-8 px-3 rounded-md bg-primary justify-center" onPress={()=>{
            clear(problem.what);
            problem.retry?.();
          }}><Text class="text-sm text-primary-foreground">Retry</Text></Button>:null}
        </View>
      </View>)}
    </Scroll>:null}
  </View>;
}
