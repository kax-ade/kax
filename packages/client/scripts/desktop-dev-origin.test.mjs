import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertDesktopDevPort } from "./desktop-dev-origin.mjs";

test("the desktop dev origin is allowed for both relay responses and preflights", () => {
  const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const caddy = readFileSync(new URL("../../../deploy/caddy/Caddyfile", import.meta.url), "utf8");
  const origin = new URL(config.build.devUrl);
  for (const matcher of ["cors_origin", "cors_preflight"]) {
    const block = caddy.match(new RegExp(`@${matcher} \\{([^}]+)\\}`))?.[1];
    assert(block?.split("\n").some((line) => line.trim() === `header Origin ${origin.origin}`));
  }
  assert.doesNotThrow(() => assertDesktopDevPort(Number(origin.port), 3000));
  assert.throws(() => assertDesktopDevPort(3037, Number(origin.port)), /localhost:3000.*machines and workspaces/);
});
