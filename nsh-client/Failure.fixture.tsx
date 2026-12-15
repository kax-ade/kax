import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { PaneBoundary } from "./src/components/PaneBoundary";

mount(()=>{
  const count=signal(0);
  const page=signal("first");
  let attempts=0;
  function Broken() {
    if (++attempts===1) throw Error("Cannot load preview: token=private123");
    return <Text class="text-foreground">Recovered</Text>;
  }
  return <View class="flex-1 bg-background">
    <Button testID="other" onPress={()=>count.update(n=>n+1)}>
      <Text class="text-foreground">{"Other pane: "+count()}</Text>
    </Button>
    <Button testID="navigate" onPress={()=>page.set("second")}><Text class="text-foreground">Next</Text></Button>
    <PaneBoundary label="the preview" target={page} render={()=><Broken/>}/>
  </View>;
});
