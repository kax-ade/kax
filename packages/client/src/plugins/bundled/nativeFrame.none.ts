/** `#bundled-plugins/nativeFrame` without `plugins/`: no frame has a native view. See `api.ts`. */
import type { RegisterBundledNativeFrame } from "./api.js";

export const registerBundledNativeFrame: RegisterBundledNativeFrame = () => undefined;
