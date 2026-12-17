import { PanelFrame } from "./PanelFrame";
import { GIT_SECTION, summarySections, type OfferedSection } from "./sections";
import { forgeTarget } from "./forge";
import { readReviews } from "./reviews";
import { computed, effect, untracked, Image, List, localeSettings, openUrl, Scroll, signal, Text, token, View } from "nsh";
import { PluginIconGlyph } from "../../../../packages/protocol/src/plugins";
import { pluginArtwork } from "../../ui/pluginArtwork";
import type { PluginPanelDocumentMsg, PluginPanelRow, PluginPanelSection } from "../../../../packages/protocol/src/plugin-panel";
import { resolveLocale } from "../../../../packages/client/src/i18n/locale";
import { gitDocument, panelText, panelUrl, summaryCatalog } from "./panel";
import { Button, Tooltip } from "nsh/base";
import type { KaxStore } from "../../store";
import { Icon } from "../../ui/icons";
import { ICON_BTN_24, TOOLTIP_CLASS } from "../../ui/tokens";
import { AgentRows } from "./AgentRows";
import { LoopSection } from "./LoopSection";
import { statusLabel } from "../McpPanel";
import { sortForDisplay } from "../../../../packages/client/src/components/transcript/mcp";
import { sessionCatalog } from "../../locale";

const row = "px-1 py-1 flex-row items-center gap-1.5 rounded";
const rowClass = row+" hover:bg-row-hover";
const tooltip = (label:string)=><Tooltip placement="left" offset={6} class={TOOLTIP_CLASS+" max-w-[280px]"}><Text class="text-xs text-popover-foreground">{label}</Text></Tooltip>;

function PluginSectionIcon(props:{glyph?:string}) {
  const name=()=>PluginIconGlyph.safeParse(props.glyph).data??"puzzle";
  const svg=()=>'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'+pluginArtwork[name()]+'</svg>';
  return <Image testID={"section-icon-"+name()} style={{width:12,height:12,tintColor:token("muted-foreground")}}
    src={"data:image/svg+xml;utf8,"+encodeURIComponent(svg())}/>;
}

function Section(props:{store:KaxStore;id:string;label:string;aside?:string;pluginIcon?:string;controls?:ReturnType<typeof View>;children?:ReturnType<typeof View>}) {
  const open = computed(()=>!props.store.settings().summaryFolds[props.id]);
  return <View class={props.id==="core"?"gap-1 py-1":"gap-1 py-1 border-t border-divider"}>
    <View class="flex-row items-center">
    <Button testID={"summary-"+props.id} accessibilityLabel={props.aside?props.label+" "+props.aside:props.label} accessibilityState={{expanded:open()}}
      class={rowClass+" flex-1"} onPress={()=>props.store.toggleSummarySection(props.id)}>
      {props.pluginIcon?<PluginSectionIcon glyph={props.pluginIcon}/>:null}
      <Text class="text-muted-foreground text-xs font-medium flex-1">{props.label}</Text>
      {props.aside?<Text class="text-muted-foreground text-xs">{props.aside}</Text>:null}
      <Icon name={open()?"chevronDown":"chevronRight"} size={12} tone="muted"/>
    </Button>
    {props.controls}
    </View>
    {open()?<View testID={"summary-"+props.id+"-body"} class="gap-1">{props.children}</View>:null}
  </View>;
}

function Rows<T>(props:{store:KaxStore;id:string;chat:string;items:readonly T[];render:(item:T)=>ReturnType<typeof View>}) {
  const t=()=>summaryCatalog(props.store.settings().locale);
  const expanded = signal<string|null>(null);
  const all = ()=>expanded()===props.chat;
  const hidden = ()=>props.items.length-5;
  return <View>
    {props.items.slice(0,all()?undefined:5).map(props.render)}
    {hidden()>0?<Button testID={"summary-more-"+props.id} class={rowClass} accessibilityState={{expanded:all()}}
      onPress={()=>expanded.set(all()?null:props.chat)}>
      <Text class="text-muted-foreground text-xs">{all()?t().card.less:(hidden()===1?t().card.more_one:t().card.more_other).replace("{{count}}",String(hidden()))}</Text>
    </Button>:null}
  </View>;
}

