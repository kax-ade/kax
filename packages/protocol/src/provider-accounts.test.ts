import { describe, expect, it } from "vitest";
import { ClientCommand } from "./commands.js";
import { DaemonEvent } from "./events.js";
import { MachineProviderAccountsResult } from "./provider-accounts.js";

const address = { machineId: "machine-a", requestId: "request-a" };
const accountId = "00000000-0000-4000-8000-000000000001";
describe("private provider account protocol", () => {
  it("requires explicit machine and request correlation on both reads and results", () => {
    expect(ClientCommand.parse({ type: "machine.providerAccounts.read", ...address }).type).toBe("machine.providerAccounts.read");
    expect(ClientCommand.safeParse({ type: "machine.providerAccounts.read", machineId: address.machineId }).success).toBe(false);
    const result = { type: "machine.providerAccounts.result", ...address, revision: "one", accounts: [], selected: [] };
    expect(DaemonEvent.safeParse(result).success).toBe(true);
    const { requestId: _requestId, ...uncorrelated } = result;
    expect(MachineProviderAccountsResult.safeParse(uncorrelated).success).toBe(false);
  });
  it("distinguishes an explicit alternate choice from restoring ambient CLI login", () => {
    const choice = { type: "machine.providerAccounts.select", ...address, vendor: "codex" };
    expect(ClientCommand.safeParse({ ...choice, accountId }).success).toBe(true);
    expect(ClientCommand.safeParse(choice).success).toBe(true);
    expect(ClientCommand.safeParse({ ...choice, accountId: "../../credentials" }).success).toBe(false);
  });
  it("accepts existing CLI names containing 64 Unicode scalar values", () => {
    // Match the native CLI's Rust-char limit, including names with surrogate pairs in JavaScript.
    const name = "😀".repeat(64);
    expect(DaemonEvent.safeParse({
      type: "machine.providerAccounts.result", ...address, revision: "one", selected: [],
      accounts: [{ id: accountId, vendor: "claude", name, retired: false, sealed: false, loginPending: false }],
    }).success).toBe(true);
  });
});
