// Explicit proof: first run native_touch_browser_artifact_matches_real_preview_and_reviewed_zip.
// The ordinary browser suite has its own named runtime fixture and no artifact prerequisite.
import { defineConfig } from "@playwright/test";
export default defineConfig({testDir:"native-e2e",testMatch:"touch-controls-native.spec.ts",workers:1,retries:0,timeout:30000,outputDir:"test-results-touch-native",use:{browserName:"chromium",viewport:{width:844,height:390},hasTouch:true,isMobile:true,deviceScaleFactor:1}});
