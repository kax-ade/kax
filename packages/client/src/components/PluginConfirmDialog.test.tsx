/**
 * The host's confirmation for a plugin asking to open a web address (`cadre-plugin-bridge.openExternal`,
 * #1103), and the two exemptions it must not inherit from the ordinary confirm.
 *
 * What a person must be able to read before saying yes is the destination, so the cases here pin
 * that the dialog shows the **exact** address the bridge will open (host first, then the whole URL,
 * as text), that it offers no "allow for this chat", and that neither a standing grant nor the
 * Settings bypass answers it in their place.
 */

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { TRIPO_CONFIRM_EFFECT, PLUGIN_GESTURE_COOLDOWN_MS, confirmPluginAction, grantStandingConsent, pluginConfirmPending, resetPluginConfirm } from "../plugins/pluginConfirm.js";
import { PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD } from "../plugins/pluginBridgeOpen.js";
import type { PluginConfirmRequest } from "../workbench/pluginBridge.js";
import { PluginConfirmDialog, destinationOf } from "./PluginConfirmDialog.js";

const URL = "https://example.com/pulls/7?tab=files";

function question(over: Partial<PluginConfirmRequest> = {}): PluginConfirmRequest {
  return {
    nonce: "q-1", pluginId: "cadre.example", contributionId: "cadre.example.section", instanceId: "i-1",
    machineId: "m-1", sessionId: "s-1", method: PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD, params: { url: URL }, effect: "gesture",
    ...over,
  };
}

const OPEN_URL_LABEL = { pluginName: "Example", effectLabel: "plugin.confirm.effectOpenUrl" };

