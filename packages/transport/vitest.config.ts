import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Child processes, not worker threads (#766). `node-datachannel` is not context-aware: its
    // `DataChannelWrapper::constructor` (and the `instances` sets `cleanup()` walks) are
    // process-global statics bound to the first isolate that loads the addon. Under the `threads`
    // pool (vitest 1.x's default) every test file is a worker in one process, so a second file
    // loading the binding makes `createDataChannel` build its object through another isolate's
    // class -- dead or alive -- and the run segfaults (exit 139) or aborts in napi. A process per
    // file gives each its own copy of the statics.
    pool: "forks",
  },
});
