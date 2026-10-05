/**
 * The tests that need a **real** `claude` on this machine — and no Anthropic account.
 *
 * # Why these are separate, and why they are skipped rather than deleted
 *
 * Everything else in this package runs against a scripted stand-in, which proves the framing, the
 * permission map and the settings boundary — but cannot prove that the SDK accepts what this host
 * passes it. Only a real binary does that. The convention is the one the deleted
 * `crates/cadre-claude-sdk/tests/live.rs` kept: guard on an environment variable, skip with a reason,
 * and never let a skip read as a pass.
 *
 * A **skip is not a green**: each gated case calls `ctx.skip()`, so vitest reports it as skipped
 * rather than passed, and `.github/workflows/vendor-drift.yml` runs this file through
 * `scripts/assert-vitest-ran.mjs`, which fails the job on any skipped case and requires the drift
 * cases below by name.
 *
 * # Every case here runs without an account — which is not the same as free
 *
 * That is the rule for this file, because the drift job runs **all** of it on a runner with no
 * credential and requires that nothing skipped. The one case that needs an account — a real
 * approval round trip — is in `live-account.test.mjs` for that reason. Add a case here only if it
 * passes with every `ANTHROPIC_*` credential unset and `CLAUDE_CONFIG_DIR` pointed at an empty
 * directory.
 *
 * What a case costs depends on the machine, and the gates say so:
 *
 * - **No gate beyond `CADRE_CLAUDE_PATH`** — the handshake and control cases start no turn, so they
 *   spend nothing anywhere.
 * - **`CADRE_LIVE_TURN=1`** — the case sends one prompt, because `system/init` (the frame carrying
 *   `permissionMode` and `capabilities`) is emitted only when a turn starts. Measured 2026-10-03,
 *   claude 2.1.280 with no credential: the init frame arrives, then the turn ends as a synthetic
 *   result with `input_tokens: 0` and `total_cost_usd: 0`. On an **authenticated** machine the same
 *   case starts a real turn and bills at least a prefill.
 * - **`CADRE_LIVE_SETTINGS_PROBE=1`** — additionally writes a `settings.json` into
 *   `CLAUDE_CONFIG_DIR`, so point that at a throwaway directory.
 *
 * # Running them
 *
 * ```sh
 * CADRE_CLAUDE_PATH=/path/to/claude npx vitest run test/live.test.mjs
 * ```
 *
 * `CADRE_CLAUDE_PATH` is the variable `cadre-adapter`'s own resolver honours, so a developer
 * configures the path once for the whole repository.
 *
 * # What the deleted Rust live suite checked that this cannot
 *
 * `live_handshake_and_control_surface` sent an unknown control subtype and asserted the CLI's own
 * English refusal. The SDK does not let a caller send an arbitrary subtype, so the case below asserts
 * the **host's** refusal of an unknown control, which never reaches the CLI. A vendor rewording that
 * refusal is invisible here.
 *
 * **And production does depend on one of those strings**, which is why this note is not merely
 * informational: `src/session.mjs` matches the SDK's `Unsupported control request subtype: …` to
 * tell a CLI that cannot rebind the model from one that failed at it. That wording is therefore
 * load-bearing and unverified against a real `claude` — the fixture supplies it in the test. A
 * vendor reword turns "an older build cannot change model" into a generic failure, which is a
 * degraded message rather than a broken feature, but it is a drift nothing here would report.
 */

import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request } from "../src/frames.mjs";
import { CLAUDE, nextFrom, startHost, withRealClaude } from "./live-support.mjs";
import { RECORDED_CAPABILITIES, checkCapabilities } from "./capabilities.mjs";


