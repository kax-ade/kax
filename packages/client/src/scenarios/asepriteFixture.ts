import { registerAsepriteBridge } from "../plugins/asepriteBridge.js";
import { requirePluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";

let dispose: (() => void) | undefined;

/** The editor and its local draft store are real; only sending a turn is recorded in this scenario. */
export function installAsepriteFixture(): void {
  dispose?.();
  const previous = requirePluginHostRuntime();
  const requests: { sessionId?: string; machineId: string; prompt: string; fileName: string; bytes: number; pngBase64: string }[] = [];
  window.__cadreAsepriteFixture = { requests };
  const clearRuntime = setPluginHostRuntime({
    ...previous,
    async sendImage(identity, prompt, image) {
      let binary = "";
      for (const byte of image.bytes) binary += String.fromCharCode(byte);
      requests.push({ sessionId: identity.sessionId, machineId: identity.machineId, prompt, fileName: image.fileName, bytes: image.bytes.length, pngBase64: btoa(binary) });
      return true;
    },
  });
  const clearBridge = registerAsepriteBridge();
  dispose = () => { clearBridge(); clearRuntime(); };
}

declare global {
  interface Window {
    __cadreAsepriteFixture?: {
      requests: readonly { sessionId?: string; machineId: string; prompt: string; fileName: string; bytes: number; pngBase64: string }[];
    };
  }
}
