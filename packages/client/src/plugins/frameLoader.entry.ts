// The loader frame's entry: `plugin-frame-loader.html` is built into one inline module from this
// file, and that module's hash is the one `scripts/plugin-frame-csp.mjs` puts in the shipped CSP.
import { runLoader } from "./frameLoader.js";

runLoader();
