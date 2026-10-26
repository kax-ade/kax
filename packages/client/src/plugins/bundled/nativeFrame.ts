/** `#bundled-plugins/nativeFrame`: Godot Play's native view. See `api.ts`. */
import { registerGodotPlayFrame } from "../godotPlayNative.js";
import type { RegisterBundledNativeFrame } from "./api.js";

export const registerBundledNativeFrame: RegisterBundledNativeFrame = registerGodotPlayFrame;
