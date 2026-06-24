import { describe } from "vitest";
import { runProviderConformance } from "./conformance.js";
import { PerforceProvider } from "./perforce-provider.js";

const LIVE = process.env.CADRE_LIVE_P4 === "1";
(LIVE ? describe : describe.skip)("perforce live conformance", () => {
  runProviderConformance(
    () => new PerforceProvider(),
    async () => {
      // Build a fixture against the depot named by P4PORT/P4USER/P4CLIENT env.
      // projectPath = the client root; cleanup reverts + deletes any task streams/clients created.
      throw new Error("provide a live p4 fixture via env when CADRE_LIVE_P4=1");
    },
  );
});
