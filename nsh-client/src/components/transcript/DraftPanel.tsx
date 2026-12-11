import { signal, Text, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator, Tooltip } from "nsh/base";
import {
  foldAttachmentPaths,
  pickAndStageAttachments,
  type StagedAttachment,
} from "../../attachments";
import { FONT_MONO } from "../../fonts";
import type { KaxStore } from "../../store";
import type { PermissionModeName, VendorName } from "../../types";
import { Icon, MenuCheck } from "../../ui/icons";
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
  { id: "gemini", label: "Gemini" },
];

const PERMISSION_MODES: PermissionModeName[] = ["ask", "auto", "plan", "bypass"];

export function DraftPanel(props: { store: KaxStore }) {
  const { store } = props;
  const customFolderOpen = signal<boolean>(false);
  const attachments = signal<StagedAttachment[]>([]);
  const attachError = signal<string | null>(null);

  const folderLabel = () => {
    const cwd = store.spawnCwd().trim();
    if (!cwd) return "Choose folder";
    return basenameOf(cwd);
  };

  const vendorLabel = () =>
    VENDORS.find((v) => v.id === store.spawnVendor())?.label ?? store.spawnVendor();

  const modelsForVendor = () => {
    const v = store.spawnVendor();
    const list = store.machineModels().filter((m) => m.vendor === v);
    return list.length > 0 ? list : [{ id: "default", vendor: v, label: "Default" }];
  };

  const canSend = () =>
    (store.connectionState() === "connected" || store.relayState() === "connected") &&
    store.spawnCwd().trim().length > 0;

  async function pickAttachments() {
    attachError.set(null);
    try {
      const { staged, error } = await pickAndStageAttachments(store.spawnCwd());
      if (staged.length > 0) {
        attachments.update((prev) => [...prev, ...staged]);
      }
      if (error) {
        attachError.set(error);
      }
    } catch (err) {
      attachError.set(err instanceof Error ? err.message : "Could not attach files");
    }
  }

  function submitDraft(explicitText?: string) {
    if (!canSend()) return;
    const base = (explicitText ?? store.draftText()).trim();
    const files = attachments();
    const combined = foldAttachmentPaths(base, files);
    attachments.set([]);
    attachError.set(null);
    store.spawnNewSession(combined || undefined);
  }

  return (
    <View testID="draft-session-pane" class="flex-1 items-center justify-center p-6">
      <View class="w-full max-w-[680px] items-center gap-4">
        {/* Centered display prompt heading (`spawn-draft-recent-folders.png`) */}
        <Text class="text-foreground text-2xl font-semibold tracking-tight text-center">
          What are we working on?
        </Text>

        {/* Single Unified COMPOSER_CARD (`composer-chrome.ts`) */}
        <View class={`w-full ${COMPOSER_CARD}`}>
          {/* Removable attachment chips (`AttachmentChips` parity) */}
          {attachments().length > 0 ? (
            <View class="px-3 pt-2.5 flex-row flex-wrap gap-1.5">
              {attachments().map((att) => (
                <View class="px-2 py-0.5 rounded-md bg-accent flex-row items-center gap-1.5">
                  <Icon name="fileCode" size={12} tone="muted" />
                  <Text class="text-foreground text-xs max-w-[180px] truncate">{att.name}</Text>
                  <Button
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
              testID="draft-prompt-input"
              class="w-full bg-transparent text-foreground text-sm"
              style={{ minHeight: 72, maxHeight: 192 }}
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
                testID="spawn-cwd-input"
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
                testID="draft-attach-btn"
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

              {/* Folder picker pill (`DraftFolderPicker`) */}
              <Menu
                placement="top"
                align="start"
                offset={4}
                popupClass={`w-72 ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-folder-btn" class={COMPOSER_PILL}>
                    <Icon name="folder" size={13} tone="muted" />
                    <Text class="text-foreground text-xs truncate max-w-[160px]">
                      {folderLabel()}
                    </Text>
                    <Icon name="chevronDown" size={12} tone="muted" />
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
                  testID="draft-custom-folder-item"
                  class={MENU_ITEM_CLASS}
                  onSelect={() => customFolderOpen.set(true)}
                >
                  <Icon name="pencil" size={13} tone="muted" />
                  <Text class="text-popover-foreground text-xs">Enter folder path...</Text>
                </MenuItem>
              </Menu>

              {/* Provider picker pill */}
              <Menu
                placement="top"
                align="start"
                offset={4}
                popupClass={`w-40 ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-provider-btn" class={COMPOSER_PILL}>
                    <Icon name="cpu" size={13} tone="muted" />
                    <Text class="text-muted-foreground text-xs">{vendorLabel()}</Text>
                    <Icon name="chevronDown" size={12} tone="muted" />
                  </Button>
                }
              >
                {VENDORS.map((vendor) => (
                  <MenuItem
                    testID={`draft-vendor-${vendor.id}`}
                    class={MENU_ITEM_CLASS}
                    onSelect={() => {
                      store.spawnVendor.set(vendor.id);
                      store.draftModel.set("default");
                    }}
                  >
                    <MenuCheck selected={store.spawnVendor() === vendor.id} />
                    <Text class="text-popover-foreground text-xs">{vendor.label}</Text>
                  </MenuItem>
                ))}
              </Menu>

              {/* Model picker pill */}
              <Menu
                placement="top"
                align="start"
                offset={4}
                popupClass={`w-52 ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-model-btn" class={COMPOSER_PILL}>
                    <Text class="text-muted-foreground text-xs truncate max-w-[120px]">
                      {store.draftModel() === "default" ? "Model" : store.draftModel()}
                    </Text>
                    <Icon name="chevronDown" size={12} tone="muted" />
                  </Button>
                }
              >
                {modelsForVendor().map((m) => (
                  <MenuItem
                    class={MENU_ITEM_CLASS}
                    onSelect={() => store.draftModel.set(m.id)}
                  >
                    <MenuCheck selected={store.draftModel() === m.id} />
                    <Text class="text-popover-foreground text-xs truncate flex-1">
                      {m.label || m.id}
                    </Text>
                  </MenuItem>
                ))}
              </Menu>

              {/* Permission mode pill */}
              <Menu
                placement="top"
                align="start"
                offset={4}
                popupClass={`w-40 ${MENU_POPUP_CLASS}`}
                trigger={
                  <Button testID="draft-permission-btn" class={COMPOSER_PILL}>
                    <Icon name="shield" size={13} tone="muted" />
                    <Text class="text-muted-foreground text-xs capitalize">
                      {store.draftPermissionMode()}
                    </Text>
                    <Icon name="chevronDown" size={12} tone="muted" />
                  </Button>
                }
              >
                {PERMISSION_MODES.map((mode) => (
                  <MenuItem
                    class={MENU_ITEM_CLASS}
                    onSelect={() => store.draftPermissionMode.set(mode)}
                  >
                    <MenuCheck selected={store.draftPermissionMode() === mode} />
                    <Text class="text-popover-foreground text-xs capitalize">{mode}</Text>
                  </MenuItem>
                ))}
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
        ) : !store.spawnCwd().trim() ? (
          <Text class="text-muted-foreground text-xs text-center">
            Choose a folder to start a new chat.
          </Text>
        ) : null}

        {/* Centered RecentFolders pill chips (`spawn-draft-recent-folders.png`) */}
        {store.recentFolders().length > 0 ? (
          <View class="flex-row flex-wrap items-center justify-center gap-1.5 pt-1">
            {store.recentFolders().map((folder) => (
              <Button
                class={
                  store.spawnCwd() === folder
                    ? "px-3 py-1 rounded-full bg-accent border border-input/60"
                    : "px-3 py-1 rounded-full bg-transparent border border-border hover:bg-accent"
                }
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
