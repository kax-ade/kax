import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { CopyField } from "./src/components/pages/WorkspaceInvite";

mount(()=>{
  const serial=signal(1);
  const copied=signal("");
  const available=signal(true);
  type Result="written"|"failed"|"requested"|"reject";
  const pending:((result:Result)=>void)[]=[];
  return <View class="flex-1 bg-background p-6 gap-3">
    <CopyField testID="invite-copy" label="invite code" value={"code "+serial()}
      write={!available()?null:value=>new Promise((resolve,reject)=>{
        pending.push(result=>{
          if (result==="written") copied.set(value);
          if (result==="reject") reject(Error("Clipboard unavailable"));
          else resolve(result);
        });
      })}/>
    <Button testID="replace-code" onPress={()=>serial.update(n=>n+1)}><Text>Replace</Text></Button>
    <Button testID="complete-copy" onPress={()=>pending.pop()?.("written")}><Text>Complete</Text></Button>
    <Button testID="fail-copy" onPress={()=>pending.pop()?.("reject")}><Text>Fail</Text></Button>
    <Button testID="failed" onPress={()=>pending.pop()?.("failed")}><Text>Failed</Text></Button>
    <Button testID="request" onPress={()=>pending.pop()?.("requested")}><Text>Request</Text></Button>
    <Button testID="disable" onPress={()=>available.set(false)}><Text>Unavailable</Text></Button>
    <Text>{"Copied value: "+copied()}</Text>
  </View>;
});