function PluginPanelContent(props:{store:KaxStore;document:PluginPanelDocumentMsg;namespace:string;
  onAction:(id:string)=>void}) {
  const text=(value:PluginPanelRow["text"])=>panelText(value,resolveLocale(props.store.settings().locale,localeSettings().languages));
  const icons={"git-branch":"gitBranch","git-commit":"gitCommit","file-diff":"fileEdit","external-link":"globe",
    "circle-dot":"circleDot","circle-check":"circleCheck","circle-x":"circleX",circle:"circle",hash:"fileCode"} as const;
  function rowView(item:PluginPanelRow){
    const action=item.action;
    const url=action && "url" in action?panelUrl(action.url):undefined;
    const clickable=action && ("id" in action || !!url);
    const title=()=>text(item.text);
    const muted=item.emphasis==="struck" || item.emphasis==="muted";
    return <Button disabled={!clickable} accessibilityLabel={title()+(item.status?" "+text(item.status):"")}
      tooltip={tooltip(url??text(item.tooltip??item.text))}
      class={rowClass+(item.emphasis==="highlight"?" bg-accent":"")}
      onPress={()=>{
        if(action && "id" in action) props.onAction(action.id);
        else if(url) void openUrl(url).catch(()=>{});
      }}>
      {item.icon?<Icon name={icons[item.icon]} size={14} tone={item.iconTone==="positive"?"ok":item.iconTone==="negative"?"destructive":item.emphasis==="highlight"?"primaryInk":"muted"}/>:null}
      <View class="flex-1">
        <Text class={"truncate text-xs "+(muted?"text-muted-foreground":"text-foreground")+
          (item.mono?" font-mono":"")+(item.emphasis==="struck"?" line-through":"")}>{title()}</Text>
        {item.detail?<Text class="text-muted-foreground text-xs truncate">{text(item.detail)}</Text>:null}
      </View>
      {item.suffix?.map(s=><Text class={"text-xs "+(s.mono?"font-mono ":"")+
        (s.tone==="positive"?"text-ok":s.tone==="negative"?"text-destructive":"text-muted-foreground")}>{text(s.text)}</Text>)}
    </Button>;
  }
  function controls(id:string,refresh:PluginPanelSection["refresh"],help?:PluginPanelSection["help"]){
    return <View class="flex-row gap-1">
      {help?<Button testID={"panel-help-"+props.namespace+"-"+id} accessibilityLabel={text(help)} tooltip={tooltip(text(help))} class={ICON_BTN_24}><Icon name="info" size={13}/></Button>:null}
      {refresh?<Button testID={"panel-refresh-"+props.namespace+"-"+id} class={ICON_BTN_24} accessibilityLabel={text(refresh.label)}
        tooltip={tooltip(text(refresh.label))} onPress={()=>props.onAction(refresh.id)}><Icon name="refresh" size={13} tone="muted"/></Button>:null}
    </View>;
  }
  function section(block:PluginPanelSection,group?:string){
    const id=props.namespace+".sections."+(group?group+".":"")+block.id;
    const body=()=><View class="gap-1">
      {block.lines?.map(line=><View class="px-1">
        <View class="flex-row items-center gap-1.5">
          {line.icon?<Icon name={icons[line.icon]} size={14} tone="muted"/>:null}
          <Text class={"text-foreground text-xs truncate flex-1"+(line.mono?" font-mono":"")} tooltip={tooltip(text(line.text))}>{text(line.text)}</Text>
        </View>
        {line.meta?<Text class="text-xs text-muted-foreground truncate" tooltip={tooltip(line.meta.map(text).join(" · "))}>{line.meta.map(text).join(" · ")}</Text>:null}
      </View>)}
      {block.empty?<Text class={block.tone==="negative"?"text-xs text-destructive":"text-xs text-muted-foreground"}>{text(block.empty)}</Text>:null}
      {block.rows?<Rows store={props.store} id={id} chat={props.store.composerDraft.key()} items={block.rows} render={rowView}/>:null}
      {block.notes?.map(note=><Text class="text-muted-foreground text-xs">{text(note)}</Text>)}
      {block.disclosure?<PanelDisclosure label={text(block.disclosure.title)} rows={block.disclosure.rows} render={rowView}/>:null}
    </View>;
    if(block.heading==="hidden") return <View>{block.refresh?controls(block.id,block.refresh):null}{body()}</View>;
    return <Section store={props.store} id={id} label={text(block.title)} aside={block.badge?text(block.badge):undefined}
      controls={controls(block.id,block.refresh,block.help)}>{body()}</Section>;
  }
  return <View>{props.document.blocks.map(block=>block.kind==="section"?section(block):
    <Section store={props.store} id={props.namespace==="kax.git-panel:kax.git-panel.summary" && block.id==="git"?
      "kax.git-panel:git":props.namespace+".groups."+block.id} label={text(block.title)}
      controls={controls(block.id,block.refresh)}>
      <View class={block.layout==="flat"?"gap-1":"pl-2 gap-1"}>{block.sections.map(s=>section(s,block.id))}</View>
    </Section>)}</View>;
}

