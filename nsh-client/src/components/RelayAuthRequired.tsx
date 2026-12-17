import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import type { KaxStore } from "../store";
import { displayFamily } from "../fonts";
import { JoinServer } from "./JoinServer";

export function RelayAuthRequired(props:{store:KaxStore;fetchImpl?:typeof fetch}) {
  const t=connection.relayAuthRequired;
  const problem=props.store.credentialProblem;
  const url=()=>props.store.relayUrl() || "";
  function explanation(){
    if (!url()) return t.bodyNoRelay;
    try {return t.bodyWithRelay.replace("{{host}}",new URL(url()).host);}
    catch {return t.bodyNoRelay;}
  }
  return <View class="flex-1 justify-center items-center">
    <Scroll class="w-full max-w-md shrink" accessibilityLabel={t.sectionAria}>
    <View class="py-10 px-6 gap-3 items-center">
      <Text style={{fontFamily:displayFamily()}} class="text-xl font-semibold text-foreground">{problem()?.what ?? t.title}</Text>
      <Text class="text-sm text-center text-muted-foreground">{problem()?.detail ?? explanation()}</Text>
      {problem()?.suspended?null:<Button testID="relay-sign-in" class="mt-2 px-4 h-9 justify-center rounded-md bg-primary hover:bg-primary/90"
        onPress={()=>props.store.beginReauthentication()}>
        <Text class="text-sm text-primary-foreground">{t.signIn}</Text>
      </Button>}
    </View>
    </Scroll>
    {props.store.reauthenticating()?<JoinServer store={props.store} fetchImpl={props.fetchImpl}
      initialRelayUrl={url()} close={()=>props.store.cancelReauthentication()}/>:null}
  </View>;
}
