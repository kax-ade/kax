import { computed, Scroll, signal, Text, View } from "nsh";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";
import { basenameOf } from "../../workspace";
import { LoopSection } from "./LoopSection";
import { statusLabel } from "../McpPanel";
import { sortForDisplay } from "../../../../packages/client/src/components/transcript/mcp";
import { summary as t } from "../../../../packages/client/src/i18n/catalogs/en/summary";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";

const row = "px-1 py-1 flex-row items-center gap-1.5 rounded";
const rowClass = row+" hover:bg-row-hover";
const tooltip = (label:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;

function Section(props:{store:KaxStore;id:string;label:string;aside?:string;children?:ReturnType<typeof View>}) {
  const open = ()=>!props.store.settings().summaryFolds[props.id];
  return <View class={props.id==="core"?"gap-1 py-1":"gap-1 py-1 border-t border-divider"}>
    <Button testID={"summary-"+props.id} accessibilityLabel={props.aside?props.label+" "+props.aside:props.label} accessibilityState={{expanded:open()}}
      class={rowClass} onPress={()=>props.store.toggleSummarySection(props.id)}>
      <Text class="text-muted-foreground text-xs font-medium flex-1">{props.label}</Text>
      {props.aside?<Text class="text-muted-foreground text-xs">{props.aside}</Text>:null}
      <Icon name={open()?"chevronDown":"chevronRight"} size={12} tone="muted"/>
    </Button>
    {open()?<View testID={"summary-"+props.id+"-body"} class="gap-1">{props.children}</View>:null}
  </View>;
}

function Rows<T>(props:{id:string;chat:string;items:readonly T[];render:(item:T)=>ReturnType<typeof View>}) {
  const expanded = signal<string|null>(null);
  const all = ()=>expanded()===props.chat;
  const hidden = ()=>props.items.length-5;
  return <View>
    {props.items.slice(0,all()?undefined:5).map(props.render)}
    {hidden()>0?<Button testID={"summary-more-"+props.id} class={rowClass} accessibilityState={{expanded:all()}}
      onPress={()=>expanded.set(all()?null:props.chat)}>
      <Text class="text-muted-foreground text-xs">{all()?t.card.less:(hidden()===1?t.card.more_one:t.card.more_other).replace("{{count}}",String(hidden()))}</Text>
    </Button>:null}
  </View>;
}

export function SummaryCard(props: { store: KaxStore; overlay?: boolean }) {
  const { store, overlay = false } = props;
  const chat = ()=>store.composerDraft.key();
  const board = computed(()=>store.activeTranscriptDisplay().board());
  const plan = computed(()=>board().plan ?? []);
  const outputs = computed(()=>store.activeTranscriptDisplay().outputs());
  const loop = computed(()=>store.activeTranscript().loop);
  const servers = computed(()=>sortForDisplay(store.activeTranscript().mcp?.servers ?? []));
  const subagents = () => store.activeSessionSubagents();
  const gitFiles = () => store.gitStatus().files;
  const doneSteps = () => plan().filter((s) => s.status === "completed").length;

  return <View testID="summary-card" accessibilityLabel={t.card.aria} class={overlay
    ? "w-[288px] flex-1 rounded-lg bg-card border border-border shadow-lg flex-col overflow-hidden"
    : "w-[288px] border-l border-divider bg-card/40 flex-col overflow-hidden"}>
    <View class="h-9 px-3 border-b border-divider flex-row items-center justify-between">
      <View class="flex-row items-center gap-1.5">
        <Icon name="listTodo" size={13} tone="muted"/>
        <Text class="text-foreground text-xs font-semibold">Summary</Text>
      </View>
      <Button testID="summary-close-btn" class={ICON_BTN_24} accessibilityLabel={t.card.close}
        tooltip={tooltip(t.card.close)} onPress={()=>store.toggleSummary()}><Icon name="x" size={12}/></Button>
    </View>
    <Scroll class="flex-1" contentClass="px-3 py-1">
      <Section store={store} id="core" label={t.core.groupTitle}>
        <View class="pl-2">
          {plan().length?<Section store={store} id="plan" label={t.plan.title} aside={doneSteps()+"/"+plan().length}>
            <View class="gap-1">{plan().map(step=><View class="flex-row items-start gap-1.5">
              <Icon name={step.status==="completed"?"circleCheck":step.status==="in_progress"?"circleDot":"circle"}
                size={12} tone={step.status==="completed"?"ok":step.status==="in_progress"?"primaryInk":"muted"}/>
              <Text class={step.status==="completed"?"text-muted-foreground text-xs line-through flex-1":"text-foreground text-xs flex-1"}>{step.content}</Text>
            </View>)}</View>
          </Section>:null}
          {subagents().length?<Section store={store} id="subagents" label={t.subagents.title} aside={String(subagents().length)}>
            <Rows id="subagents" chat={chat()} items={subagents()} render={child=><Button class={rowClass} onPress={()=>
              store.openSubagentInReference(child.sessionId,child.title || child.name,child.vendor)}>
              <Text class="text-foreground text-xs truncate flex-1">{child.title || child.name || child.sessionId.slice(0,8)}</Text>
              <Text class="text-muted-foreground text-xs">{child.vendor}</Text>
            </Button>}/>
          </Section>:null}
          <Section store={store} id="outputs" label={t.outputs.title}>
            {outputs().length?<Rows id="outputs" chat={chat()} items={outputs()} render={out=>
              <Button testID={"summary-output-"+out.path} class={rowClass} tooltip={tooltip(out.path)}
                onPress={()=>out.image?void store.openFileInReference(out.path):store.openReview({kind:"session"},out.path)}>
                <Icon name="fileEdit" size={12} tone="muted"/>
                <Text class="text-foreground text-xs truncate flex-1">{out.name}</Text>
                {out.image || out.rewritten?null:<View class="flex-row gap-1">
                  <Text class="text-ok text-xs">{"+"+out.added}</Text>
                  <Text class="text-destructive text-xs">{"−"+out.removed}</Text>
                </View>}
              </Button>}/>:<Text class="text-muted-foreground text-xs">{t.outputs.empty}</Text>}
          </Section>
        </View>
      </Section>
      {loop() ? <LoopSection store={store} row={loop()!}/> : null}
      {board().shells.length?<Section store={store} id="shells" label={t.shells.title}>
        <Rows id="shells" chat={chat()} items={board().shells} render={shell=><Button class={rowClass}
          testID={"summary-shell-"+shell.taskId} tooltip={tooltip(session.shells.open.replace("{{title}}",()=>shell.label))}
          onPress={()=>store.openBackgroundShell(shell.taskId)}>
          <Icon name="terminal" size={14} tone="muted"/>
          <Text class="text-xs text-foreground flex-1 truncate">{shell.label}</Text>
          <Text class={shell.status==="failed"?"text-xs text-destructive":"text-xs text-muted-foreground"}>
            {(shell.status==="failed"?session.shells.statusFailed:shell.status==="done"?session.shells.statusDone:session.shells.statusRunning)+
              (shell.exitCode===undefined?"":" · "+session.shells.exitCode.replace("{{code}}",String(shell.exitCode)))}
          </Text>
        </Button>}/>
      </Section>:null}
      {servers().length?<Section store={store} id="sources" label={t.sources.title}>
        <Rows id="sources" chat={chat()} items={servers()} render={server=>{
          const broken = server.status==="failed" || server.status==="needs-auth";
          return <Button testID={"summary-source-"+server.name} class={rowClass} onPress={()=>store.openMcp()}
            tooltip={tooltip(t.sources.open.replace("{{name}}",()=>server.name))}>
            <Icon name="plug" size={14} tone={broken?"destructive":"muted"}/>
            <Text class="text-xs text-foreground flex-1 truncate">{server.name}</Text>
            <Text class={broken?"text-xs text-destructive":"text-xs text-muted-foreground"}>{statusLabel(server.status)}</Text>
          </Button>;
        }}/>
      </Section>:null}
      {gitFiles().length?<Section store={store} id="kax.git-panel:git" label={"Git · "+(store.gitStatus().branch || "HEAD")}>
        <View>
          <Button class={rowClass} onPress={()=>store.openDiffInReference(null)}>
            <Text class="text-primary-ink text-xs">Diff</Text>
          </Button>
          <Rows id="git" chat={chat()} items={gitFiles()} render={f=><Button class={rowClass} onPress={()=>store.openDiffInReference(f.path)}>
            <Text class="text-foreground text-xs truncate flex-1">{basenameOf(f.path)}</Text>
            <Text class="text-warn text-xs">{f.code}</Text>
          </Button>}/>
        </View>
      </Section>:null}
    </Scroll>
  </View>;
}
