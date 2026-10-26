import type { CapacitorConfig } from "@capacitor/cli";
import { KeyboardResize } from "@capacitor/keyboard";

/**
 * The iOS and Android app: `mobile.html` built with `vite build --mode capacitor` into
 * `dist/capacitor`, served by Capacitor's own loader. See
 * docs/superpowers/specs/2026-10-26-mobile-client-capacitor-redesign.md.
 */
const config: CapacitorConfig = {
  // Temporary (owner, 2026-10-26): to be settled before the first store upload, which fixes it for
  // good. Distinct from the desktop's `dev.cadre.desktop` so the two can never collide.
  appId: "dev.cadre.mobile",
  appName: "CADRE",
  webDir: "dist/capacitor",
  server: {
    // Android's origin is then https://localhost, which the relay's CORS list names (iOS is
    // capacitor://localhost). No hostname or port: a port would cost the secure context that
    // RTCPeerConnection, and so the P2P path, needs.
    androidScheme: "https",
  },
  plugins: {
    // The webview resizes with the keyboard, so the composer at the bottom stays above it on iOS,
    // where `interactive-widget=resizes-content` in mobile.html is not honoured.
    // `resizeOnFullScreen` for Android: with the status bar overlaid (nativeShell.ts) the layout is
    // full screen, and Android then does not resize for the keyboard unless asked to.
    Keyboard: { resize: KeyboardResize.Native, resizeOnFullScreen: true },
  },
};

export default config;
