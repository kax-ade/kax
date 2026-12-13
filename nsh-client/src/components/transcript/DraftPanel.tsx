import { signal, Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator, Tooltip } from "nsh/base";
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
  MENU_SEP_CLASS,
  TOOLTIP_CLASS,
} from "../../ui/tokens";
import { basenameOf } from "../../workspace";

const VENDORS: { id: VendorName; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Antigravity" },
];

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

export function DraftPanel(props: { store: KaxStore }) {
  const { store } = props;
  const customFolderOpen = signal<boolean>(false);
  const attachments = store.draftFiles;
  const attachError = store.draftAttachError;

  const folderLabel = () => store.spawnCwd().trim() || "Choose folder";
  const models = (vendor: VendorName) => {
    const rows = store.machineModels().filter(m => m.vendor === vendor);
    return rows.some(m => m.id === "default") ? rows : [{ id: "default", label: "Default", vendor }, ...rows];
  };
  const chosenLabel = () => models(store.spawnVendor()).find(m => m.id === store.draftModel())?.label || store.draftModel();
  const alternatives = () => store.recentFolders().filter(path => path !== store.spawnCwd());
  const canSend = () =>
    !store.spawning() && !store.draftBlock() &&
    store.spawnCwd().trim().length > 0 && (!!store.draftText().trim() || attachments().length > 0);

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
      <View class="w-full max-w-[672px] items-center gap-5">
        {/* Centered display prompt heading (`spawn-draft-recent-folders.png`) */}
        <Text class="text-foreground text-2xl font-semibold tracking-tight text-center">
          What are we working on?
        </Text>

        {/* Single Unified COMPOSER_CARD (`composer-chrome.ts`) */}
        <View testID="draft-card" class={`w-full ${COMPOSER_CARD}`}>
          <View class="flex-row items-center px-2 pt-2">
              {/* Folder picker pill (`DraftFolderPicker`) */}
              <Menu
                placement="bottom"
                align="start"
                offset={4}
                popupClass={`w-72 ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-folder-btn" disabled={store.spawning()} class={COMPOSER_PILL}>
                    <Icon name="folderOpen" size={13} tone="muted" />
                    <Text class="text-foreground text-xs truncate max-w-[244px]">
                      {folderLabel()}
                    </Text>
                    {!store.spawnCwd() || store.draftProject() ? <Icon name="chevronDown" size={12} tone="muted" /> : null}
                  </Button>
                }
              >
                {store.recentFolders().map((folder) => {
                  const selected = store.spawnCwd() === folder;
                  return (
                    <MenuItem
                      class={MENU_ITEM_CLASS}
                      onSelect={() => {
                        store.spawnCwd.set(folder);
                        customFolderOpen.set(false);
                      }}
                    >
                      <MenuCheck selected={selected} />
                      <View class="flex-1 flex-col">
                        <Text class="text-popover-foreground text-xs font-medium truncate">
                          {basenameOf(folder)}
                        </Text>
                        <Text
                          style={{ fontFamily: FONT_MONO }}
                          class="text-muted-foreground text-[10px] truncate"
                        >
                          {folder}
                        </Text>
                      </View>
                    </MenuItem>
                  );
                })}
                {store.recentFolders().length > 0 ? (
                  <MenuSeparator class={MENU_SEP_CLASS} />
                ) : null}
                <MenuItem
                  testID="draft-custom-folder-item" disabled={store.spawning()}
                  class={MENU_ITEM_CLASS}
                  onSelect={() => customFolderOpen.set(true)}
                >
                  <Icon name="pencil" size={13} tone="muted" />
                  <Text class="text-popover-foreground text-xs">Enter folder path...</Text>
                </MenuItem>
              </Menu>
              {store.spawnCwd() ? (
                <Button class="w-5 h-5 items-center justify-center rounded hover:bg-accent" disabled={store.spawning()} accessibilityLabel="Remove folder" onPress={() => store.spawnCwd.set("")}>
                  <Icon name="x" size={12} tone="muted" />
                </Button>
              ) : null}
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

          {/* Optional custom path entry opened from Folder menu ("Enter folder path...") */}
          {customFolderOpen() ? (
            <View class="mx-3 mb-2 px-2.5 py-1.5 rounded-md bg-background flex-row items-center gap-2">
              <Icon name="folder" size={13} tone="muted" />
              <Input
                testID="spawn-cwd-input" disabled={store.spawning()}
                style={{ fontFamily: FONT_MONO }}
                class="flex-1 bg-transparent text-foreground text-xs"
                placeholder="Enter folder path (e.g. D:/project)"
                value={store.spawnCwd()}
                onChange={(e) => store.spawnCwd.set(e.value)}
                onSubmit={() => {
                  customFolderOpen.set(false);
                }}
              />
              <Button
                class="px-2 py-0.5 rounded hover:bg-accent"
                onPress={() => customFolderOpen.set(false)}
              >
                <Text class="text-muted-foreground text-xs">Done</Text>
              </Button>
            </View>
          ) : null}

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
        ) : !store.spawnCwd().trim() ? (
          <Text class="text-muted-foreground text-xs text-center">
            Choose a folder to start a new chat.
          </Text>
        ) : null}

        {/* Centered RecentFolders pill chips (`spawn-draft-recent-folders.png`) */}
        {alternatives().length > 0 ? (
          <View class="flex-row flex-wrap items-center justify-center gap-1.5 pt-1">
            {alternatives().map((folder) => (
              <Button
                class="px-3 py-1 rounded-full bg-transparent border border-border hover:bg-accent"
                disabled={store.spawning()}
                onPress={() => store.spawnCwd.set(folder)}
              >
                <Text class="text-foreground text-xs">{basenameOf(folder)}</Text>
              </Button>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}
