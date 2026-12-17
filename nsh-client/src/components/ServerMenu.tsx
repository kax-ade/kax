import { computed, openUrl, signal, Text, View } from "nsh";
import { Button, Menu, MenuItem, MenuSeparator, Tooltip } from "nsh/base";
import { connection } from "../../../packages/client/src/i18n/catalogs/en/connection";
import type { KaxStore } from "../store";
import type { RelayAccountSummary } from "../types";
import { Icon, MenuCheck } from "../ui/icons";
import { JoinServer } from "./JoinServer";
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS, MENU_SEP_CLASS, TOOLTIP_CLASS } from "../ui/tokens";

const labels = connection.serverMenu;

function host(account: RelayAccountSummary) {
  try { return new URL(account.relayUrl).host; } catch { return account.relayUrl; }
}

export function ServerMenu(props: { store: KaxStore; hold: (open: boolean) => void }) {
  const { store } = props;
  const accounts = computed(() => store.relayAccounts().filter(account => !account.signedOut));
  const current = computed(() => accounts().find(account => account.accountId === store.relayAccountId()));
  const failedDashboard = signal("");
  const dashboardError = () => current() && current()!.accountId === failedDashboard()
    ? labels.openFailed.replace("{{url}}", host(current()!)) : "";
  const open = signal(false);
  const joining = signal(false);
  const signOutNotice = signal("");
  const tooltip = () => current() ? host(current()!) + " · " + current()!.displayName : labels.triggerTitleNone;

  async function visit(account: RelayAccountSummary) {
    signOutNotice.set("");
    failedDashboard.set("");
    try {
      const url = new URL(account.relayUrl);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
          (await openUrl(account.relayUrl)).opened) {
        if (current()?.accountId === account.accountId) setOpen(false);
        return;
      }
    } catch { /* Keep an actionable error with the server menu. */ }
    if (current()?.accountId === account.accountId) failedDashboard.set(account.accountId);
  }

  function setOpen(value: boolean) {
    if (!value) signOutNotice.set("");
    open.set(value);
    props.hold(value || joining());
  }

  function select(account: RelayAccountSummary) {
    signOutNotice.set("");
    failedDashboard.set("");
    if (store.relayBusy()) return;
    const id = account.accountId;
    if (id === store.relayAccountId() && store.relayState() === "connected") {
      if (store.machineFilter() === "local") {
        store.switchWorkspace("all", store.shared.workspaces()[0]?.workspaceId);
      }
    } else {
      void store.connectRelay(id, true);
    }
  }

  async function signOut(account: RelayAccountSummary) {
    signOutNotice.set("");
    try {
      if (await store.signOut(account)) setOpen(false);
      else signOutNotice.set("Signed out on this device. The server could not confirm revocation.");
    } catch (error) {
      signOutNotice.set(error instanceof Error ? error.message : String(error));
    }
  }

  return <><Menu placement="right" align="end" offset={8}
    open={open()} onOpenChange={e => setOpen(e.open)}
    popupClass={"w-64 " + MENU_POPUP_CLASS}
    trigger={<Button testID="rail-servers" accessibilityLabel={labels.triggerAria}
      class="w-9 h-9 rounded-full bg-background hover:bg-accent items-center justify-center"
      tooltip={<Tooltip placement="right" class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{tooltip()}</Text></Tooltip>}>
      <Text class="text-sm font-medium text-muted-foreground">{current()?.displayName.trim()[0]?.toUpperCase() || "@"}</Text>
    </Button>}>
    <Text class="text-xs text-muted-foreground px-2 py-1">{accounts().length ? labels.serversLabel : labels.noServers}</Text>
    {accounts().map(account => {
      const name = host(account);
      const ambiguous = accounts().some(other => account.accountId !== other.accountId &&
        name === host(other) && account.displayName === other.displayName);
      const who = account.displayName + (ambiguous ? " · " + account.userId : "");
      const checked = () => account.accountId === current()?.accountId;
      return <MenuItem role="menuitemradio" checked={checked()} testID={"server-" + account.accountId}
        accessibilityLabel={labels.switchAria.replace("{{host}}", name).replace("{{who}}", who)}
        disabled={store.relayBusy()} onSelect={() => select(account)} class={MENU_ITEM_CLASS}>
        <MenuCheck selected={checked()} tone="foreground"/>
        <View class="flex-1">
          <Text class="text-xs text-popover-foreground">{name}</Text>
          <Text class="text-xs text-muted-foreground">{labels.rowWho.replace("{{who}}", who)}</Text>
        </View>
      </MenuItem>;
    })}
    <MenuSeparator class={MENU_SEP_CLASS}/>
    <MenuItem testID="server-join" class={MENU_ITEM_CLASS} accessibilityLabel={labels.joinAria}
      disabled={store.relayBusy()} onSelect={() => { joining.set(true); props.hold(true); }}>
      <Icon name="plus" size={14} tone="muted"/>
      <Text class="text-xs text-popover-foreground">{labels.join}</Text>
    </MenuItem>
    <MenuItem class={MENU_ITEM_CLASS} onSelect={() => store.openSettings("account")}>
      <Icon name="settings" size={14} tone="muted"/>
      <Text class="text-xs text-popover-foreground">Account settings</Text>
    </MenuItem>
    {current() ? <MenuItem class={MENU_ITEM_CLASS} closeOnSelect={false}
      accessibilityLabel={labels.dashboardAria.replace("{{host}}", host(current()!))}
      onSelect={() => void visit(current()!)}>
      <Icon name="globe" size={14} tone="muted"/>
      <Text class="text-xs text-popover-foreground">{labels.dashboard}</Text>
    </MenuItem> : null}
    {current() ? <MenuItem class={MENU_ITEM_CLASS} closeOnSelect={false} testID="server-sign-out"
      accessibilityLabel={labels.signOutAria.replace("{{host}}", host(current()!))}
      disabled={store.relayBusy()} onSelect={() => void signOut(current()!)}>
      <Text class="text-xs text-popover-foreground">{labels.signOut}</Text>
    </MenuItem> : null}
    {signOutNotice() || dashboardError() || store.relayError() ?
      <Text class="px-2 text-xs text-destructive">{signOutNotice() || dashboardError() || store.relayError()}</Text> : null}
  </Menu>
    {joining() ? <JoinServer store={store} close={() => { joining.set(false); props.hold(open()); }}/> : null}
  </>;
}
