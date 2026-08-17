/** Child process for mirror-discovery.footprint.test.ts.
 *
 * Process memory is the assertion, so it cannot be measured inside a vitest worker:
 * the runner's own heap and module cache swamp the signal. This script runs one
 * MirrorDiscovery scan over fixture roots ONLY (never the real home directory) and
 * prints a single JSON line of deltas against a post-import baseline.
 *
 * Run as: node --expose-gc --import tsx footprint-child.ts '<config-json>'
 */
import type { AgentAdapter } from "../adapter/index.js";
import { locateClaude, locateCodex } from "../adapter/index.js";
import { AdapterRegistry } from "../registry.js";
import { SessionManager } from "../manager.js";
import { MirrorDiscovery, type MirrorSource } from "../mirror-discovery.js";

interface Config {
  roots: { vendor: "claude" | "codex"; dir: string }[];
}

let starts = 0;

function countingAdapter(vendor: "claude" | "codex"): AgentAdapter {
  return {
    id: `${vendor}-tail-counting`, vendor, capabilities: { interactiveApprovals: false },
    async start() {
      starts += 1;
      throw new Error("footprint child must not tail transcripts");
    },
  };
}

async function settle(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function collect(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  for (let i = 0; i < 4; i += 1) gc?.();
}

async function main(): Promise<void> {
  const config = JSON.parse(process.argv[2] ?? "{}") as Config;
  const sources: MirrorSource[] = config.roots.map(({ vendor, dir }) => ({
    vendor,
    roots: [dir],
    locate: vendor === "claude" ? locateClaude : locateCodex,
    adapter: countingAdapter(vendor),
  }));

  const manager = new SessionManager({ registry: new AdapterRegistry() });
  const discovery = new MirrorDiscovery({ manager, machineId: "footprint", pollMs: 250, sources });

  await settle(200);
  collect();
  const before = process.memoryUsage();

  await discovery.scanOnce();
  await settle(2000);
  collect();
  const after = process.memoryUsage();
  await discovery.stop();

  process.stdout.write(JSON.stringify({
    rss: after.rss - before.rss,
    heapUsed: after.heapUsed - before.heapUsed,
    external: after.external - before.external,
    starts,
    mirrors: manager.listSessionSummaries().length,
  }) + "\n");
}

void main();