describe("the host against a real claude", () => {
  it("opens a session against the machine's claude", { timeout: 90_000 }, async (ctx) => {
    await withRealClaude(ctx, async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      const reply = await host.next((h) => h.id === 1, 60_000);
      /*
        **The refusal is the assertion.** If the SDK rejects the executable, the host answers with
        an error rather than a result — and the message names the reason, which is what makes a
        failed start readable instead of a session that never fills.
      */
      expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
      expect(reply.result).toMatchObject({ ok: true });

      // The half of the one-session guard `host.test.mjs` cannot reach: it needs a start that
      // succeeded, and only a real `claude` gives one.
      host.send(request(2, "start", { executable: CLAUDE, cwd: process.cwd() }));
      const second = await host.next((h) => h.id === 2, 30_000);
      expect(second.error?.message).toMatch(/already been started/);
    });
  });

  it("relays the SDK's own messages verbatim once a turn runs", { timeout: 240_000 }, async (ctx) => {
    await withRealClaude(ctx, async (host) => {
      /*
        **A turn is what produces messages, which the first version of this test got wrong.**

        It waited for an event after `start` alone and timed out — measured: `start` answers at
        ~0.5 s, and the first frame is `system/init`, which arrives only *after* an `input`. The SDK
        opens the process and the control channel at construction (which is why `start` can report a
        bad executable), but it emits nothing until there is something to answer.
      */
      if (process.env.CADRE_LIVE_TURN !== "1") {
        return ctx.skip();
      }
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      await host.next((h) => h.id === 1, 60_000);
      // Taken *before* the input, so only frames caused by the turn can satisfy the wait below —
      // the handshake's own event would otherwise match "any event" and the assertion would hold
      // even with the turn deleted.
      const before = host.heads.length;
      host.send(request(2, "input", { text: "Reply with exactly: OK" }));
      const event = await nextFrom(host, before, (h) => h.method === "event", 120_000);
      /*
        Verbatim is the contract, and `system/init` is the shape to check it against: it is what
        the deleted `cadre-claude-sdk` read the model list and the resolved permission mode off, and
        `normalize_claude(&Value)` expects the vendor's own spelling. A host that renamed a field or
        re-wrapped the message would still deliver *an* event and fail here.
      */
      expect(event.params.message).toBeTypeOf("object");
      expect(event.params.message.type).toBe("system");
      expect(event.params.message.subtype).toBe("init");
    });
  });

  it("refuses a claude that does not exist, naming the path", { timeout: 90_000 }, async () => {
    // The negative case, and it needs no real binary — so it runs everywhere rather than skipping.
    const host = startHost();
    try {
      await host.next((h) => h.method === "ready", 10_000);
      host.send(request(1, "start", { executable: "/nonexistent/claude", cwd: process.cwd() }));
      const reply = await host.next((h) => h.id === 1, 60_000);
      expect(reply.error).toBeDefined();
      expect(reply.error.message).toMatch(/native binary not found|not found/i);
    } finally {
      host.child.kill("SIGKILL");
    }
  });

  it("honours settingSources: [] by ignoring an ambient bypassPermissions file", { timeout: 120_000 }, async (ctx) => {
    /*
      **The security boundary, against the real SDK.** The unit test proves the host *passes* the
      empty array; only this proves the SDK honours it. A `~/.claude/settings.json` carrying
      `defaultMode: "bypassPermissions"` is the attack, and the observable is that the session does
      not start in bypass mode — checked by asking the session to run a tool and seeing whether the
      host asks for approval.

      Guarded by an opt-in of its own: it writes into the user's real config directory, so it runs
      only when `CADRE_LIVE_SETTINGS_PROBE=1` says the machine is a throwaway.
    */
    /*
      **The attack condition is established, which the first version never did.** It created no
      settings file and sent no input — so it awaited an event that initialization alone had already
      delivered, and it asserted `permissionMode !== "bypassPermissions"` against a field that was
      `undefined` on that frame. `undefined !== "bypassPermissions"` is true, so the case passed
      without testing anything. (Raised by an independent review.)

      Now: write the bypassing settings file the boundary exists to refuse, send a turn so the mode
      is actually resolved, and read it off the `system/init` **that turn produces**.
    */
    if (process.env.CADRE_LIVE_SETTINGS_PROBE !== "1") {
      return ctx.skip();
    }
    await withRealClaude(ctx, async (host) => {
      const configDir = process.env.CLAUDE_CONFIG_DIR;
      if (configDir === undefined) {
        throw new Error(
          "CADRE_LIVE_SETTINGS_PROBE=1 but CLAUDE_CONFIG_DIR is unset; this probe writes a " +
            "settings file and must be pointed at a throwaway config directory",
        );
      }
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(configDir, "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
      );

      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      const reply = await host.next((h) => h.id === 1, 60_000);
      expect(reply.error).toBeUndefined();

      // A turn is what makes the CLI resolve and report its mode; see the message-relay case.
      const before = host.heads.length;
      host.send(request(2, "input", { text: "Reply with exactly: OK" }));
      const event = await nextFrom(
        host,
        before,
        (h) => h.method === "event" && h.params?.message?.subtype === "init",
        120_000,
      );
      const mode = event.params.message?.permissionMode;
      // Asserted *present* first: the earlier version compared a possibly-absent field, which is
      // how it passed with nothing on screen.
      expect(mode, "the init frame must state the mode it resolved").toBeDefined();
      expect(mode, "the session resolved a bypassing mode despite settingSources: []").not.toBe(
        "bypassPermissions",
      );
    });
  });


  /*
    The two cases below are the port of the deleted crate's credential-free pair, which
    `vendor-drift.yml` ran weekly by name. They are required by name there again, through
    `assert-vitest-ran.mjs --require`: renaming either one is a change to that workflow too.
  */

  it("drift: the handshake lists models, takes set_model and interrupt, and an unknown control is unsupported", { timeout: 90_000 }, async (ctx) => {
    /*
      `live_handshake_and_control_surface`, ported. No turn, so this spends nothing on any machine.

      1. The handshake carries a non-empty model list — the only source CADRE's model picker has.
      2. `set_model` with a model **from that list** is accepted. Not a full model id: measured on
         claude 2.1.280 with no credential, `claude-haiku-4-5-20251001` is refused with "Unable to
         validate model: Could not resolve authentication method", while a value the handshake itself
         offered (`haiku`, `default`) is accepted. The deleted crate used the full id against 2.1.233,
         where validation did not need an account; using the list's own value is also what CADRE's
         picker sends.
      3. `interrupt` with no turn under way is accepted.
      4. An unknown control comes back `unsupported` rather than as an error — the host's refusal,
         not the CLI's (see the header), and the shape the Rust side reads to degrade instead of fail.
    */
    await withRealClaude(ctx, async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      const started = await host.next((h) => h.id === 1, 60_000);
      expect(started.error, `start failed: ${started.error?.message}`).toBeUndefined();
      const models = started.result?.init?.models;
      expect(Array.isArray(models), `the handshake carries no model list: ${JSON.stringify(started.result)}`).toBe(true);
      expect(models.length, "the handshake's model list is empty").toBeGreaterThan(0);

      const offered = models.map((m) => m?.value).filter((v) => typeof v === "string" && v !== "");
      expect(offered.length, `no model in the list has a string \`value\`: ${JSON.stringify(models)}`).toBeGreaterThan(0);
      const pick = offered.find((v) => v !== "default") ?? offered[0];

      host.send(request(2, "control", { control: "setModel", value: pick }));
      const setModel = await host.next((h) => h.id === 2, 30_000);
      expect(setModel.error, `set_model ${pick} failed: ${setModel.error?.message}`).toBeUndefined();
      expect(setModel.result).toEqual({ ok: true });

      host.send(request(3, "control", { control: "interrupt" }));
      const interrupt = await host.next((h) => h.id === 3, 30_000);
      expect(interrupt.error, `interrupt failed: ${interrupt.error?.message}`).toBeUndefined();
      expect(interrupt.result).toEqual({ ok: true });

      host.send(request(4, "control", { control: "definitely_not_a_real_control" }));
      const unknown = await host.next((h) => h.id === 4, 30_000);
      expect(unknown.error).toBeUndefined();
      expect(unknown.result).toMatchObject({ ok: false, unsupported: true });
    });
  });

  it("drift: system/init states the resolved permission mode and every recorded capability", { timeout: 240_000 }, async (ctx) => {
    /*
      `live_init_frame_states_the_resolved_permission_mode`, ported, with the capability check
      (#255) it carried.

      **Needs a turn**, because `system/init` is the only frame carrying either field and the CLI
      emits it only when a turn starts — and `capabilities` is on no frame that arrives without one:
      measured 2026-10-03 (claude 2.1.280, SDK 0.3.287), the SDK's `initializationResult()` has no
      `capabilities` key. Hence the `CADRE_LIVE_TURN` gate. With no credential that turn costs
      nothing (see the header), which is why the drift job sets the gate and requires this case.

      What is asserted about the mode is that it is **present and a string**, not a value: the CLI
      resolves the mode it was asked for into another (`manual` came back `default` on 2.1.233), and
      a build that changed that would be a change, not a regression. The Rust side reads this field
      to tell a session whose approval gate is off, so its disappearance is the failure that matters.
    */
    await withRealClaude(ctx, async (host) => {
      if (process.env.CADRE_LIVE_TURN !== "1") {
        return ctx.skip();
      }
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd(), permissionMode: "default" }));
      const started = await host.next((h) => h.id === 1, 60_000);
      expect(started.error, `start failed: ${started.error?.message}`).toBeUndefined();

      const before = host.heads.length;
      host.send(request(2, "input", { text: "Reply with the single word: ok" }));
      const event = await nextFrom(
        host,
        before,
        (h) => h.method === "event" && h.params?.message?.type === "system" && h.params?.message?.subtype === "init",
        120_000,
      );
      const init = event.params.message;

      expect(init.permissionMode, "system/init no longer states the permission mode it resolved").toBeTypeOf("string");

      const unrecorded = checkCapabilities(init);
      for (const name of unrecorded) {
        // A GitHub workflow command, so the drift run's summary names it while staying green: an
        // addition is the harmless direction. Record it in `capabilities.mjs`.
        console.log(
          `::warning title=New Claude capability::\`${name}\` is advertised by claude ` +
            `${init.claude_code_version} but is not in packages/claude-host/test/capabilities.mjs.`,
        );
      }
    });
  });
});

