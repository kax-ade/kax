import { cleanup, computed, signal, Text, View, windowSize, type ViewRef } from "nsh";
import { Button, TextView } from "nsh/base";
import { fenceRenderer } from "./FenceCopy";
import { textMenu } from "../../ui/Input";
import { FILE_LINK, ReplyFile } from "./ReplyFile";
import { hasFilePath } from "../../../../packages/client/src/components/transcript/filePaths";
import { allocateVideos, type MentionedVideo } from "../../../../packages/client/src/components/markdown/videoMentions";
import { sessionCatalog } from "../../locale";
import type { KaxStore } from "../../store";
import type { TranscriptEntry } from "../../types";
import { runnableReplyCommand } from "../../../../packages/client/src/replyCommands/text";
import { ReplyActions } from "./ReplyActions";
import { planVideos, VIDEO_BLOCK } from "../../videoMentions";
import { ChatVideo, embeddedMedia, ChatMediaRow, IMAGE_ROW, imageRows } from "./ChatMedia";
import { ChatLinkPreview, LINK, linkPreviews } from "./ChatLinkPreview";

// A long answer can fill several screens inside one virtualized list row.
// Hold the same space until a confirmed player comes within one screen.
function NearbyVideo(props:{store:KaxStore;path:string}) {
  const seen = signal(false);
  let timer:ReturnType<typeof setTimeout> | undefined;
  let active:ViewRef | null = null;
  let live = true;
  cleanup(()=>{live=false;clearTimeout(timer);});
  async function check(view:ViewRef) {
    const position = await view.measure();
    if (!live || active!==view) return;
    if (!position) {
      timer=setTimeout(()=>void check(view),250);
      return;
    }
    const height = windowSize().height;
    const y = position.pagePosition.y;
    if (y <= height*2 && y+240 >= -height) seen.set(true);
    else timer=setTimeout(()=>void check(view),250);
  }
  return <View class="max-w-full" ref={v=>{
    if (active===v) return;
    clearTimeout(timer);
    active=v;
    if(v && !seen()) void check(v);
  }}>
    {seen()?<ChatVideo store={props.store} path={props.path} quiet/> :
      <View class="w-[420px] max-w-full h-[240px] rounded-md bg-muted"/>}
  </View>;
}

