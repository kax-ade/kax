import { computed, effect, keymap, Overlay, Scroll, signal, Text, View, windowSize, type InputRef, type ScrollRef, type ViewRef } from "nsh";
import { findSlashQuery, matchSlashRows, replaceSlashRow } from "../../../../packages/client/src/components/transcript/slashQuery";
import { modelOptionFor } from "../../../../packages/client/src/components/modelOptions";
import { parseSlashInput } from "../../../../packages/client/src/components/transcript/slashCommands";
import { providerLabel } from "../../ui/ProviderIcon";
import { Button, Menu, MenuItem, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import { MAX_ATTACHMENT_BYTES, pasteIntoComposer, pickAttachmentsForSend, readAttachments } from "../../attachments";
import { AttachmentChips } from "./AttachmentChips";
import { ApprovalPicker } from "./ApprovalPicker";
import { displayFamily, monoFamily } from "../../fonts";
import type { KaxStore } from "../../store";
import type { VendorName } from "../../types";
import { sidebarCatalog } from "../../locale";
import { Icon } from "../../ui/icons";
import { ModelEffortPicker, pickerCatalog } from "./ModelEffortPicker";
import {
  COMPOSER_CARD,
  COMPOSER_ICON_BTN,
  COMPOSER_PILL,
  COMPOSER_SEND,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  TOOLTIP_CLASS,
} from "../../ui/tokens";
import { MAX_DRAFT_TEXT } from "../../../../packages/client/src/store/drafts";
import { DraftAddFolderDialog } from "./DraftAddFolderDialog";
import { pathKey, writable } from "../../projects";

const VENDORS: { id: VendorName; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Antigravity" },
];

import { AssistanceActions, AssistanceCard } from "./PromptAssistance";
export function DraftPanel(props: { store: KaxStore }) {
  const { store } = props;
  const project = store.draftProject;
  const locked=()=>store.spawning() || store.assistance.planLocked();
  const attachments = store.draftFiles;
  const attachError = store.draftAttachError;
  const attachBlock = store.draftAttachmentBlock;

  const labels = () => pickerCatalog(store).spawn.draft;
  const copy = computed(()=>sidebarCatalog(store.settings().locale));
  const projectRows=new Map<string,ViewRef>();
  const folderRows=new Map<string,ViewRef>();
  const rowRef=(rows:Map<string,ViewRef>,key:string)=>(node:ViewRef|null)=>{
    if(node)rows.set(key,node);
    else rows.delete(key);
  };
  let projectTrigger:ViewRef|null=null;
  let folderTrigger:ViewRef|null=null;
  const hint=(value:string)=><Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{value}</Text></Tooltip>;
  const menu = store.draftLocationMenu;
  const adding = signal(false);
  function toggle(which: "project" | "folder", open: boolean) {
    if (open && !locked()) menu.set(which);
    else if (menu() === which) menu.set(null);
  }
  effect(()=>{if(locked() && menu())menu.set(null);});
  const clearStyle = "w-6 h-6 items-center justify-center rounded-full hover:bg-accent";
  const canAdd = () => store.shared.selected()
    ? store.shared.workspaces().some(w => w.workspaceId === store.shared.selected() && writable(w))
    : store.spawnOrigin() === "local" && store.draftOnline();
  const chosenLabel = () => {
    if (!store.draftHasProvider()) return pickerCatalog(store).session.transcript.modelPlaceholder;
    const model=store.resolvedDraftModel();
    const row=modelOptionFor(store.draftCommandModels(),model);
    if (!row) return pickerCatalog(store).session.transcript.modelPlaceholder;
    if (row.id==="default" && row.label==="Default") return pickerCatalog(store).spawn.effort.levels.default;
    return row.longContextId===model?pickerCatalog(store).session.transcript.longContextPill.replace("{{model}}",()=>row.label):row.label;
  };
  const alternatives = store.recentFolders;
  const anchor=signal<ViewRef|null>(null);
  const focused=signal(false);
  const dismissed=signal(false);
  const selected=signal(0);
  const caret=signal<{text:string;pos:number}|null>(null);
  const available=signal(288);
  let input:InputRef|undefined;
  let list:ScrollRef|undefined;
  const slash=computed(()=>{
    if(dismissed() || locked()) return;
    const text=store.draftText();
    const cursor=caret();
    const pos=cursor?.text===text?cursor.pos:text.length;
    const run=findSlashQuery(text,pos);
    if(!run) return;
    const commands=store.draftCommands();
    if(run.stage==="argument" && !commands.some(c=>c.name===run.command && c.source==="kax" && !c.refusal)) return;
    return {text,pos,run,rows:matchSlashRows(run.query,commands,run,store.draftCommandModels())};
  });
  const rows=()=>slash()?.rows??[];
  const highlighted=()=>Math.min(selected(),rows().length-1);
  function choose(index:number) {
    const current=slash();
    const row=current?.rows[index];
    if(!current || !row) return;
    const edit=replaceSlashRow(current.text,current.run,current.pos,row);
    selected.set(0);
    list?.scrollTo({y:0});
    store.draftText.set(edit.text);
    caret.set({text:edit.text,pos:edit.caret});
    input?.focus();
    input?.setSelection(edit.caret);
  }
  effect(()=>{
    if(!focused() || !rows().length) return;
    const move=(step:number)=>{
      const count=rows().length;
      selected.set((highlighted()+step+count)%count);
      list?.scrollTo({y:Math.max(0,highlighted()-Math.floor(available()/64))*32});
    };
    const options={when:"always" as const,forFocus:true};
    const up=keymap.bind("up",()=>move(-1),options);
    const down=keymap.bind("down",()=>move(1),options);
    const tab=keymap.bind("tab",()=>choose(highlighted()),options);
    return ()=>{up();down();tab();};
  });
  function canRunWithoutModel() {
    const intent=parseSlashInput(store.draftText().trim(),store.draftCommands());
    // Local actions (including /model and /share) do not start a session.
    return !!intent && intent.kind!=="loop" && intent.kind!=="loopStatus";
  }
  const canSend = () =>
    !locked() && !store.draftBlock() && !store.draftProviderProblem() &&
    !!store.draftFolder() && (!attachments().length || !attachBlock()) && (!!store.draftText().trim() || attachments().length > 0) &&
    (!!store.resolvedDraftModel() || canRunWithoutModel());

  // Keep the input's accessible description in step with the visible reason.
  const status=computed(()=>{
    if(attachError()) return {text:attachError(),error:true};
    if(store.draftError() || store.draftBlock() || store.spawning())
      return {id:"draft-status",text:store.draftError() || store.draftBlock() || "Starting chat…"};
    if(store.draftHasProvider() && store.draftProviderProblem())
      return {id:"draft-provider-refusal",text:store.draftProviderProblem(),alert:true};
    if(!store.draftFolder()) return {text:project()?labels().reasonFolder:labels().reasonProject};
    if(!store.draftHasProvider()) return {text:labels().reasonProvider};
    if(!store.resolvedDraftModel() && !canRunWithoutModel()) return {text:labels().reasonModel};
    if(attachments().length && attachBlock()) return {text:attachBlock()};
    if(!store.draftText().trim() && !attachments().length) return {text:labels().reasonText};
    return undefined;
  });
  const recoveryNote=()=>store.recovery.error()?"Draft recovery unavailable. Copy your text before closing.":
    store.recovery.overflow()?labels().overflowNote.replaceAll("{{limit}}",String(MAX_DRAFT_TEXT)):undefined;

  async function pickAttachments(pasted?:(File|undefined)[]) {
    if (locked() || attachBlock()) return;
    attachError.set(null);
    const target = attachments.key();
    try {
      const { files: staged, error } = await (pasted?readAttachments(pasted):pickAttachmentsForSend());
      if (staged.length > 0) {
        attachments.update((prev) => [...prev, ...staged], target);
      }
      if (error) {
        attachError.update(() => error, target);
      }
    } catch (err) {
      attachError.update(() => err instanceof Error ? err.message : "Could not attach files", target);
    }
  }

  function submitDraft(explicitText?: string) {
    if(explicitText!==undefined && rows().length) return choose(highlighted());
    if (!canSend()) return;
    if (store.assistance.intercept()) return;
    const base = (explicitText ?? store.draftText()).trim();
    attachError.set(null);
    void store.spawnNewSession(base);
  }

  return (
    <View testID="draft-session-pane" class="flex-1 items-center justify-center p-6">
      {adding() ? <DraftAddFolderDialog store={store} close={picked => {
        adding.set(false);
        if (!picked) menu.set("folder");
      }}/> : null}
      <View class="w-full max-w-[672px] items-center gap-5">
        {/* Centered display prompt heading (`spawn-draft-recent-folders.png`) */}
        <Text style={{fontFamily:displayFamily()}} class="text-foreground text-2xl font-semibold tracking-tight text-center">
          {labels().greeting}
        </Text>

        {/* Single Unified COMPOSER_CARD (`composer-chrome.ts`) */}
        <View testID="draft-card" style={store.palette.pop()} class={`w-full ${COMPOSER_CARD}`}>
          <View ref={node=>anchor.set(node)} style={{pointerEvents:"none"}} class="absolute left-2 right-2 top-0 bottom-0"/>
          {rows().length?<Overlay anchor={anchor()} placement="top" align="start" margin={8} offset={4}
            onPosition={e=>available.set(Math.max(0,e.available.height))}
            onPressOutside={()=>dismissed.set(true)} onCancel={()=>dismissed.set(true)}
            style={{width:Math.min(320,Math.max(1,windowSize().width-16))}}>
            <Scroll testID="slash-command-menu" role="listbox" accessibilityLabel={pickerCatalog(store).session.commands.pickerAria}
              ref={node=>{list=node;}} style={{height:Math.min(288,available(),rows().length*32+10)}}
              class="rounded-lg bg-popover border border-border shadow-lg" contentClass="p-1">
              {rows().map((row,index)=>{
                const name=row.kind==="argument"?row.value:row.command.name;
                const t=pickerCatalog(store).session.commands;
                const refused=row.kind==="command" && (!!row.command.refusal || row.command.source==="kax" &&
                  !["model","loop"].includes(name) && !(name==="share" && store.canShareDraft()));
                const description=row.kind==="argument"?row.label:row.command.refusal==="vendorLacksCapability"?
                  t.refusal.vendorLacksCapability.replace("{{vendor}}",()=>providerLabel(store.spawnVendor())):
                  row.command.refusal?t.unavailable:refused?t.refusedOnSend.replace("{{name}}",()=>name):
                  row.command.source==="vendor"?row.command.description:Object.hasOwn(t.label,name)?t.label[name as keyof typeof t.label]:"";
                return <Button testID={"slash-cmd-"+name} role="option" focusable={false}
                  accessibilityState={{selected:highlighted()===index,disabled:refused}}
                  accessibilityHint={refused?description:undefined}
                  class={"px-2.5 h-8 rounded-sm flex-row items-center gap-2 "+(highlighted()===index?"bg-accent":"hover:bg-accent")}
                  onPress={()=>choose(index)} onMouseEnter={()=>selected.set(index)}>
                  <Text class="text-popover-foreground font-mono text-xs truncate max-w-[45%]">{(row.kind==="command"?"/":"")+name}</Text>
                  <Text class={"text-xs flex-1 truncate "+(refused?"text-warn":"text-muted-foreground")}>{description??""}</Text>
                </Button>;
              })}
            </Scroll>
          </Overlay>:null}
          <AssistanceCard store={store} send={text=>void store.spawnNewSession(text)}/>
          <View class="flex-row flex-wrap items-center gap-1.5 px-2 pt-2">
            <View class="flex-row items-center max-w-[192px]">
              <Menu placement="top" align="start" offset={8} popupClass={MENU_POPUP_CLASS + " w-[360px]"}
                onOpen={()=>{if(project())projectRows.get(project()!.key)?.focus();}} onClose={()=>projectRows.clear()}
                open={!locked() && menu() === "project"} onOpenChange={e => toggle("project",e.open)}
                trigger={<Button testID="draft-project-btn" ref={node=>{projectTrigger=node;}} disabled={locked()} class={COMPOSER_PILL + " shrink min-w-0"}
                  tooltip={hint(project() ? labels().changeProjectTooltip : labels().chooseProjectTooltip)}>
                  <Icon name="folder" size={13} tone="muted" />
                  <Text class="text-foreground text-xs truncate shrink">{project()?.root.name || labels().chooseProject}</Text>
                </Button>}>
                <Text class="px-2 py-1 text-xs text-muted-foreground">{labels().chooseProject}</Text>
                {store.draftGroups().map((entry,index) => (
                  <MenuItem testID={"draft-project-"+index} class={MENU_ITEM_CLASS}
                    ref={rowRef(projectRows,entry.key)} tooltip={hint(entry.root.name)}
                    accessibilityState={{selected:project()?.key===entry.key}}
                    onSelect={() => { if (entry.key !== project()?.key) store.chooseDraftLocation(entry); }}>
                    <Icon name={project()?.key === entry.key?"check":"folder"} size={14}/>
                    <Text class="text-xs text-popover-foreground flex-1 truncate">{entry.root.name}</Text>
                  </MenuItem>
                ))}
                {!store.draftGroups().length ? <Text class="px-2 py-1 text-xs text-muted-foreground">{copy().workspace.page.projectsEmpty}</Text> : null}
                {canAdd() ? <MenuItem testID="draft-add-project" class={MENU_ITEM_CLASS} onSelect={() => store.createProjectForDraft()}>
                  <Icon name="plus" size={14}/><Text class="text-xs text-popover-foreground">{copy().session.chatList.addProject}</Text>
                </MenuItem> : null}
              </Menu>
              {project() ? <Button testID="draft-clear-project" class={clearStyle} disabled={locked()}
                accessibilityLabel={labels().clearProject} tooltip={hint(labels().clearProject)}
                onPress={()=>{menu.set(null);store.chooseDraftLocation(null);projectTrigger?.focus();}}>
                <Icon name="x" size={13} tone="muted" />
              </Button> : null}
            </View>
            {project() ? <View class="flex-row items-center max-w-[384px]">
              <Menu placement="top" align="start" offset={8} popupClass={MENU_POPUP_CLASS + " w-[360px]"}
                onOpen={()=>{if(store.draftFolder() && store.draftOnline())folderRows.get(pathKey(store.spawnCwd()))?.focus();}} onClose={()=>folderRows.clear()}
                open={!locked() && menu() === "folder"} onOpenChange={e => toggle("folder",e.open)}
                trigger={<Button testID="draft-folder-btn" ref={node=>{folderTrigger=node;}} disabled={locked()} class={COMPOSER_PILL + " min-w-0 shrink"}
                  tooltip={hint(store.draftFolder() ? labels().changeFolderTooltip : labels().chooseFolderTooltip)}>
                  <Icon name="folderOpen" size={13} tone="muted" />
                  <Text class="text-foreground text-xs truncate shrink">{store.draftFolder() ? store.spawnCwd() : labels().chooseFolder}</Text>
                </Button>}>
                <Text class="px-2 py-1 text-xs text-muted-foreground">{labels().chooseFolder}</Text>
                {project()?.folders.map((folder,index) => {
                  const path = folder.path || folder.repoRoot || "";
                  return <MenuItem testID={"draft-folder-"+index} class={MENU_ITEM_CLASS} disabled={!store.draftOnline()}
                    ref={rowRef(folderRows,pathKey(path))}
                    accessibilityState={{selected:store.draftFolder()===folder}}
                    onSelect={() => store.chooseDraftLocation(project(), path)}>
                    <Icon name={store.draftFolder() === folder?"check":"folderOpen"} size={14}/>
                    <Text style={{fontFamily:monoFamily()}} class="text-xs text-popover-foreground flex-1">{path}</Text>
                  </MenuItem>;
                })}
                {!project()?.folders.length ? <Text class="px-2 py-1 text-xs text-muted-foreground">{copy().project.panel.noFoldersHere}</Text> : null}
                {canAdd() && !store.draftWriteBlock() ? <MenuItem testID="draft-add-folder" class={MENU_ITEM_CLASS}
                  onSelect={() => adding.set(true)}>
                  <Icon name="plus" size={14}/><Text class="text-xs text-popover-foreground">{labels().addFolder}</Text>
                </MenuItem> : null}
              </Menu>
              {store.draftFolder() ? <Button testID="draft-clear-folder" class={clearStyle} disabled={locked()}
                accessibilityLabel={labels().clearFolder} tooltip={hint(labels().clearFolder)}
                onPress={()=>{menu.set(null);store.chooseDraftLocation(project());folderTrigger?.focus();}}>
                <Icon name="x" size={13} tone="muted" />
              </Button> : null}
            </View> : null}
          </View>
          <AttachmentChips locale={store.settings().locale} files={attachments} disabled={locked}/>

          <View class="px-3 pt-3 pb-1">
            <Input
              accessibilityLabel={labels().messageAria}
              accessibilityDescription={[status()?.text,recoveryNote()].filter(Boolean).join(" ")||undefined}
              pasteBehavior="report" pasteMaxSize={MAX_ATTACHMENT_BYTES}
              onPaste={e=>{if(!locked()) pasteIntoComposer(e,input,attachBlock()?undefined:pickAttachments);}}
              testID="draft-prompt-input" disabled={locked()} readonly={store.assistance.planLocked()}
              ref={node=>{input=node;}} onFocus={()=>focused.set(true)} onBlur={()=>focused.set(false)}
              onSelectionChange={e=>caret.set({text:store.draftText(),pos:e.start})}
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 66, maxHeight: 192 }}
              multiline
              submitBehavior="submit"
              placeholder={labels().placeholder}
              value={store.draftText()}
              onChange={e=>{dismissed.set(false);selected.set(0);list?.scrollTo({y:0});store.draftText.set(e.value);}}
              onSubmit={(e) => submitDraft(e.text)}
            />
          </View>

          {/* Single Bottom Toolbar Row (`COMPOSER_TOOLBAR`) */}
          <View class="px-2 pb-2 flex-row flex-wrap items-center justify-between gap-1">
            <View class="flex-row flex-wrap items-center gap-1 flex-1">
              {/* NSH skips disabled buttons on Tab. Keep their explanation in the tab order. */}
              <View focusable={!locked() && !!attachBlock()} accessibilityLabel={attachBlock()}
                tooltip={attachBlock()?hint(attachBlock()!):undefined}>
                <Button
                  testID="draft-attach-btn" disabled={locked()}
                  accessibilityLabel={labels().attachAria} accessibilityDescription={attachBlock()}
                  accessibilityState={{disabled:locked() || !!attachBlock()}}
                  tooltip={attachBlock()?undefined:
                    <Tooltip placement="top" offset={6} class={TOOLTIP_CLASS}>
                      <Text class="text-popover-foreground text-xs">{labels().attachAria}</Text>
                    </Tooltip>
                  }
                  class={COMPOSER_ICON_BTN+(attachBlock()?" opacity-40":"")}
                  onPress={() => void pickAttachments()}
                >
                  <Icon name="paperclip" size={14} tone="muted" />
                </Button>
              </View>

              <ApprovalPicker store={store} draft/>
              <AssistanceActions store={store}/>
              <View class="flex-1" />
              <ModelEffortPicker store={store} draft label={chosenLabel()} rows={VENDORS.flatMap(v=>store.draftModels(v.id))}/>
            </View>

            {/* Circular 28×28 SendHorizontal button (`COMPOSER_SEND`) */}
            <Button
              testID="spawn-submit-btn"
              accessibilityLabel={labels().sendAria} tooltip={hint(labels().sendAria)}
              class={COMPOSER_SEND}
              disabled={!canSend()}
              onPress={() => submitDraft()}
            >
              <Icon name="sendHorizontal" size={14} tone="primaryFg" />
            </Button>
          </View>
        </View>

        {status() ? <Text testID={status()?.id} role={status()?.alert?"alert":undefined}
          class={"text-xs text-center "+(status()?.error?"text-destructive":"text-muted-foreground")}>
          {status()?.text}
        </Text> : null}
        {recoveryNote() ? <Text testID={store.recovery.error()?undefined:"draft-overflow"}
          accessibilityLiveRegion="polite" class={"text-xs text-center "+(store.recovery.error()?"text-destructive":"text-muted-foreground")}>
          {recoveryNote()}
        </Text> : null}
        {/* Centered RecentFolders pill chips (`spawn-draft-recent-folders.png`) */}
        {alternatives().length > 0 ? (
          <View role="list" accessibilityLabel={labels().recentAria} class="flex-row flex-wrap items-center justify-center gap-1.5 pt-1">
            {alternatives().map(chip => (
              <Button
                testID={"recent-folder-"+chip.path}
                class="px-2.5 py-1 rounded-full max-w-[256px] bg-card border border-border hover:bg-accent disabled:opacity-40"
                disabled={locked()}
                accessibilityLabel={labels().recentChipAria.replace("{{path}}", () => chip.path)}
                tooltip={<Tooltip class={TOOLTIP_CLASS}><View selectable><Text class="text-xs text-popover-foreground">{chip.path}</Text></View></Tooltip>}
                onPress={() => store.chooseRecentFolder(chip)}
              >
                <Text style={{fontFamily:monoFamily()}} class="text-foreground text-xs truncate">{chip.label}</Text>
              </Button>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}
