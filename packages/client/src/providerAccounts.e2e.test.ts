import { createHash } from "node:crypto";
import type { MachineProviderAccountsResultMsg } from "@cadre/protocol";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { control, startDaemon, DAEMON_TEST_TIMEOUT_MS } from "./test-support/rust-daemon.js";

it("keeps ambient sessions working in an unclaimed legacy state directory", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "cadre-native-legacy-state-"));
  const foreignFile = join(stateDir, "cadre.asset-studio.json");
  const original = JSON.stringify({ provider: "deterministic" });
  await writeFile(foreignFile, original);
  const daemon = await startDaemon({ stateDir, fake: { keepOpen: true } });
  const ctl = await control(daemon.url);
  try {
    ctl.send({ type: "session.spawn", machineId: "local", vendor: "claude", cwd: daemon.home, args: {} });
    await daemon.waitFor(() => daemon.observations().length > 0 || ctl.events().some(
      (event) => event.type === "session.event" && typeof event.event === "object"
        && event.event !== null && "kind" in event.event && event.event.kind === "error",
    ), "ambient spawn did not settle");
    await vi.waitFor(async () => {
      expect(await ctl.sessions(), JSON.stringify(ctl.events())).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(await readFile(foreignFile, "utf8")).toBe(original);
    expect(existsSync(join(stateDir, "provider-accounts"))).toBe(false);
  } finally {
    ctl.close();
    await daemon.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
}, DAEMON_TEST_TIMEOUT_MS);

it("private account choices change subsequent sessions while existing pins survive alternate, ambient and retirement", async () => {
  const daemon = await startDaemon({ fake: { vendor: "codex", keepOpen: true } });
  const ctl = await control(daemon.url);
  const other = await control(daemon.url, "other");
  let seq = 0;
  async function accounts(action: string, fields: Record<string, unknown> = {}) {
    const requestId = `accounts-${++seq}`;
    ctl.send({ type: `machine.providerAccounts.${action}`, machineId: "local", requestId, ...fields });
    await daemon.waitFor(() => ctl.events().some((event) => event.requestId === requestId), `account ${action} was not answered`);
    const result = ctl.events().find((event) => event.requestId === requestId)!;
    expect(result.type, JSON.stringify(result)).toBe("machine.providerAccounts.result");
    return result as unknown as MachineProviderAccountsResultMsg;
  }
  async function spawn(count: number) {
    ctl.send({ type: "session.spawn", machineId: "local", vendor: "codex", cwd: daemon.home, args: {} });
    let sessions: Record<string, unknown>[] = [];
    await vi.waitFor(async () => { sessions = await ctl.sessions(); expect(sessions).toHaveLength(count); }, { timeout: 5_000 });
    return String(sessions.find((session) => !known.has(String(session.sessionId)))!.sessionId);
  }
  async function pin(id: string) {
    const digest = createHash("sha256").update(`codex\0${id}`).digest("hex");
    return JSON.parse(await readFile(join(daemon.stateDir, "provider-accounts", "pins", `cadre-${digest}.json`), "utf8")) as { account: { kind: string; id?: string } };
  }
  const known = new Set<string>();
  try {
    const a = (await accounts("create", { vendor: "codex", name: "Work" })).accounts[0]!;
    const b = (await accounts("create", { vendor: "codex", name: "Personal" })).accounts.find((account) => account.name === "Personal")!;
    await accounts("select", { vendor: "codex", accountId: a.id });
    const old = await spawn(1); known.add(old);
    expect((await pin(old)).account).toEqual({ kind: "managed", id: a.id });
    await accounts("select", { vendor: "codex", accountId: b.id });
    const alternate = await spawn(2); known.add(alternate);
    expect((await pin(alternate)).account).toEqual({ kind: "managed", id: b.id });
    expect((await pin(old)).account.id).toBe(a.id);
    await accounts("select", { vendor: "codex" });
    const ambient = await spawn(3); known.add(ambient);
    expect((await pin(ambient)).account.kind).toBe("ambient");
    await accounts("select", { vendor: "codex", accountId: b.id });
    const retired = await accounts("retire", { vendor: "codex", accountId: b.id });
    expect(retired.selected.find((selection) => selection.vendor === "codex")?.accountId).toBeUndefined();
    const afterRetire = await spawn(4); known.add(afterRetire);
    expect((await pin(afterRetire)).account.kind).toBe("ambient");
    expect((await pin(alternate)).account.id).toBe(b.id);
    expect((await pin(old)).account.id).toBe(a.id);
    expect(other.events().some((event) => event.type === "machine.providerAccounts.result")).toBe(false);
  } finally { ctl.close(); other.close(); await daemon.stop(); }
}, DAEMON_TEST_TIMEOUT_MS);