function PanelDisclosure(props:{label:string;rows:PluginPanelRow[];render:(row:PluginPanelRow)=>ReturnType<typeof View>}) {
  const open=signal(false);
  return <View><Button accessibilityState={{expanded:open()}} onPress={()=>open.set(!open())} class={rowClass}>
    <Icon name={open()?"chevronDown":"chevronRight"} size={12}/>
    <Text class="text-muted-foreground text-xs">{props.label}</Text>
  </Button>{open()?props.rows.map(props.render):null}</View>;
}

export function SummaryCard(props: { store: KaxStore; onClose: ()=>void }) {
  const { store } = props;
  const t=()=>summaryCatalog(store.settings().locale);
  const session=()=>sessionCatalog(store.settings().locale);
  const chat = ()=>store.composerDraft.key();
  const board = computed(()=>store.activeTranscriptDisplay().board());
  const plan = computed(()=>board().plan ?? []);
  const outputs = computed(()=>store.activeTranscriptDisplay().outputs());
  const loop = computed(()=>store.activeTranscript().loop);
  const servers = computed(()=>sortForDisplay(store.activeTranscript().mcp?.servers ?? []));
  const subagents = computed(()=>store.activeTranscriptDisplay().delegations(store.activeSessionSubagents()));
  // Keep the same controller across locale, fold and unrelated roster updates.
  const sections=computed<OfferedSection[]>(previous=>{
    const rows=summarySections(store);
    return rows.map(row=>{
      const old=previous?.find(item=>item.id===row.id);
      return old && JSON.stringify(old)===JSON.stringify(row)?old:row;
    });
  });
  const ids=computed(()=>sections().map(section=>section.id),{
    equals:(a,b)=>a.length===b.length && a.every((id,index)=>id===b[index]),
  });
  const gitSection=computed(()=>sections().find(section=>section.id===GIT_SECTION));
  function pluginSection(section:OfferedSection) {
    const frame=section.frame;
    const heading=()=> <View class="border-t border-divider flex-row items-center gap-1.5 px-1 py-1">
      <PluginSectionIcon glyph={section.icon?.glyph}/>
      <Text class="text-muted-foreground text-xs font-medium flex-1">{section.title}</Text>
    </View>;
    const body=()=>frame?<PanelFrame store={store} target={frame} compact={section.compact} heading={heading}
      current={()=>sections().includes(section) && (!section.compact || !store.settings().summaryFolds[section.id])}
      render={(doc,send)=><PluginPanelContent store={store} document={doc} namespace={section.id} onAction={send}/>}/>:renderGit(git());
    return section.compact?<Section store={store} id={section.id} label={section.title || t().git.groupTitle}
      pluginIcon={section.icon?.glyph || "puzzle"}>{body()}</Section>:body();
  }
  const forge=computed(()=>gitSection()?forgeTarget(store):undefined,{equals:(a,b)=>JSON.stringify(a)===JSON.stringify(b)});
  const reviews=signal<Awaited<ReturnType<typeof readReviews>>|undefined>(undefined);
  const refresh=signal(0);
  let lastBroker:ReturnType<typeof forgeTarget>;
  let lastTarget:string|null=null;
  const summary=signal<Awaited<ReturnType<KaxStore["readGitSummary"]>>|null>(null);
  effect(()=>{
    refresh();
    const section=gitSection();
    const target=section?store.gitSummaryTarget():null;
    if (target!==lastTarget) {summary.set(null);reviews.set(undefined);}
    lastTarget=target;
    if (!target || (section?.compact && store.settings().summaryFolds[section.id])) return;
    const broker=forge();
    if(lastBroker!==broker)reviews.set(undefined);
    lastBroker=broker;
    const request=new AbortController();
    void untracked(()=>store.readGitSummary(request.signal)).then(result=>{
      if(!request.signal.aborted && target===store.gitSummaryTarget()) summary.set(result);
    }).catch(()=>{ /* Older daemons still have the working-tree status. */ });
    void untracked(()=>readReviews(store,request.signal,broker)).then(result=>{
      if(!request.signal.aborted && target===store.gitSummaryTarget()) reviews.set(result);
    });
    return ()=>request.abort();
  });
  const git=computed(()=>{
    const status=store.gitStatus();
    const response=summary();
    return gitDocument(response?.error?{...status,error:response.error}:status,
      resolveLocale(store.settings().locale,localeSettings().languages),response?.repo,reviews());
  });
  function renderGit(snapshot:ReturnType<typeof gitDocument>){
    if(!snapshot.document) return null;
    return <PluginPanelContent store={store} document={snapshot.document}
      namespace="kax.git-panel:kax.git-panel.summary" onAction={action=>{
        if(!gitSection() || snapshot!==git()) return;
        if(action==="refresh") {refresh.update(n=>n+1);return store.refreshGitStatus();}
        if(action==="diff") return store.openDiffInReference(null);
        if(action.startsWith("commit:")) return store.openGitCommit(action.slice(7));
        const path=snapshot.paths.get(action);
        if(path) store.openDiffInReference(path);
      }}/>;
  }
  function SectionSlot(props:{id:string}){
    const item=computed(()=>sections().find(section=>section.id===props.id));
    const visible=()=>props.id!==GIT_SECTION || (!summary()?.notRepo &&
      ((item()?.compact && store.settings().summaryFolds[props.id]) ||
       ((summary()?.repo || summary()?.error || store.gitStatus().isRepo || store.gitStatus().error) && git().document)));
    return <View>{item() && visible()?pluginSection(item()!):null}</View>;
  }
  const doneSteps = () => plan().filter((s) => s.status === "completed").length;

  return <View testID="summary-card" accessibilityLabel={t().card.aria} class="w-full shrink rounded-md bg-popover shadow-md flex-col overflow-hidden">
    <View class="h-9 px-3 border-b border-divider flex-row items-center justify-between">
      <View class="flex-row items-center gap-1.5">
        <Icon name="listTodo" size={13} tone="muted"/>
        <Text class="text-foreground text-xs font-semibold">{{en:"Summary",ja:"概要","zh-CN":"摘要"}[resolveLocale(store.settings().locale,localeSettings().languages)]}</Text>
      </View>
      <Button testID="summary-close-btn" class={ICON_BTN_24} accessibilityLabel={t().card.close}
        tooltip={tooltip(t().card.close)} onPress={props.onClose}><Icon name="x" size={12}/></Button>
    </View>
    <Scroll class="shrink" contentClass="px-3 py-1">
      <Section store={store} id="core" label={t().core.groupTitle}>
        <View class="pl-2">
          {plan().length?<Section store={store} id="plan" label={t().plan.title} aside={doneSteps()+"/"+plan().length}>
            <View class="gap-1">{plan().map(step=><View class="flex-row items-start gap-1.5">
              <Icon name={step.status==="completed"?"circleCheck":step.status==="in_progress"?"circleDot":"circle"}
                size={12} tone={step.status==="completed"?"ok":step.status==="in_progress"?"primaryInk":"muted"}/>
              <Text class={step.status==="completed"?"text-muted-foreground text-xs line-through flex-1":"text-foreground text-xs flex-1"}>{step.content}</Text>
            </View>)}</View>
          </Section>:null}
          {subagents().length?<Section store={store} id="subagents" label={t().subagents.title} aside={String(subagents().length)}>
            <AgentRows store={store} rows={subagents()}/>
          </Section>:null}
          <Section store={store} id="outputs" label={t().outputs.title}>
            {outputs().length?<Rows store={store} id="outputs" chat={chat()} items={outputs()} render={out=>
              <Button testID={"summary-output-"+out.path} class={rowClass} tooltip={tooltip(out.path)}
                onPress={()=>out.image?void store.openFileInReference(out.path):store.openReview({kind:"session"},out.path)}>
                <Icon name="fileEdit" size={12} tone="muted"/>
                <Text class="text-foreground text-xs truncate flex-1">{out.name}</Text>
                {out.image || out.rewritten?null:<View class="flex-row gap-1">
                  <Text class="text-ok text-xs">{"+"+out.added}</Text>
                  <Text class="text-destructive text-xs">{"−"+out.removed}</Text>
                </View>}
              </Button>}/>:<Text class="text-muted-foreground text-xs">{t().outputs.empty}</Text>}
          </Section>
        </View>
      </Section>
      {loop() ? <LoopSection store={store} row={loop()!}/> : null}
      {board().shells.length?<Section store={store} id="shells" label={t().shells.title}>
        <Rows store={store} id="shells" chat={chat()} items={board().shells} render={shell=><Button class={rowClass}
          testID={"summary-shell-"+shell.taskId} tooltip={tooltip(session().shells.open.replace("{{title}}",()=>shell.label))}
          onPress={()=>store.openBackgroundShell(shell.taskId)}>
          <Icon name="terminal" size={14} tone="muted"/>
          <Text class="text-xs text-foreground flex-1 truncate">{shell.label}</Text>
          <Text class={shell.status==="failed"?"text-xs text-destructive":"text-xs text-muted-foreground"}>
            {(shell.status==="failed"?session().shells.statusFailed:shell.status==="done"?session().shells.statusDone:session().shells.statusRunning)+
              (shell.exitCode===undefined?"":" · "+session().shells.exitCode.replace("{{code}}",String(shell.exitCode)))}
          </Text>
        </Button>}/>
      </Section>:null}
      {servers().length?<Section store={store} id="sources" label={t().sources.title}>
        <Rows store={store} id="sources" chat={chat()} items={servers()} render={server=>{
          const broken = server.status==="failed" || server.status==="needs-auth";
          return <Button testID={"summary-source-"+server.name} class={rowClass} onPress={()=>store.openMcp()}
            tooltip={tooltip(t().sources.open.replace("{{name}}",()=>server.name))}>
            <Icon name="plug" size={14} tone={broken?"destructive":"muted"}/>
            <Text class="text-xs text-foreground flex-1 truncate">{server.name}</Text>
            <Text class={broken?"text-xs text-destructive":"text-xs text-muted-foreground"}>{statusLabel(server.status,session().mcp)}</Text>
          </Button>;
        }}/>
      </Section>:null}
      <List viewport="parent" each={ids()} keyExtractor={id=>id}>{id=><SectionSlot id={id()}/>}</List>
    </Scroll>
  </View>;
}
