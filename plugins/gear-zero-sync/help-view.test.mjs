import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { HelpView } from "./help-view.ts";

const tick = () => new Promise(resolve => setTimeout(resolve, 25));
async function setup(t, overrides = {}) {
  const dom = new JSDOM("<body></body>");
  const row = { id: "help_1", gameId: "game_1", title: "Game", roomName: "Side room", description: "<img src=x onerror=alert(1)>", status: "claimed", helperId: "helper", summary: "", busy: false };
  const values = { status: { connected: true, server: "http://127.0.0.1:8082", accountId: "helper", canAssistRooms: true, capabilities: { roomAssistance: true } },
    "help.list": { items: [row] }, "help.detail": row, "help.messages": { items: [], cursor: 0 }, "help.roots": { items: ["/games"] },
    "help.project": { state: { phase: "ready", action: "download" }, path: "/games/fix", active: false }, ...overrides };
  const calls = [];
  const view = new HelpView(dom.window.document.body, { connect: async () => {}, dispose: () => {}, call: async (method, params) => {
    calls.push({ method, params }); const value = values[method]; if (value instanceof Error) return { ok: false, error: { message: value.message, code: value.code } };
    return { ok: true, value: typeof value === "function" ? await value(params) : value ?? {} };
  } });
  t.after(() => { view.dispose(); dom.window.close(); });
  await view.start();
  return { view, values, calls, document: dom.window.document };
}
async function select(document) { document.querySelector("#requests button").click(); await tick(); }

test("device approval uses the real daemon identity response and stops polling the consumed code", async t => {
  const { document, values, calls, view } = await setup(t, { "auth.start": { userCode: "ABCD" }, "auth.poll": { id: "helper", name: "Helper" } });
  document.querySelector("#connect").click(); await tick();
  assert.equal(calls.filter(c => c.method === "auth.poll").length, 1);
  values["auth.poll"] = Object.assign(new Error("Device code consumed"), { code: "LOGIN_REQUIRED" });
  await view.refresh();
  assert.equal(calls.filter(c => c.method === "auth.poll").length, 1);
  assert.equal(document.querySelector("#connection").textContent, "");
  assert.equal(document.querySelector("#code").textContent, "");
});

test("machine lobby needs no selected project; downloaded source alone cannot complete", async t => {
  const { document, calls } = await setup(t);
  await select(document);
  assert.equal(calls.find(c => c.method === "status").params.project, undefined);
  assert.equal(document.querySelector("#complete").disabled, true);
  assert.equal(document.querySelector("#project-open").hidden, false);
  assert.match(document.querySelector("#description").textContent, /<img/);
  assert.equal(document.querySelector("#description img"), null);
});

test("an interrupted initial writeback exposes recovery before the project was imported", async t => {
  const { document, calls, values, view } = await setup(t, { "help.project": { state: { phase: "interrupted", recoveryRequired: true }, active: false } });
  await select(document);
  assert.equal(document.querySelector("#project-open").hidden, true);
  assert.equal(document.querySelector("#recover").hidden, false);
  document.querySelector("#recover").click(); await tick();
  assert.equal(calls.filter(c => c.method === "help.recover").length, 1);
  values["help.project"] = { state: { phase: "interrupted", recoveryRequired: false }, active: false };
  await view.refresh(); assert.equal(document.querySelector("#resume").hidden, false);
  assert.equal(document.querySelector("#complete").disabled, true);
  values["help.project"] = { state: { phase: "interrupted", head: "previous-upload", recoveryRequired: true }, active: false };
  await view.refresh(); assert.equal(document.querySelector("#project-open").hidden, false);
});

test("only finished playable delivery enables completion; server summary is sent with grant identity", async t => {
  const { document, values, calls, view } = await setup(t, { "help.project": { state: { phase: "ready", helpImportId: "import_1" } } });
  await select(document);
  assert.equal(document.querySelector("#complete").disabled, false);
  document.querySelector("#summary").value = "Fixed jump; verified gameplay";
  document.querySelector("#complete").click(); await tick();
  assert.deepEqual(calls.find(c => c.method === "help.complete").params, { server: "http://127.0.0.1:8082", accountId: "helper", requestId: "help_1", summary: "Fixed jump; verified gameplay" });
  values["help.project"] = { state: { phase: "interrupted", helpImportId: "import_1", recoveryRequired: true } };
  await view.refresh(); assert.equal(document.querySelector("#complete").disabled, true);
});

test("account change and owner reclaim erase cached conversation", async t => {
  const { document, values, view } = await setup(t, { "help.messages": { items: [{ id: "msg_1", content: "private conversation", author: { displayName: "Owner" }, attachments: [] }], cursor: 1 } });
  await select(document); assert.match(document.querySelector("#messages").textContent, /private conversation/);
  values["help.detail"] = { ...values["help.detail"], status: "revoked" };
  await view.refresh(); assert.equal(document.querySelector("#messages").textContent, ""); assert.equal(document.querySelector("#work").hidden, true);
  values.status = { ...values.status, accountId: "other", canAssistRooms: false };
  await view.refresh(); assert.equal(document.querySelector("#requests").textContent, ""); assert.equal(document.querySelector("#detail").hidden, true);
});

test("lost message reply retries the same key and does not run AI", async t => {
  const error = Object.assign(new Error("Connection lost"), { code: "NETWORK" });
  const { document, calls } = await setup(t, { "help.message": error });
  await select(document); document.querySelector("#message").value = "@Gear fixing now";
  document.querySelector("#send").click(); await tick(); document.querySelector("#send").click(); await tick();
  const messages = calls.filter(c => c.method === "help.message");
  assert.equal(messages.length, 2); assert.equal(messages[0].params.clientMessageId, messages[1].params.clientMessageId);
  assert.equal(calls.some(c => c.method.includes("task.start")), false);
});

test("download completion imports once and opens the project without marking assistance complete", async t => {
  const { document, values, calls, view } = await setup(t, { "help.project": Object.assign(new Error("Download first"), { code: "HELP_NOT_DOWNLOADED" }) });
  await select(document); document.querySelector("#download").click(); await tick();
  assert.equal(calls.find(c => c.method === "help.download").params.parent, "/games");
  values["help.project"] = { state: { phase: "ready" }, path: "/games/fix" };
  await view.refresh(); await view.refresh();
  assert.equal(calls.filter(c => c.method === "help.open").length, 1);
  assert.equal(calls.some(c => c.method === "help.complete"), false);
});
