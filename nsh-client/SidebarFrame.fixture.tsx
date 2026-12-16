import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {createKaxStore} from "./src/store";
import {SessionSidebarFrame} from "./src/components/SessionSidebarFrame";

function Pane(props:{id:string}){
  const count=signal(0);
  return <View testID={props.id} class="flex-1 bg-card">
    <Button testID={"edit-"+props.id} onPress={()=>count.set(count()+1)}>
      <Text class="text-foreground">{props.id+": "+count()}</Text>
    </Button>
  </View>;
}

mount(()=>{
  const store=createKaxStore();
  const hidden=signal(false);
  return <View class="flex-1 bg-background">
    <Button testID="toggle" onPress={()=>hidden.set(!hidden())}><Text class="text-foreground">Toggle</Text></Button>
    <Text>{"width:"+store.settings().sidebarWidth}</Text>
    <SessionSidebarFrame store={{...store,sidebarHidden:hidden}}
      sidebar={()=><Pane id="sidebar"/>} workspace={()=><Pane id="chat"/>}/>
  </View>;
});
