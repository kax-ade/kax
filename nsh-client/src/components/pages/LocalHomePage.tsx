import { computed, Scroll, Text, View } from "nsh";
import { Button, Switch } from "nsh/base";
import type { KaxStore } from "../../store";
import { settingsLabels, setupActions, sidebarCatalog } from "../../locale";
import { HomeEnvironment } from "./HomeEnvironment";
import { QuickSetupButton } from "../QuickSetup";
import { agentStatuses, isSetUp, setupSteps } from "../../../../packages/client/src/components/home/setupSteps";
import { homeDiagnostics } from "../../homeDiagnostics";
import { providerLabel } from "../../ui/ProviderIcon";
import { PAGE_TITLE, SECTION_LABEL } from "../../ui/tokens";

/**
 * Mirrors `packages/client/src/components/workspacePages/LocalHomePage.tsx` and
 * `home/EnvironmentCheckPanel.tsx`: centered `max-w-xl` work hub with New chat CTA,
 * environment health diagnostics, project auto-register toggle, and quick links.
 */
export function LocalHomePage(props: { store: KaxStore }) {
  const { store } = props;

  const isLocalConnected = () => store.connectionState() === "connected";
  const machine=()=>isLocalConnected()?store.daemonInfo()?.machineId:undefined;
  const diagnostics=homeDiagnostics(store,machine,()=>JSON.stringify([machine(),store.settings().daemonAddress]));
  const copy=computed(()=>sidebarCatalog(store.settings().locale));
  const t=()=>copy().workspace.home;
  const register=()=>settingsLabels(store.settings().locale).quickSetup.autoRegister;
  const count=()=>store.localProjects().length;
  const ready=computed(()=>isSetUp(setupSteps({connected:isLocalConnected(),projectCount:count(),...diagnostics.values()})));
  const summary=computed(()=>{
    const {machine,providers}=diagnostics.values();
    const names=agentStatuses(machine,providers).filter(a=>["configured","broken","verified"].includes(a.state))
      .map(a=>providerLabel(a.vendor)).join(", ");
    return (count()===1?t().summary_one:t().summary_other).replace("{{vendors}}",names).replace("{{count}}",String(count()));
  });
  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-xl gap-4">
        <Text class={PAGE_TITLE}>{t().readyTitle}</Text>
        {ready()?<View class="gap-2">
          <Button testID="home-new-chat-btn" accessibilityLabel={t().newChatAria}
            class="self-start px-3.5 py-2 rounded-md bg-primary hover:bg-primary/90"
            onPress={()=>{if(machine()) store.openNewChatDraft(undefined,machine(),undefined,"local");}}>
            <Text class="text-primary-foreground text-xs font-medium">{t().newChat}</Text>
          </Button>
          <Text class="text-xs text-muted-foreground">{summary()}</Text>
        </View>:<QuickSetupButton store={store} source="home"/>}
        {!isLocalConnected()?<Button testID="home-reconnect-btn" class="self-start px-3 py-2 rounded-md bg-accent"
          onPress={()=>void store.connect()}>
          <Text class="text-foreground text-xs font-medium">{setupActions(store.settings().locale).reconnect}</Text>
        </Button>:null}
        {isLocalConnected()?<View class="pt-3 border-t border-divider">
          <HomeEnvironment store={store} diagnostics={diagnostics}/>
        </View>:null}

        {/* Projects Section */}
        {isLocalConnected()?<View class="pt-4 border-t border-divider gap-3">
          <Text class={SECTION_LABEL}>{t().projectsHeading}</Text>
          <View class="p-3.5 rounded-lg bg-card border border-border flex-row items-center justify-between gap-4">
            <View class="flex-1 gap-0.5">
              <Text class="text-foreground text-sm font-medium">{register()}</Text>
              <Text class="text-muted-foreground text-xs">
                {store.settings().autoRegisterFolders?t().autoRegisterOnHint:t().autoRegisterOffHint}
              </Text>
            </View>
            <Switch
              testID="home-auto-register-switch"
              checked={store.settings().autoRegisterFolders}
              accessibilityLabel={register()}
              trackClass="w-10 h-5 rounded-full bg-muted checked:bg-primary p-0.5 justify-center"
              thumbClass="w-4 h-4 rounded-full bg-background checked:translate-x-5"
              onChange={(e) => store.updateSettings({ autoRegisterFolders: e.checked })}
            />
          </View>
          <View class="flex-row flex-wrap gap-2">
            <Button class="px-3 py-1.5 rounded-md border border-border hover:bg-row-hover" onPress={() => store.openWorkspacePage("newProject")}>
              <Text class="text-foreground text-xs font-medium">{t().createProject}</Text>
            </Button>
            <Button class="px-3 py-1.5 rounded-md border border-border hover:bg-row-hover" onPress={() => store.openWorkspacePage("importProjects")}>
              <Text class="text-foreground text-xs font-medium">{t().importProjects}</Text>
            </Button>
          </View>
          <Text class="text-xs text-muted-foreground">{t().importProjectsHint}</Text>
        </View>:null}
        <View class="flex-row flex-wrap items-center gap-3">
          {ready()?<QuickSetupButton store={store} source="home"/>:null}
          {machine()?<Button testID="home-open-machine-settings-btn"
            onPress={()=>store.openMachineSettings(machine(),"general","local")}>
            <Text class="text-xs text-muted-foreground underline">{copy().workspace.nav.machineSettings}</Text>
          </Button>:null}
        </View>
      </View>
    </Scroll>
  );
}
