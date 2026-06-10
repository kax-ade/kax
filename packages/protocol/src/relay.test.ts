import { describe, expect, it } from "vitest";
import {
  AuthChallengeRequest, AuthChallengeResponse, AuthVerifyRequest, AuthVerifyResponse,
  EnrollUserRequest, EnrollMachineRequest, InviteCreateRequest, InviteCreateResponse,
  MachineInfo, RegistrySession, RegistryEvent, UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved,
} from "./relay.js";

describe("relay schemas", () => {
  it("accepts the auth round-trip shapes", () => {
    const ch = { publicKey: "pk-base64" };
    expect(AuthChallengeRequest.parse(ch)).toEqual(ch);
    const chr = { challengeId: "c-1", nonce: "n-base64" };
    expect(AuthChallengeResponse.parse(chr)).toEqual(chr);
    const v = { challengeId: "c-1", signature: "sig-base64" };
    expect(AuthVerifyRequest.parse(v)).toEqual(v);
    const vr = { token: "jwt", principal: { kind: "user", id: "u-1" } };
    expect(AuthVerifyResponse.parse(vr)).toEqual(vr);
  });

  it("accepts enrollment shapes and rejects bad invite kinds", () => {
    const eu = { code: "AB12CD", publicKey: "pk", displayName: "Yihao" };
    expect(EnrollUserRequest.parse(eu)).toEqual(eu);
    const em = { code: "AB12CD", publicKey: "pk", name: "dev-box" };
    expect(EnrollMachineRequest.parse(em)).toEqual(em);
    expect(InviteCreateRequest.safeParse({ kind: "alien" }).success).toBe(false);
    const ir = { code: "AB12CD", kind: "machine", expiresAt: "2026-06-10T12:00:00.000+00:00" };
    expect(InviteCreateResponse.parse(ir)).toEqual(ir);
  });

  it("accepts registry shapes and events", () => {
    const m = { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-10T12:00:00.000+00:00" };
    expect(MachineInfo.parse(m)).toEqual(m);
    const s = {
      sessionId: "s-1", machineId: "m-1", class: "app-managed",
      status: "running", encryptedMeta: "blob", updatedAt: "2026-06-10T12:00:00.000+00:00",
    };
    expect(RegistrySession.parse(s)).toEqual(s);
    const ev = { type: "registry.session.upsert", session: s };
    expect(RegistryEvent.parse(ev)).toEqual(ev);
    expect(RegistryEvent.safeParse({ type: "registry.unknown" }).success).toBe(false);
  });

  it("accepts uplink messages", () => {
    const hello = {
      type: "uplink.hello",
      sessions: [{
        sessionId: "s-1", machineId: "m-1", class: "human-started",
        status: "running", encryptedMeta: "blob", updatedAt: "2026-06-10T12:00:00.000+00:00",
      }],
    };
    expect(UplinkHello.parse(hello)).toEqual(hello);
    const up = { type: "uplink.session.upsert", session: hello.sessions[0] };
    expect(UplinkSessionUpsert.parse(up)).toEqual(up);
    const rm = { type: "uplink.session.removed", sessionId: "s-1" };
    expect(UplinkSessionRemoved.parse(rm)).toEqual(rm);
  });
});
