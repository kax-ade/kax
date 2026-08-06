import { createServer } from "node:net";

/**
 * Test-only port allocation. Binding `0`, reading the port and releasing it is the obvious approach
 * and it is racy: vitest runs test files in parallel workers, and two workers handed the same
 * ephemeral port by the OS produce an `EADDRINUSE` in a spawned fixture — which surfaces as an
 * unrelated "the daemon never answered" failure.
 *
 * So each worker walks its own disjoint slice of the ephemeral range (seeded from its pid) and never
 * reuses a number, and each candidate is still bind-tested before being handed out.
 */
let next = 20_000 + ((process.pid * 97) % 30_000);

export async function allocatePort(): Promise<number> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const candidate = next;
    next = next >= 60_000 ? 20_000 : next + 1;
    if (await bindable(candidate)) return candidate;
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
