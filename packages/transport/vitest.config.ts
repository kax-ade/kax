import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Child processes, not worker threads (#766). `node-datachannel` is not context-aware: its JS
    // classes live in process-global statics bound to the first isolate that loads the addon.
    // Under the `threads` pool (vitest 1.x's default) every test file is a worker in one process,
    // so a file that loads the binding and exits leaves those statics pointing into a dead
    // isolate, and the next `createDataChannel` in another file segfaults the whole run (exit
    // 139). A process per file gives each its own copy of the statics.
    pool: "forks",
  },
});