export function ReplyMarkdown(props:{store:KaxStore;text:string;entry?:TranscriptEntry;promptInk?:string}) {
  const store = props.store;
  const labels=()=>sessionCatalog(store.settings().locale).images;
  const chat = store.activeSession();
  const origin = chat?.origin;
  const renderImage = (image:{src:string;alt?:string}) => embeddedMedia(store,image);
  const options = {streaming:!props.promptInk};
  const classes=()=>props.promptInk?{root:props.promptInk+" text-sm leading-[22px]",paragraph:props.promptInk+" text-sm leading-[22px]",
    heading:props.promptInk,list:props.promptInk,listMarker:props.promptInk,listItemContent:props.promptInk,
    code:"bg-muted text-foreground",link:props.promptInk+" underline",strong:props.promptInk}:undefined;
  const menu=textMenu(()=>TextView.plainText(TextView.parse(props.text,options)));
  const renderCode=fenceRenderer(store,JSON.stringify([origin,chat?.machineId,chat?.sessionId,props.entry?.id]));
  const link = (event:{url:string}) => store.openLinkInReference(event.url);
  const links=/https?:|\]\s*[(:[]|<file:/i.test(props.text) || hasFilePath(props.text);
  const fenced=props.entry?.kind==="assistant" && origin==="local" && /(?:`{3}|~{3})/.test(props.text);
  if (!links && !fenced && (!origin || !chat || !/\.(mp4|webm|ogv|mov|m4v)\b/i.test(props.text))) {
    return <TextView {...menu} classes={classes()} markdown={props.text} options={options} selectable renderImage={renderImage}
      renderCodeBlock={renderCode} onLinkPress={link}/>;
  }
  if (!origin || !chat) {
    const parsed=linkPreviews(TextView.parse(props.text,options),false,store.activeCwd());
    const grouped=imageRows(parsed.blocks);
    return <TextView {...menu} classes={classes()} document={{...parsed,blocks:grouped.blocks}}
      selectable renderImage={renderImage} renderCodeBlock={renderCode} onLinkPress={link}
      renderCustom={node=>node.name===IMAGE_ROW?<ChatMediaRow store={store} index={Number(node.attributes?.row)}
        items={grouped.rows[Number(node.attributes?.row)]!}/>:null}/>;
  }
  const machine = chat.machineId;
  const context = store.pluginContext(origin);
  function scope() {
    const projects=store.fileProjects(origin!,machine);
    const roots=projects.flatMap(p=>p.path?[{kind:"project" as const,path:p.path}]:[]);
    const worktrees=projects.flatMap(p=>{
      const id=p.projectId??"";
      const paths=origin==="local"?(store.worktrees.rows()[id]??[]).map(w=>w.path):store.headerTree.paths(machine,id);
      return paths.map(path=>({kind:"worktree" as const,path}));
    });
    const style=origin==="local"?store.daemonInfo()?.pathStyle:store.remoteMachines().find(m=>m.machineId===machine)?.pathStyle;
    const pathStyle:"windows"|"posix"|undefined=style==="windows" || style==="posix"?style:undefined;
    return {cwd:chat!.cwd,roots:[...roots,...worktrees],pathStyle};
  }
  const roots=scope().roots.map(r=>r.path);
  const {document,videos,embedded} = planVideos(TextView.parse(props.text,options),chat.cwd,roots);
  const found = signal(new Map<MentionedVideo,string>());
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let live = true;
  function current() {
    const now = store.activeSession();
    return live && !store.draftMode() && now?.origin===origin && now?.machineId===machine && now?.sessionId===chat?.sessionId &&
      now?.cwd===chat?.cwd && store.pluginContext(origin!)===context;
  }
  cleanup(()=>{
    live = false;
    for (const timer of timers) clearTimeout(timer);
  });
  async function confirm(video:MentionedVideo) {
    for (const path of video.candidates) {
      if (!current()) return;
      if (await store.checkFile(origin!,context,machine,path,current)) {
        if (current()) found.update(prev=>new Map(prev).set(video,path));
        return;
      }
    }
    if (!current()) return;
    const timer = setTimeout(()=>{
      timers.delete(timer);
      void confirm(video);
    },15000);
    timers.add(timer);
  }
  for (const video of videos) void confirm(video);

  function players(block:number) {
    const expanded = signal(false);
    const selection = computed(()=>allocateVideos(videos,embedded,v=>found().get(v),block));
    const more = () => selection().more.length;
    // The first three players keep their native controls and playback state
    // when a sibling confirms or the reader expands the overflow.
    const slots = videos.filter(v=>v.block===block).map(v=>computed(()=>{
      const path=found().get(v);
      return path && selection().shown.some(s=>s.absolute===path) &&
        videos.find(other=>found().get(other)===path)===v ? path : undefined;
    }));
    const stable = slots.map(path=><View class={path()?"max-w-full":"hidden"}>
      {path()?<NearbyVideo store={store} path={path()!}/>:null}
    </View>);
    const overflow = <View class="max-w-full gap-2">
      {expanded()?selection().more.map(video=><NearbyVideo store={store} path={video.absolute}/>):null}
      {more() && !expanded() ? <Button testID="more-videos" class="p-2 rounded hover:bg-accent" onPress={()=>expanded.set(true)}>
        <Text class="text-xs text-muted-foreground underline">{(more()===1 ? labels().moreVideos_one :
          labels().moreVideos_other).replace("{{count}}",String(more()))}</Text>
      </Button> : null}
    </View>;
    return <View class={selection().shown.length || more()?"flex-row flex-wrap items-start gap-2":"hidden"}>
      {stable}
      {overflow}
    </View>;
  }
  const prepared=links?linkPreviews(document,true,chat.cwd || store.activeCwd()):document;
  // CommonMark also makes a block from an unfinished fence at EOF. Probe
  // with a trailing paragraph: a closed block's code must not absorb it.
  function complete(index:number,code:string) {
    if (index<prepared.blocks.length-1) return true;
    const probe=TextView.parse(props.text+"\n\nend",options).blocks;
    const previous=probe.at(-2);
    return previous?.type==="codeBlock" && previous.code===code && probe.at(-1)?.type==="paragraph";
  }
  const blocks=prepared.blocks.flatMap((block,i)=>block.type==="codeBlock" && fenced &&
    runnableReplyCommand(block.code,block.language??"") && complete(i,block.code)?
    [block,{type:"custom" as const,name:"reply-command",attributes:{index:String(i)}}]:[block]);
  const grouped=imageRows(blocks);
  return <TextView {...menu} classes={classes()} document={{...prepared,blocks:grouped.blocks}} selectable renderCodeBlock={renderCode} onLinkPress={link}
    renderImage={renderImage} renderCustom={node=>node.name===VIDEO_BLOCK ? players(Number(node.attributes?.block)) :
      node.name===IMAGE_ROW?<ChatMediaRow store={store} index={Number(node.attributes?.row)} items={grouped.rows[Number(node.attributes?.row)]!}/>:
      node.name==="reply-command"?(()=>{
        const index=Number(node.attributes?.index);
        const block=prepared.blocks[index];
        return props.entry?.kind==="assistant" && block?.type==="codeBlock" && runnableReplyCommand(block.code,block.language??"")?
          <ReplyActions store={store} entry={props.entry} block={index} code={block.code}/>:null;
      })():
      node.name===FILE_LINK?<ReplyFile store={store} label={node.text!} path={node.attributes!.path!}
        line={Number(node.attributes!.line)||undefined} scope={scope} current={current}
        code={node.attributes!.code==="1"} context={context} origin={origin} machine={machine}/>:
      node.name===LINK?<ChatLinkPreview store={store} url={node.attributes!.url!} href={node.attributes!.href!} label={node.text!}
        machine={machine} sessionId={chat.sessionId} origin={origin} context={context}/>:null}/>;
}
