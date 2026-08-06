import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimWriterLease,
  fenceCounterPath,
  publishWriterLease,
  recordObservedEpoch,
  revokeWriterLease,
  writerLeaseFor,
} from "./fence.js";

async function tempCounter(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cadre-fence-"));
  return join(dir, "fence.json");
}

describe("writer lease counter (F1)", () => {
  afterEach(() => {
    revokeWriterLease("m-1");
    revokeWriterLease("m-2");
  });

  it("starts at epoch 1 and persists the bump", async () => {
    const path = await tempCounter();
    const first = await claimWriterLease({ path });
    expect(first.fenceEpoch).toBe(1);
    expect(first.writerId.length).toBeGreaterThan(8);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ fenceEpoch: 1 });
  });

  it("bumps monotonically on every start with a fresh writer id", async () => {
    const path = await tempCounter();
    const first = await claimWriterLease({ path });
    const second = await claimWriterLease({ path });
    expect(second.fenceEpoch).toBe(2);
    expect(second.writerId).not.toBe(first.writerId);
    const third = await claimWriterLease({ path });
    expect(third.fenceEpoch).toBe(3);
  });

  it("treats a missing, empty or corrupt counter as never claimed", async () => {
    const path = await tempCounter();
    await writeFile(path, "{not json", "utf8");
    expect((await claimWriterLease({ path })).fenceEpoch).toBe(1);
    await writeFile(path, JSON.stringify({ fenceEpoch: -4 }), "utf8");
    expect((await claimWriterLease({ path })).fenceEpoch).toBe(1);
    await writeFile(path, JSON.stringify({ fenceEpoch: "seven" }), "utf8");
    expect((await claimWriterLease({ path })).fenceEpoch).toBe(1);
  });

  it("resolves the counter inside the daemon state dir", () => {
    const previous = process.env.CADRE_CONFIG_DIR;
    process.env.CADRE_CONFIG_DIR = join(tmpdir(), "cadre-state");
    try {
      expect(fenceCounterPath()).toBe(join(tmpdir(), "cadre-state", "fence.json"));
    } finally {
      if (previous === undefined) delete process.env.CADRE_CONFIG_DIR;
      else process.env.CADRE_CONFIG_DIR = previous;
    }
  });

  it("catches up to an epoch the relay says holds the lease, and never rolls back", async () => {
    const path = await tempCounter();
    await claimWriterLease({ path }); // epoch 1
    // A backup restore rolled this host's counter behind the relay's mark; without catching
    // up, its only host would be fenced on every start forever.
    await recordObservedEpoch(40, { path });
    expect((await claimWriterLease({ path })).fenceEpoch).toBe(41);
    await recordObservedEpoch(7, { path }); // lower: ignored
    await recordObservedEpoch(-1, { path });
    expect((await claimWriterLease({ path })).fenceEpoch).toBe(42);
  });

  it("serializes concurrent claims so two forwarders never mint the same epoch", async () => {
    const path = await tempCounter();
    // One forwarder per binding, both started without awaiting the other.
    const leases = await Promise.all([
      claimWriterLease({ path }), claimWriterLease({ path }), claimWriterLease({ path }),
    ]);
    expect([...new Set(leases.map((lease) => lease.fenceEpoch))].sort()).toEqual([1, 2, 3]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ fenceEpoch: 3 });
  });

  it("refuses to mint an epoch the protocol would reject", async () => {
    const path = await tempCounter();
    await writeFile(path, JSON.stringify({ fenceEpoch: 2147483647 }), "utf8");
    // Minting 2147483648 would fail UplinkHello validation and take the whole hello - and
    // with it the session registry - down. Better to run unfenced.
    await expect(claimWriterLease({ path })).rejects.toThrow(/exhausted/);
  });

  it("publishes the lease per machine so the archiver can present it", async () => {
    const path = await tempCounter();
    const lease = await claimWriterLease({ path });
    expect(writerLeaseFor("m-1")).toBeUndefined();
    publishWriterLease("m-1", lease);
    expect(writerLeaseFor("m-1")).toEqual(lease);
    expect(writerLeaseFor("m-2")).toBeUndefined();
    // Revoked when the uplink is fenced: the archiver then presents nothing, which the
    // relay refuses on the chunk routes.
    revokeWriterLease("m-1");
    expect(writerLeaseFor("m-1")).toBeUndefined();
  });
});
