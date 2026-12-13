import { signal, Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, Tooltip } from "nsh/base";
import {
  foldAttachmentPaths,
  pickAndStageAttachments,
} from "../../attachments";
import { session } from "../../../../packages/client/src/i18n/catalogs/en/session";
import { FONT_MONO } from "../../fonts";
import type { KaxStore } from "../../store";
import type { PermissionModeName, VendorName } from "../../types";
import { Icon, MenuCheck } from "../../ui/icons";
import { ProviderIcon } from "../../ui/ProviderIcon";
import {
  COMPOSER_CARD,
  COMPOSER_ICON_BTN,
  COMPOSER_PILL,
  COMPOSER_SEND,
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  TOOLTIP_CLASS,
} from "../../ui/tokens";
import { spawn } from "../../../../packages/client/src/i18n/catalogs/en/spawn";
import { DraftAddFolderDialog } from "./DraftAddFolderDialog";
import { pathKey, writable } from "../../projects";

const VENDORS: { id: VendorName; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Antigravity" },
];

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

export function DraftPanel(props: { store: KaxStore }) {
  const { store } = props;
  const project = store.draftProject;
  const attachments = store.draftFiles;
  const attachError = store.draftAttachError;

  const labels = spawn.draft;
  const menu = store.draftLocationMenu;
  const adding = signal(false);
  function toggle(which: "project" | "folder", open: boolean) {
    if (open) menu.set(which);
    else if (menu() === which) menu.set(null);
  }
  const clearStyle = "w-6 h-6 items-center justify-center rounded-full hover:bg-accent";
  const canAdd = () => store.shared.selected()
    ? store.shared.workspaces().some(w => w.workspaceId === store.shared.selected() && writable(w))
    : store.spawnOrigin() === "local" && store.draftOnline();
  const models = (vendor: VendorName) => {
    const rows = store.machineModels().filter(m => m.vendor === vendor);
    return rows.some(m => m.id === "default") ? rows : [{ id: "default", label: "Default", vendor }, ...rows];
  };
  const chosenLabel = () => models(store.spawnVendor()).find(m => m.id === store.draftModel())?.label || store.draftModel();
  const alternatives = store.recentFolders;
  const canSend = () =>
    !store.spawning() && !store.draftBlock() &&
    !!store.draftFolder() && (!!store.draftText().trim() || attachments().length > 0);

  async function pickAttachments() {
    attachError.set(null);
    const target = attachments.key();
    try {
      const { staged, error } = await pickAndStageAttachments(store.spawnCwd());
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
    if (!canSend()) return;
    const base = (explicitText ?? store.draftText()).trim();
    const files = attachments();
    const combined = foldAttachmentPaths(base, files);
    attachError.set(null);
    void store.spawnNewSession(combined || undefined);
  }

  return (
    <View testID="draft-session-pane" class="flex-1 items-center justify-center p-6">
      {adding() ? <DraftAddFolderDialog store={store} close={picked => {
        adding.set(false);
        if (!picked) menu.set("folder");
      }}/> : null}
      <View class="w-full max-w-[672px] items-center gap-5">
        {/* Centered display prompt heading (`spawn-draft-recent-folders.png`) */}
        <Text class="text-foreground text-2xl font-semibold tracking-tight text-center">
          What are we working on?
        </Text>

        {/* Single Unified COMPOSER_CARD (`composer-chrome.ts`) */}
        <View testID="draft-card" class={`w-full ${COMPOSER_CARD}`}>
          <View class="flex-row flex-wrap items-center gap-1.5 px-2 pt-2">
            <View class="flex-row items-center max-w-[192px]">
              <Menu placement="top" align="start" offset={8} popupClass={MENU_POPUP_CLASS + " w-[360px]"}
                open={menu() === "project"} onOpenChange={e => toggle("project",e.open)}
                trigger={<Button testID="draft-project-btn" disabled={store.spawning()} class={COMPOSER_PILL + " shrink min-w-0"}
                  tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{project() ? labels.changeProjectTooltip : labels.chooseProjectTooltip}</Text></Tooltip>}>
                  <Icon name="folder" size={13} tone="muted" />
                  <Text class="text-foreground text-xs truncate shrink">{project()?.root.name || labels.chooseProject}</Text>
                </Button>}>
                <Text class="px-2 py-1 text-xs text-muted-foreground">{labels.chooseProject}</Text>
                {store.draftGroups().map((entry,index) => (
                  <MenuItem testID={"draft-project-"+index} class={MENU_ITEM_CLASS}
                    onSelect={() => { if (entry.key !== project()?.key) store.chooseDraftLocation(entry); }}>
                    <MenuCheck selected={project()?.key === entry.key} />
                    <Text class="text-xs text-popover-foreground flex-1 truncate">{entry.root.name}</Text>
                  </MenuItem>
                ))}
                {!store.draftGroups().length ? <Text class="px-2 py-1 text-xs text-muted-foreground">No projects yet.</Text> : null}
                {canAdd() ? <MenuItem testID="draft-add-project" class={MENU_ITEM_CLASS} onSelect={() => store.createProjectForDraft()}>
                  <Icon name="plus" size={14}/><Text class="text-xs text-popover-foreground">Add project</Text>
                </MenuItem> : null}
              </Menu>
              {project() ? <Button testID="draft-clear-project" class={clearStyle} disabled={store.spawning()}
                accessibilityLabel={labels.clearProject} onPress={() => store.chooseDraftLocation(null)}>
                <Icon name="x" size={13} tone="muted" />
              </Button> : null}
            </View>
            {project() ? <View class="flex-row items-center max-w-[340px]">
              <Menu placement="top" align="start" offset={8} popupClass={MENU_POPUP_CLASS + " w-[360px]"}
                open={menu() === "folder"} onOpenChange={e => toggle("folder",e.open)}
                trigger={<Button testID="draft-folder-btn" disabled={store.spawning()} class={COMPOSER_PILL + " min-w-0 shrink"}
                  tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{store.draftFolder() ? store.spawnCwd() : labels.chooseFolderTooltip}</Text></Tooltip>}>
                  <Icon name="folderOpen" size={13} tone="muted" />
                  <Text class="text-foreground text-xs truncate shrink">{store.draftFolder() ? store.spawnCwd() : labels.chooseFolder}</Text>
                </Button>}>
                <Text class="px-2 py-1 text-xs text-muted-foreground">{labels.chooseFolder}</Text>
                {project()?.folders.map((folder,index) => {
                  const path = folder.path || folder.repoRoot || "";
                  return <MenuItem testID={"draft-folder-"+index} class={MENU_ITEM_CLASS} disabled={!store.draftOnline()}
                    onSelect={() => store.chooseDraftLocation(project(), path)}>
                    <MenuCheck selected={store.draftFolder() === folder}/>
                    <Text style={{fontFamily:FONT_MONO}} class="text-xs text-popover-foreground flex-1">{path}</Text>
                  </MenuItem>;
                })}
                {!project()?.folders.length ? <Text class="px-2 py-1 text-xs text-muted-foreground">No folders on this machine.</Text> : null}
                {canAdd() && !store.draftBlock() ? <MenuItem testID="draft-add-folder" class={MENU_ITEM_CLASS}
                  onSelect={() => adding.set(true)}>
                  <Icon name="plus" size={14}/><Text class="text-xs text-popover-foreground">{labels.addFolder}</Text>
                </MenuItem> : null}
              </Menu>
              {store.draftFolder() ? <Button testID="draft-clear-folder" class={clearStyle} disabled={store.spawning()}
                accessibilityLabel={labels.clearFolder} onPress={() => store.chooseDraftLocation(project())}>
                <Icon name="x" size={13} tone="muted" />
              </Button> : null}
            </View> : null}
          </View>
          {/* Removable attachment chips (`AttachmentChips` parity) */}
          {attachments().length > 0 ? (
            <View class="px-3 pt-2.5 flex-row flex-wrap gap-1.5">
              {attachments().map((att) => (
                <View class="px-2 py-0.5 rounded-md bg-accent flex-row items-center gap-1.5">
                  <Icon name="fileCode" size={12} tone="muted" />
                  <Text class="text-foreground text-xs max-w-[180px] truncate">{att.name}</Text>
                  <Button
                    disabled={store.spawning()}
                    accessibilityLabel={`Remove ${att.name}`}
                    class="w-4 h-4 rounded items-center justify-center hover:bg-row-selected"
                    onPress={() =>
                      attachments.update((prev) => prev.filter((item) => item.id !== att.id))
                    }
                  >
                    <Icon name="x" size={10} tone="muted" />
                  </Button>
                </View>
              ))}
            </View>
          ) : null}

          <View class="px-3 pt-3 pb-1">
            <Input
              testID="draft-prompt-input" disabled={store.spawning()}
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 66, maxHeight: 192 }}
              multiline
              submitBehavior="submit"
              placeholder="Ask anything"
              value={store.draftText()}
              onChange={(e) => store.draftText.set(e.value)}
              onSubmit={(e) => submitDraft(e.text)}
            />
          </View>

          {/* Single Bottom Toolbar Row (`COMPOSER_TOOLBAR`) */}
          <View class="px-2 pb-2 flex-row flex-wrap items-center justify-between gap-1">
            <View class="flex-row flex-wrap items-center gap-1 flex-1">
              <Button
                testID="draft-attach-btn" disabled={store.spawning()}
                accessibilityLabel="Attach files"
                tooltip={
                  <Tooltip placement="top" offset={6} class={TOOLTIP_CLASS}>
                    <Text class="text-popover-foreground text-xs">Attach files</Text>
                  </Tooltip>
                }
                class={COMPOSER_ICON_BTN}
                onPress={() => void pickAttachments()}
              >
                <Icon name="paperclip" size={14} tone="muted" />
              </Button>

              {/* Permission mode pill */}
              <Menu
                placement="top"
                align="start"
                offset={4}
                popupClass={`w-40 ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-permission-btn" disabled={store.spawning()} class={COMPOSER_PILL}>
                    <Icon name="shield" size={13} tone="muted" />
                    <Text class="text-foreground text-xs">
                      {session.permissions[store.draftPermissionMode()]}
                    </Text>
                    <Icon name="chevronUp" size={12} tone="muted" />
                  </Button>
                }
              >
                {PERMISSION_MODES.map((mode) => (
                  <MenuItem
                    class={MENU_ITEM_CLASS}
                    onSelect={() => store.draftPermissionMode.set(mode)}
                  >
                    <MenuCheck selected={store.draftPermissionMode() === mode} />
                    <Text class="text-popover-foreground text-xs">{session.permissions[mode]}</Text>
                  </MenuItem>
                ))}
              </Menu>
              <View class="flex-1" />
              <Menu
                placement="top"
                align="end"
                offset={4}
                popupClass={`w-[300px] ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-model-btn" disabled={store.spawning()} class={`${COMPOSER_PILL} shrink min-w-0`}>
                    <ProviderIcon vendor={store.spawnVendor()} />
                    <Text class="text-foreground text-xs shrink truncate max-w-[140px]">{chosenLabel()}</Text>
                    <Icon name="chevronUp" size={12} tone="muted" />
                  </Button>
                }
              >
                {VENDORS.map(vendor => models(vendor.id).map(model => (
                  <MenuItem
                    testID={`draft-model-${vendor.id}-${model.id}`}
                    class={MENU_ITEM_CLASS}
                    onSelect={() => {
                      store.spawnVendor.set(vendor.id);
                      store.draftModel.set(model.id);
                    }}
                  >
                    <MenuCheck selected={store.spawnVendor() === vendor.id && store.draftModel() === model.id} />
                    <ProviderIcon vendor={vendor.id} />
                    <Text class="text-popover-foreground text-xs truncate flex-1">
                      {`${vendor.label} · ${model.label || model.id}`}
                    </Text>
                  </MenuItem>
                )))}
              </Menu>
            </View>

            {/* Circular 28×28 SendHorizontal button (`COMPOSER_SEND`) */}
            <Button
              testID="spawn-submit-btn"
              accessibilityLabel="Start chat"
              class={COMPOSER_SEND}
              disabled={!canSend()}
              onPress={() => submitDraft()}
            >
              <Icon name="sendHorizontal" size={14} tone="primaryFg" />
            </Button>
          </View>
        </View>

        {/* Quiet status / attachment hint */}
        {attachError() ? (
          <Text class="text-destructive text-xs text-center">{attachError()}</Text>
        ) : store.draftError() || store.draftBlock() || store.spawning() ? (
          <Text testID="draft-status" class="text-muted-foreground text-xs text-center">
            {store.draftError() || store.draftBlock() || "Starting chat…"}
          </Text>
        ) : !store.draftFolder() ? (
          <Text class="text-muted-foreground text-xs text-center">
            {project() ? "Choose a folder to start a new chat." : "Choose a project to start a new chat."}
          </Text>
        ) : null}

        {/* Centered RecentFolders pill chips (`spawn-draft-recent-folders.png`) */}
        {alternatives().length > 0 ? (
          <View class="flex-row flex-wrap items-center justify-center gap-1.5 pt-1">
            {alternatives().map(chip => (
              <Button
                class="px-2.5 py-1 rounded-full max-w-[256px] bg-card border border-border hover:bg-accent"
                disabled={store.spawning()}
                accessibilityLabel={labels.recentChipAria.replace("{{path}}", () => chip.path)}
                tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{chip.path}</Text></Tooltip>}
                onPress={() => {
                  const entry = store.draftGroups().find(p => p.folders.some(f => pathKey(f.path || f.repoRoot || "") === pathKey(chip.path)));
                  if (entry) store.chooseDraftLocation(entry, chip.path);
                }}
              >
                <Text style={{fontFamily:FONT_MONO}} class="text-foreground text-xs truncate">{chip.label}</Text>
              </Button>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}