function mount() {
  const store = createSessionStore();
  // The dialog refuses a question about a machine that is not here, so the one it names must be.
  store.getState().setMachines([{ machineId: "m-1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  render(<AppProvider value={{ store, controller: {} as unknown as Controller }}><PluginConfirmDialog /></AppProvider>);
}

afterEach(() => { resetPluginConfirm(); });

it('shows the complete Tripo request and financial source despite standing consent',()=>{
 mount();grantStandingConsent('cadre.tripo','s-1');const text='Account: original Tripo\nPUBLIC\n'+ '完整模型 '.repeat(1000)+'\nExact funding: original accepted message';
 act(()=>{void confirmPluginAction(question({pluginId:'cadre.tripo',method:'tripo.owner-review',params:{text}}),{pluginName:'Tripo Membership',effectLabel:TRIPO_CONFIRM_EFFECT});});
 expect(screen.getByText('Review Tripo account work')).toBeTruthy();expect(screen.getByText((_content,node)=>node?.tagName==='P'&&node.textContent===text)).toBeTruthy();expect(screen.getByRole('note').textContent).toContain('cannot approve Tripo credits');expect(screen.queryByRole('button',{name:'Allow for this chat'})).toBeNull();
});

it("describes a purchase and future-spending boundary in the host dialog", () => {
  mount();
  act(() => { void confirmPluginAction(question({pluginId:"cadre.gear-zero-assets",method:"assets.purchase",params:{text:"Spend exactly 6 Gear Zero coins"}}), {pluginName:"Gear Zero Assets",effectLabel:"plugin.confirm.effectPurchase"}); });
  expect(screen.getByText("Confirm Gear Zero Assets purchase")).toBeTruthy();
  expect(screen.getByRole("note").textContent).toMatch(/does not approve future spending/);
  expect(screen.getByText("Buy account ownership of this asset at the exact coin price shown.")).toBeTruthy();
  expect(screen.queryByRole("button",{name:"Allow for this chat"})).toBeNull();
});

it("states that finite allowance grants permit future generation while keeping agent approvals", () => {
  mount();
  act(() => { void confirmPluginAction(question({pluginId:"cadre.gear-zero-assets",method:"generation.grant",params:{text:"Set total to 50 coins"}}), {pluginName:"Gear Zero Assets",effectLabel:"plugin.confirm.effectAllowance"}); });
  expect(screen.getByText("Confirm Gear Zero Assets generation allowance")).toBeTruthy();
  expect(screen.getByText("Authorize the finite total shown for the named generation budget and account.")).toBeTruthy();
  expect(screen.getByRole("button",{name:"Set allowance"})).toBeTruthy();
  expect(screen.queryByRole("button",{name:"Allow once"})).toBeNull();
  expect(screen.getByRole("note").textContent).toMatch(/Future generations can use this allowance/);
  expect(screen.getByRole("note").textContent).toMatch(/already admitted requests may still charge/);
  expect(screen.queryByRole("button",{name:"Allow for this chat"})).toBeNull();
});

it("shows the complete unlimited Settings review with an explicit financial decision", () => {
  mount();
  const text = `NO TOTAL COIN LIMIT\n${"Account detail ".repeat(200)}\nReal account balance still applies.`;
  act(() => { void confirmPluginAction(question({ method: "settings.automaticSpending", params: { text } }), { pluginName: "Gear Zero Assets", effectLabel: "plugin.confirm.effectAutomaticSpending" }); });
  expect(screen.getByRole("heading", { name: "Enable unlimited Gear Zero spending?" })).toBeTruthy();
  expect(screen.getByText(/NO TOTAL COIN LIMIT/).textContent).toBe(text);
  expect(screen.getByRole("button", { name: "Enable unlimited automatic spending" })).toBeTruthy();
  expect(screen.getByRole("note").textContent).toContain("without another coin-budget review");
  expect(screen.queryByRole("button", { name: "Allow for this chat" })).toBeNull();
});

describe("the open-a-web-address confirmation", () => {
  it("shows the exact destination, host first, and opens only on the host's own button", async () => {
    mount();
    let answer: Promise<boolean> | undefined;
    act(() => { answer = confirmPluginAction(question(), OPEN_URL_LABEL); });
    expect(screen.getByTestId("plugin-confirm-destination-host").textContent).toBe("example.com");
    expect(screen.getByTestId("plugin-confirm-destination-url").textContent).toBe(URL);
    expect(screen.getByText("Example wants to open a web address")).toBeTruthy();
    // No standing grant is offered: a "yes" is about this address, not about the next one.
    expect(screen.queryByRole("button", { name: "Allow for this chat" })).toBeNull();
    // The ordinary limit sentence says Settings can turn confirmations off -- untrue here.
    expect(screen.getByRole("note").textContent).toMatch(/every time/);
    await userEvent.click(screen.getByRole("button", { name: "Open in browser" }));
    await expect(answer).resolves.toBe(true);
  });

  it("refuses when the person declines", async () => {
    mount();
    let answer: Promise<boolean> | undefined;
    act(() => { answer = confirmPluginAction(question(), OPEN_URL_LABEL); });
    await userEvent.click(screen.getByRole("button", { name: "Don't allow" }));
    await expect(answer).resolves.toBe(false);
  });

  it("will not offer to open an address it cannot describe", () => {
    mount();
    act(() => { void confirmPluginAction(question({ params: { url: "javascript:alert(1)" } }), OPEN_URL_LABEL); });
    expect(screen.queryByTestId("plugin-confirm-destination")).toBeNull();
    expect((screen.getByRole("button", { name: "Open in browser" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the ordinary dialog's standing grant for an ordinary confirm", () => {
    mount();
    act(() => { void confirmPluginAction(question({ method: "host.sendAgent", params: { text: "hi" }, effect: "confirm" }), { pluginName: "Example", effectLabel: "plugin.confirm.effectSendInput" }); });
    expect(screen.getByRole("button", { name: "Allow for this chat" })).toBeTruthy();
    expect(screen.queryByTestId("plugin-confirm-destination")).toBeNull();
  });
});

describe("a gesture is never answered on a person's behalf", () => {
  it("is asked even when the plugin holds a standing grant for this chat", () => {
    grantStandingConsent("cadre.example", "s-1");
    // The ordinary confirm is answered by the grant without a dialog ...
    void confirmPluginAction(question({ effect: "confirm", method: "host.sendAgent" }), OPEN_URL_LABEL);
    expect(pluginConfirmPending()).toBeUndefined();
    // ... the gesture is not.
    void confirmPluginAction(question(), OPEN_URL_LABEL);
    expect(pluginConfirmPending()?.method).toBe(PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD);
  });

  it("never records a standing grant, whatever the surface passes", async () => {
    const answer = confirmPluginAction(question(), OPEN_URL_LABEL);
    pluginConfirmPending()!.finish(true, true);
    await expect(answer).resolves.toBe(true);
    // A second address is asked again.
    void confirmPluginAction(question({ nonce: "q-2" }), OPEN_URL_LABEL);
    expect(pluginConfirmPending()?.nonce).toBe("q-2");
  });
});

describe("a declined address buys a quiet spell from that plugin", () => {
  it("refuses the same plugin's next address unasked for the cooldown, and asks again after it", async () => {
    vi.useFakeTimers();
    try {
      const first = confirmPluginAction(question(), OPEN_URL_LABEL);
      pluginConfirmPending()!.finish(false);
      await expect(first).resolves.toBe(false);
      // Straight back with another: refused without a dialog, so a frame cannot re-raise it in a loop.
      await expect(confirmPluginAction(question({ nonce: "q-2" }), OPEN_URL_LABEL)).resolves.toBe(false);
      expect(pluginConfirmPending()).toBeUndefined();
      // Another plugin is not held to this one's refusal.
      void confirmPluginAction(question({ nonce: "q-3", pluginId: "cadre.other" }), OPEN_URL_LABEL);
      expect(pluginConfirmPending()?.pluginId).toBe("cadre.other");
      pluginConfirmPending()!.finish(true);
      vi.advanceTimersByTime(PLUGIN_GESTURE_COOLDOWN_MS);
      void confirmPluginAction(question({ nonce: "q-4" }), OPEN_URL_LABEL);
      expect(pluginConfirmPending()?.nonce).toBe("q-4");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hold an ordinary confirm to it", () => {
    const first = confirmPluginAction(question(), OPEN_URL_LABEL);
    pluginConfirmPending()!.finish(false);
    void first;
    void confirmPluginAction(question({ nonce: "q-2", method: "host.sendAgent", effect: "confirm" }), OPEN_URL_LABEL);
    expect(pluginConfirmPending()?.nonce).toBe("q-2");
  });
});

describe("destinationOf", () => {
  it("splits a normalised address for display, and refuses anything the bridge would refuse", () => {
    expect(destinationOf({ url: URL })).toEqual({ host: "example.com", url: URL });
    expect(destinationOf({ url: "https://example.com:8443/x" })).toEqual({ host: "example.com:8443", url: "https://example.com:8443/x" });
    expect(destinationOf({ url: "file:///etc/passwd" })).toBeUndefined();
    expect(destinationOf({ url: "https://github.com@evil.example/" })).toBeUndefined();
    expect(destinationOf(undefined)).toBeUndefined();
  });
});

describe("the build-and-preview confirmation", () => {
  const label = {pluginName: "Game Preview", effectLabel: "plugin.confirm.effectBuildPreview"};
  it("shows a complete long quote as text, warns about hooks and downloads, and grants once", async () => {
    mount();
    const quote = "<script>untrusted</script>" + "x".repeat(4096) + " END OF BUILD SCRIPT";
    let answer: Promise<boolean> | undefined;
    act(() => {answer = confirmPluginAction(question({method:"host.build",params:{text:quote}}),label);});
    expect(screen.getByText(quote).textContent).toBe(quote);
    expect(document.querySelector("[role=dialog] script")).toBeNull();
    expect(screen.getByText(/package manager may run lifecycle hooks/).textContent).toMatch(/install or download/);
    expect(screen.getByRole("note").textContent).toBe("Cadre asks before every build. This approval applies only to the project, command and script shown above.");
    expect(screen.queryByRole("button",{name:"Allow for this chat"})).toBeNull();
    await userEvent.click(screen.getByRole("button",{name:"Build and preview"}));
    await expect(answer).resolves.toBe(true);
  });
  it.each([{text:"x".repeat(32_769)},{text:"review",command:"hidden"},{text:""}])("disables approval for a quote it cannot show whole", params => {
    mount();act(() => {void confirmPluginAction(question({method:"host.build",params}),label);});
    expect((screen.getByRole("button",{name:"Build and preview"}) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("message coin review", () => {
  const label = { pluginName: "Gear Zero Assets", effectLabel: "plugin.confirm.effectMessageCoins" };
  it("shows the entire exact long message and final financial disclosure", async () => {
    mount();
    const text = "Exact message:\n" + "x".repeat(32_768) + "\nEND OF EXACT MESSAGE\nAccount: owner";
    let answer: Promise<boolean> | undefined;
    act(() => { answer = confirmPluginAction(question({ method: "message.send", params: { text } }), label); });
    expect(screen.getByText((_, element) => element?.tagName === "P" && element.textContent === text).textContent).toBe(text);
    expect(screen.getByRole("note").textContent).toMatch(/standing plugin consent does not skip/);
    expect(screen.queryByRole("button", { name: "Allow for this chat" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Send with message allowance" }));
    await expect(answer).resolves.toBe(true);
  });
  it.each([{ text: "x".repeat(40_001) }, { text: "review", hidden: "different destination" }, { text: "" }])("disables approval for incomplete message disclosure", params => {
    mount();
    act(() => { void confirmPluginAction(question({ method: "message.spokenGrant", params }), label); });
    expect((screen.getByRole("button", { name: "Set message allowance" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

it("names Arcade public effects and the per-change gate without a web-address disclaimer", async () => {
  mount();
  act(() => { void confirmPluginAction(question({ method: "arcade.commit", params: { text: "Publish Garden version 2" } }), { pluginName: "Gear Zero Sync", effectLabel: "plugin.confirm.effectArcade" }); });
  expect(screen.getByRole("dialog").textContent).toContain("Publish a playable version or change remix permission");
  expect(screen.getByRole("dialog").textContent).toContain("each public change");
  expect(screen.getByRole("dialog").textContent).not.toContain("opens a web address");
  expect(screen.queryByRole("button", { name: "Allow for this chat" })).toBeNull();
});