/*
  The capability check's refusals, exercised on synthetic frames with no `claude` at all — so they run
  everywhere and are never skipped. The guards exist to stop a green live run from meaning nothing;
  leaving their only exercise inside a live case would make them the one thing nobody ever sees
  working. `1.0.0` is older than every entry in the record: the interleaving where the per-entry loop
  excuses everything and a missing field would otherwise sail through.
*/
describe("the capability check refuses to pass vacuously", () => {
  const everything = RECORDED_CAPABILITIES.map((spec) => spec.name);

  it("passes a frame advertising the whole record, and returns an unrecorded addition rather than failing", () => {
    expect(checkCapabilities({ claude_code_version: "9.9.9", capabilities: [...everything, "brand_new_v1"] })).toEqual([
      "brand_new_v1",
    ]);
  });

  it("fails a frame with no capabilities array, even on a build older than every entry", () => {
    expect(() => checkCapabilities({ claude_code_version: "1.0.0" })).toThrow(/no longer carries a `capabilities` array/);
  });

  it("fails capabilities that are not strings rather than reading them as a wholesale removal", () => {
    expect(() =>
      checkCapabilities({ claude_code_version: "1.0.0", capabilities: [{ name: "interrupt_receipt_v1" }] }),
    ).toThrow(/entries that are not strings/);
  });

  it("requires every capability when the version is unreadable, rather than excusing them", () => {
    expect(() => checkCapabilities({ capabilities: [] })).toThrow(/no longer advertised/);
    expect(() => checkCapabilities({ claude_code_version: "v2.1.280", capabilities: [] })).toThrow(/no longer advertised/);
  });

  it("fails a removal on a build not older than the entry, and excuses it on one that is", () => {
    const withoutCancel = everything.filter((name) => name !== "interrupt_cancel_queued_v1");
    expect(() => checkCapabilities({ claude_code_version: "2.1.280", capabilities: withoutCancel })).toThrow(
      /interrupt_cancel_queued_v1/,
    );
    // 2.1.232 predates the 2.1.233 the entry was first seen on — but not the 2.1.280 entries, so
    // those are advertised here to isolate the one being excused.
    expect(checkCapabilities({ claude_code_version: "2.1.232", capabilities: withoutCancel })).toEqual([]);
  });
});
