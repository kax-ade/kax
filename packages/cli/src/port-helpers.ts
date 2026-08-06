import { mkdirSync, openSync, closeSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Test-only port allocation.
 *
 * Bind-testing a candidate and handing out the number is racy in two ways, and both were observed:
 * the port can be taken between the test bind and the fixture's real bind, and vitest's parallel
 * workers can hand out the *same* number. The previous "each worker walks its own slice seeded from
 * its pid" did not actually make the slices disjoint — a seed of `20_000 + (pid * 97) % 30_000`
 * reaches 50_000, and the walk runs to 60_000 before wrapping to 20_000, so workers walk into each
 * other. The symptom was an `EADDRINUSE` in a spawned daemon surfacing as an unrelated "the daemon
 * never answered", roughly one run in four, landing on a different test each time.
 *
 * A port cannot be reserved with the OS, so the cross-process claim is a file: an atomic exclusive
 * create under one shared directory. A number nobody else in this run holds, that also binds, is
 * safe from every other worker — leaving only an unrelated process on the machine, which is rare and
 * unavoidable.
 */
const LEASE_DIR = join(tmpdir(), "cadre-test-ports");

/** Leases outlive a crashed run; anything older than this is from a previous one. */
const LEASE_STALE_MS = 30 * 60 * 1000;

let pruned = false;

function pruneStaleLeases(): void {
  if (pruned) return;
  pruned = true;
  try {
    const cutoff = Date.now() - LEASE_STALE_MS;
    for (const name of readdirSync(LEASE_DIR)) {
      const path = join(LEASE_DIR, name);
      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {
        // Raced with another worker pruning the same file; either way it is gone.
      }
    }
  } catch {
    // No directory yet, which is the common case on the first call.
  }
}

/** Claim the number for this run. `false` means another worker already holds it. */
function claim(port: number): boolean {
  try {
    mkdirSync(LEASE_DIR, { recursive: true });
    // "wx" is an atomic create-or-fail, so two workers cannot both believe they won.
    closeSync(openSync(join(LEASE_DIR, String(port)), "wx"));
    return true;
  } catch {
    return false;
  }
}

let next = 20_000 + ((process.pid * 97) % 20_000);

export async function allocatePort(): Promise<number> {
  pruneStaleLeases();
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const candidate = next;
    next = next >= 60_000 ? 20_000 : next + 1;
    // Claim first: a bind test on a number another worker owns wastes a syscall and, worse, can
    // succeed in the window before that worker's fixture binds it.
    if (claim(candidate) && (await bindable(candidate))) return candidate;
  }
  throw new Error("no free port found");
}

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}
