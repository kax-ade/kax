// Tests for scripts/check-official-relay-url.mjs. Run with `node --test scripts/`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { check, checkDistribution, checkWorkflow } from "./check-official-relay-url.mjs";

test("the real tree passes", () => {
  assert.deepEqual(check(process.cwd()), []);
});

test("distribution.env: one bare https origin, or empty for a fork", () => {
  assert.deepEqual(checkDistribution("# x\nKAX_OFFICIAL_RELAY_URL=https://relay.example.com\n"), []);
  assert.deepEqual(checkDistribution("KAX_OFFICIAL_RELAY_URL=\r\n"), []);
  for (const bad of [
    "",
    "KAX_OFFICIAL_RELAY_URL=https://a.example.com\nKAX_OFFICIAL_RELAY_URL=https://b.example.com\n",
    "KAX_OFFICIAL_RELAY_URL=http://relay.example.com\n",
    "KAX_OFFICIAL_RELAY_URL=https://relay.example.com/\n",
    "KAX_OFFICIAL_RELAY_URL=https://relay.example.com/relay\n",
    "KAX_OFFICIAL_RELAY_URL=https://relay.example.com?x=1\n",
    "KAX_OFFICIAL_RELAY_URL=relay.example.com\n",
    'KAX_OFFICIAL_RELAY_URL="https://relay.example.com"\n',
  ]) {
    assert.notDeepEqual(checkDistribution(bad), [], `accepted ${JSON.stringify(bad)}`);
  }
});

test("a workflow may not assign the variable in any spelling", () => {
  for (const line of [
    "          KAX_OFFICIAL_RELAY_URL: https://relay.example.com",
    "          KAX_OFFICIAL_RELAY_URL: relay.example.com",
    '          "KAX_OFFICIAL_RELAY_URL": https://relay.example.com',
    "          KAX_OFFICIAL_RELAY_URL: ${{ vars.RELAY }}",
    '          KAX_OFFICIAL_RELAY_URL: ""',
    "          KAX_OFFICIAL_RELAY_URL: >-",
    "    env: { KAX_OFFICIAL_RELAY_URL: https://relay.example.com }",
    '          echo "KAX_OFFICIAL_RELAY_URL=https://x.example.com" >> "$GITHUB_ENV"',
    "          export KAX_OFFICIAL_RELAY_URL=https://x.example.com",
  ]) {
    assert.notDeepEqual(checkWorkflow("w.yml", line), [], `missed ${JSON.stringify(line)}`);
  }
});

test("mentioning it, loading the file, or a comment is not an assignment", () => {
  for (const line of [
    "          grep -E '^KAX_OFFICIAL_RELAY_URL=' packages/client/distribution.env | tee -a \"$GITHUB_ENV\"",
    "      # KAX_OFFICIAL_RELAY_URL: https://old.example.com was here until #748",
    "        run: pnpm build # KAX_OFFICIAL_RELAY_URL=https://x.example.com",
    "          echo \"using $KAX_OFFICIAL_RELAY_URL\"",
  ]) {
    assert.deepEqual(checkWorkflow("w.yml", line), [], `flagged ${JSON.stringify(line)}`);
  }
});
