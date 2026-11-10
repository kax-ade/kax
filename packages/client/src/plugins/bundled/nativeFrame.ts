/** `#bundled-plugins/nativeFrame`: Godot Play's native view. See `api.ts`. */
import { registerGodotPlayFrame } from "../godotPlayNative.js";
import { registerGamePreviewFrame } from "../gamePreviewNative.js";
import type { RegisterBundledNativeFrame } from "./api.js";

export const registerBundledNativeFrame: RegisterBundledNativeFrame = (iframe, pane, identity) =>
  registerGamePreviewFrame(iframe, pane, identity) ?? registerGodotPlayFrame(iframe, pane, identity);
