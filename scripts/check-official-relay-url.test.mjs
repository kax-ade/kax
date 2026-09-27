// Tests for scripts/check-official-relay-url.mjs. Run with `node --test scripts/`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { check, checkDistribution, checkWorkflow } from "./check-official-relay-url.mjs";

test("the real tree passes", () => {
  assert.deepEqual(check(process.cwd()), []);
});

test("distribution.env: one bare https origin, or empty for a fork", () => {
  assert.deepEqual(checkDistribution("# x\nCADRE_OFFICIAL_RELAY_URL=https://relay.example.com\n"), []);
  assert.deepEqual(checkDistribution("CADRE_OFFICIAL_RELAY_URL=\r\n"), []);
  for (const bad of [
    "",
    "CADRE_OFFICIAL_RELAY_URL=https://a.example.com\nCADRE_OFFICIAL_RELAY_URL=https://b.example.com\n",
    "CADRE_OFFICIAL_RELAY_URL=http://relay.example.com\n",
    "CADRE_OFFICIAL_RELAY_URL=https://relay.example.com/\n",
    "CADRE_OFFICIAL_RELAY_URL=https://relay.example.com/relay\n",
    "CADRE_OFFICIAL_RELAY_URL=https://relay.example.com?x=1\n",
    "CADRE_OFFICIAL_RELAY_URL=relay.example.com\n",
    'CADRE_OFFICIAL_RELAY_URL="https://relay.example.com"\n',
  ]) {
    assert.notDeepEqual(checkDistribution(bad), [], `accepted ${JSON.stringify(bad)}`);
  }
});

test("a workflow may not assign the variable in any spelling", () => {
  for (const line of [
    "          CADRE_OFFICIAL_RELAY_URL: https://relay.example.com",
    "          CADRE_OFFICIAL_RELAY_URL: relay.example.com",
    '          "CADRE_OFFICIAL_RELAY_URL": https://relay.example.com',
    "          CADRE_OFFICIAL_RELAY_URL: ${{ vars.RELAY }}",
    '          CADRE_OFFICIAL_RELAY_URL: ""',
    "          CADRE_OFFICIAL_RELAY_URL: >-",
    "    env: { CADRE_OFFICIAL_RELAY_URL: https://relay.example.com }",
    '          echo "CADRE_OFFICIAL_RELAY_URL=https://x.example.com" >> "$GITHUB_ENV"',
    "          export CADRE_OFFICIAL_RELAY_URL=https://x.example.com",
  ]) {
    assert.notDeepEqual(checkWorkflow("w.yml", line), [], `missed ${JSON.stringify(line)}`);
  }
});

test("mentioning it, loading the file, or a comment is not an assignment", () => {
  for (const line of [
    "          grep -E '^CADRE_OFFICIAL_RELAY_URL=' packages/client/distribution.env | tee -a \"$GITHUB_ENV\"",
    "      # CADRE_OFFICIAL_RELAY_URL: https://old.example.com was here until #748",
    "        run: pnpm build # CADRE_OFFICIAL_RELAY_URL=https://x.example.com",
    "          echo \"using $CADRE_OFFICIAL_RELAY_URL\"",
  ]) {
    assert.deepEqual(checkWorkflow("w.yml", line), [], `flagged ${JSON.stringify(line)}`);
  }
});
