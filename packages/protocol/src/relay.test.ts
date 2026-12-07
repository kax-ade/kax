import { describe, expect, it } from "vitest";
import {
  AUTH_KEY_MAX_TTL_SECONDS,
  AuthKeyCreateRequest,
  AuthKeyCreateResponse,
  AuthKeyInfo,
  ArchiveForkRequest,
  ArchiveForkResponse,
  ArchiveRotateKeyRequest,
  ArchiveRotateKeyResponse,
  AuthChallengeRequest, AuthChallengeResponse, AuthVerifyRequest, AuthVerifyResponse,
  DeviceAuthApproveRequest,
  DeviceAuthInspectRequest,
  DeviceAuthInspectResponse,
  DeviceAuthPollRequest,
  DeviceAuthPollResponse,
  DeviceAuthStartRequest,
  DeviceAuthStartResponse,
  DeviceRegisterRequest, DeviceInfo,
  CheckoutCreateRequest,
  EnrollUserRequest, EnrollMachineRequest, InviteCreateRequest, InviteCreateResponse,
  EnrollMachineWithKeyRequest,
  EnrollMachineWithKeyResponse,
  KeyGrant, KeyGrantEvent, MachineInfo, MachineOwnerResponse, RegistrySession, RegistryEvent, RelayFrame, RoomRequest,
  LoginRequest, LoginResponse,
  OrgEvent,
  OrgTree,
  OrgProjectInfo,
  OrgRecoveryProvisionRequest,
  OrgRecoveryShareInfo,
  RegisterRequest,
  RecoveryShareInfo,
  RecoveryShareProvisionRequest,
  UplinkHello, UplinkMessage, UplinkSessionUpsert, UplinkSessionRemoved, UplinkPresence,
  ChunkConfirmRequest,
  ChunkRegisterRequest,
  ArchiveKeyWrapPostRequest,
  ArchiveStatusPatch,
  MachineFencedEvent,
  RelayViewerLeft,
  WriterLease,
  MachineAccess,
  MachineSharingRequest,
  MachineShareInfo,
  MachineShareRevoked,
  ShareManifestEntry,
  ShareManifestBody,
  SignedShareManifest,
  MachinePermission,
  MachinePermissionSetting,
  MachinePermissionsResponse,
  MachineRoleGrid,
  MachineUserPermissionWriteRequest,
  ShareRole,
  SessionForkEvent,
  SessionRotateKeyEvent,
  WorkspaceCreateRequest,
  WorkspaceInviteRequest,
  WorkspaceMemberRequest,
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
    expect(MachineInfo.parse(m)).toEqual({ ...m, capabilities: [] });
    const capable = { ...m, capabilities: ["claude", "codex"] };
    expect(MachineInfo.parse(capable)).toEqual(capable);
    const s = {
      sessionId: "s-1", machineId: "m-1", state: "alive" as const,
      status: "running", encryptedMeta: "blob", updatedAt: "2026-06-10T12:00:00.000+00:00",
    };
    expect(RegistrySession.parse(s)).toEqual(s);
    const ev = { type: "registry.session.upsert", session: s };
    expect(RegistryEvent.parse(ev)).toEqual(ev);
    expect(RegistryEvent.safeParse({ type: "registry.unknown" }).success).toBe(false);
  });

  it("carries (vendor, mode) beside the vendor list, additively in both directions", () => {
    const base = { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-10T12:00:00.000+00:00" };
    // A daemon that predates the field says nothing, and `adapters` stays *absent* rather than
    // defaulting to `[]`: "not advertised" and "can execute nothing" are different statements, and a
    // default would turn every older machine into one that claims it can run no mode at all.
    const legacy = { ...base, capabilities: ["claude"] };
    expect(MachineInfo.parse(legacy)).toEqual(legacy);
    expect(MachineInfo.parse(legacy).adapters).toBeUndefined();
    // A daemon that has the field says which modes it can actually execute — the per-machine half no
    // client-side constant can know (a `node-pty` that failed to load registers no PTY adapter).
    const modal = {
      ...base,
      capabilities: ["claude", "codex"],
      adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }, { vendor: "codex", mode: "sdk" }],
    };
    expect(MachineInfo.parse(modal)).toEqual(modal);
    // `capabilities` is untouched by the addition, which is what keeps an older client working.
    expect(MachineInfo.parse(modal).capabilities).toEqual(["claude", "codex"]);
    expect(MachineInfo.safeParse({ ...base, capabilities: [], adapters: [{ vendor: "claude" }] }).success).toBe(false);
  });

  /**
   * The field a client needs before it can address one file on a machine (#33).
   *
   * Absent is the case that matters: it has to survive parsing and stay `undefined`, because a
   * reader that resolved the silence to its own platform is the defect this field ends — a Linux
   * client deciding a Windows machine's `C:/work` is not an absolute path.
   */
  it("carries a machine's path rules, absently for a daemon that predates them", () => {
    const base = { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-10T12:00:00.000+00:00" };
    expect(MachineInfo.parse({ ...base }).pathStyle).toBeUndefined();
    expect(MachineInfo.parse({ ...base, pathStyle: "windows" }).pathStyle).toBe("windows");
    expect(MachineInfo.parse({ ...base, pathStyle: "posix" }).pathStyle).toBe("posix");
    // A style added later must not take the machine's whole row down with it on an older client.
    expect(MachineInfo.parse({ ...base, pathStyle: "vms" }).pathStyle).toBeUndefined();
    expect(MachineInfo.safeParse({ ...base, pathStyle: "vms" }).success).toBe(true);
  });

  /**
   * Who owns a machine, which is how a **mirrored** session's turns get a speaker at all: the vendor
   * transcript files record no author, and only the owner can reach that host's keyboard.
   *
   * The two absences are independent and both have to survive, because they mean different things
   * to the reader. No `ownerUserId` is a relay too old to say (never "unowned"); an `ownerUserId`
   * with no `ownerName` is an owner whose user row the relay could not read, and the id alone is
   * still worth having — a reader compares it against their own to decide whether the words are
   * theirs, which works with no name at all.
   */
  it("carries a machine's owner, and survives either half being absent", () => {
    const base = { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-10T12:00:00.000+00:00" };
    expect(MachineInfo.parse(base).ownerUserId).toBeUndefined();
    expect(MachineInfo.parse(base).ownerName).toBeUndefined();

    const named = { ...base, ownerUserId: "u-2", ownerName: "Grace" };
    expect(MachineInfo.parse(named)).toEqual({ ...named, capabilities: [] });

    const nameless = { ...base, ownerUserId: "u-2" };
    expect(MachineInfo.parse(nameless).ownerUserId).toBe("u-2");
    expect(MachineInfo.parse(nameless).ownerName).toBeUndefined();

    // An empty id is not an owner. `UserId` is `.min(1)`, so this is refused rather than admitted as
    // a machine owned by "" -- which a reader with no id of their own could have matched against.
    expect(MachineInfo.safeParse({ ...base, ownerUserId: "" }).success).toBe(false);
  });

  it("accepts uplink messages", () => {
    const hello = {
      type: "uplink.hello",
      sessions: [{
        sessionId: "s-1", machineId: "m-1", state: "occupied" as const,
        status: "running", encryptedMeta: "blob", updatedAt: "2026-06-10T12:00:00.000+00:00",
      }],
    };
    expect(UplinkHello.parse(hello)).toEqual({ ...hello, capabilities: [] });
    const capableHello = { ...hello, capabilities: ["claude", "codex"] };
    expect(UplinkHello.parse(capableHello)).toEqual(capableHello);
    const up = { type: "uplink.session.upsert", session: hello.sessions[0] };
    expect(UplinkSessionUpsert.parse(up)).toEqual(up);
    const rm = { type: "uplink.session.removed", sessionId: "s-1" };
    expect(UplinkSessionRemoved.parse(rm)).toEqual(rm);
    // The relay-facing half of the mode advertisement, optional for the same reason.
    const modal = { ...hello, capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "pty" }] };
    expect(UplinkHello.parse(modal)).toEqual(modal);
    expect(UplinkHello.parse(capableHello).adapters).toBeUndefined();
    // The path rules ride the same hello, so the relay has them to copy onto `MachineInfo`.
    expect(UplinkHello.parse({ ...hello, pathStyle: "windows" }).pathStyle).toBe("windows");
    expect(UplinkHello.parse(hello).pathStyle).toBeUndefined();
  });

  it("carries an optional writer lease on uplink.hello (F1)", () => {
    const hello = {
      type: "uplink.hello",
      sessions: [],
      capabilities: [],
      fenceEpoch: 7,
      writerId: "w-abc",
    };
    expect(UplinkHello.parse(hello)).toEqual(hello);
    // Absent on an older daemon: the relay treats it as "presents no lease".
    const legacy = { type: "uplink.hello", sessions: [], capabilities: [] };
    expect(UplinkHello.parse(legacy)).toEqual(legacy);
    // Epoch 0 is the never-claimed sentinel, so a claim must be >= 1.
    expect(UplinkHello.safeParse({ ...hello, fenceEpoch: 0 }).success).toBe(false);
    expect(UplinkHello.safeParse({ ...hello, writerId: "" }).success).toBe(false);
    expect(WriterLease.parse({ fenceEpoch: 7, writerId: "w-abc" })).toEqual({ fenceEpoch: 7, writerId: "w-abc" });
  });

  it("carries the writer lease on every archive-mutating request (F1)", () => {
    const lease = { fenceEpoch: 3, writerId: "w-1" };
    expect(ChunkRegisterRequest.parse({ index: 0, ...lease })).toEqual({ index: 0, ...lease });
    expect(ChunkConfirmRequest.parse({ nonce: "n", size: 4, ...lease })).toEqual({ nonce: "n", size: 4, ...lease });
    expect(ArchiveRotateKeyRequest.parse({ reason: "resume", ...lease })).toEqual({ reason: "resume", ...lease });
    expect(ArchiveStatusPatch.parse({ status: "complete", ...lease })).toEqual({ status: "complete", ...lease });
    expect(ArchiveKeyWrapPostRequest.parse({
      recipient: "owner", boxed: "b", nonce: "n", senderPublicKey: "s", ...lease,
    })).toEqual({ keyId: 0, recipient: "owner", boxed: "b", nonce: "n", senderPublicKey: "s", ...lease });
    // Still optional: a user device holds no lease.
    expect(ChunkRegisterRequest.parse({ index: 0 })).toEqual({ index: 0 });
  });

  it("accepts the terminal identity-fenced event (F1)", () => {
    const event = { type: "machine.fenced", machineId: "m-1", reason: "identity-fenced", fenceEpoch: 9 };
    expect(MachineFencedEvent.parse(event)).toEqual(event);
    expect(MachineFencedEvent.safeParse({ ...event, reason: "whatever" }).success).toBe(false);
  });

  it("accepts a relay viewer departure and requires all three ids", () => {
    const event = { type: "relay.viewer.left", machineId: "m-1", sessionId: "s-1", userId: "u-1" };
    expect(RelayViewerLeft.parse(event)).toEqual(event);
    // Each id is load-bearing: the daemon derives the connection handle it retires from machineId +
    // userId, and retires it for exactly one session.
    for (const missing of ["machineId", "sessionId", "userId"] as const) {
      const { [missing]: _dropped, ...rest } = event;
      expect(RelayViewerLeft.safeParse(rest).success).toBe(false);
    }
  });

  it("accepts relay frames with sender/target user ids (3R)", () => {
    const base = {
      type: "relay.frame", scope: "session", machineId: "m-1", sessionId: "s-1",
      nonce: "n", ciphertext: "c",
    };
    expect(RelayFrame.parse(base)).toEqual(base);
    const stamped = { ...base, senderUserId: "u-1" };
    expect(RelayFrame.parse(stamped)).toEqual(stamped);
    const targeted = { ...base, targetUserId: "u-2" };
    expect(RelayFrame.parse(targeted)).toEqual(targeted);
  });

  it("accepts share schemas (3R)", () => {
    expect(ShareRole.parse("collaborator")).toBe("collaborator");
    expect(ShareRole.safeParse("owner").success).toBe(false); // owner is not shareable
    const info = {
      machineId: "m-1", userId: "u-2", role: "collaborator",
      publicKey: "pk", displayName: "Bob",
    };
    expect(MachineShareInfo.parse(info)).toEqual(info);
  });

  it("carries a revocation as its own shape, not as a share with a flag", () => {
    const revoked = { machineId: "m-1", userId: "u-2" };
    expect(MachineShareRevoked.parse(revoked)).toEqual(revoked);
    // The compatibility property the separate event exists for: a revocation can never be read as
    // a grant. `MachineShareInfo` is not strict, so a `revoked: true` member on a share payload
    // would be silently stripped and the grant applied - see the comment on MachineShareRevoked.
    expect(MachineShareInfo.safeParse(revoked).success).toBe(false);
    expect(MachineShareRevoked.safeParse({ machineId: "m-1" }).success).toBe(false);
    expect(MachineShareRevoked.safeParse({ userId: "u-2" }).success).toBe(false);
  });

  /**
   * The wall between the two vocabularies, asserted from both sides.
   *
   * `ShareRole` is what a daemon enforces and `MachinePermission` is what an owner assigns. The
   * failure this guards against is not a typo - it is somebody widening `ShareRole` to carry
   * `none` so that one enum can do both jobs, which would put a value in `MachineShareInfo` and in
   * the `share` frame that no daemon can act on. `none` has no daemon spelling *by design*:
   * absence from the derived set is what says it.
   */
  it("keeps the policy vocabulary out of the daemon's", () => {
    for (const value of ["none", "read", "write"]) {
      expect(MachinePermission.parse(value)).toBe(value);
      expect(ShareRole.safeParse(value).success).toBe(false);
    }
    for (const value of ["collaborator", "observer"]) {
      expect(MachinePermission.safeParse(value).success).toBe(false);
    }
    // `inherit` is a write-request value only: it removes a row, so it can never be a resolved
    // permission and must not parse as one.
    expect(MachinePermissionSetting.parse("inherit")).toBe("inherit");
    expect(MachinePermission.safeParse("inherit").success).toBe(false);
  });

  it("requires every role in the grid, because the write is a whole-grid replace", () => {
    const grid = { owner: "write", admin: "write", member: "read", viewer: "read" };
    expect(MachineRoleGrid.parse(grid)).toEqual(grid);
    // A partial grid would need a merge rule to tell "leave it" from "reset it".
    const { viewer: _dropped, ...partial } = grid;
    expect(MachineRoleGrid.safeParse(partial).success).toBe(false);
    expect(MachineUserPermissionWriteRequest.parse({ permission: "inherit" }))
      .toEqual({ permission: "inherit" });
  });

  it("carries the resolved permission beside the setting that produced it", () => {
    const response = {
      machineId: "m-1",
      workspaceId: "w-1",
      roles: { owner: "write", admin: "write", member: "read", viewer: "read" },
      users: [
        // `grant: null` is inherit, and `workspaceRole: null` is somebody holding a grant without
        // being a member - both are states the pane renders differently, so both must survive.
        { userId: "u-2", displayName: "Bob", workspaceRole: "member", grant: null, effective: "read" },
        { userId: "u-3", displayName: "Carol", workspaceRole: null, grant: "write", effective: "write" },
        { userId: "u-4", displayName: "Dan", workspaceRole: "admin", grant: "none", effective: "none" },
      ],
    };
    // `shared` defaults, so a relay older than the field reads as "not shared" -- which is the
    // column's own default and the fail-closed direction.
    expect(MachinePermissionsResponse.parse(response)).toEqual({ ...response, shared: false });
    expect(MachinePermissionsResponse.parse({ ...response, shared: true }).shared).toBe(true);
    // A machine in no workspace: the grid is inert but still present, so the pane can explain it.
    expect(MachinePermissionsResponse.parse({ ...response, workspaceId: null, users: [] }).workspaceId)
      .toBeNull();
  });

  /*
    The sharing switch on the per-caller readout, where **absent is the load-bearing state.**

    It is what the desktop keys on to decide whether to draw the owner's padlock or the permission
    glyph, so the three ways of not having an answer have to arrive as one value: a non-owner's row
    (the relay omits the member), a machine principal's synthetic self-row, and a relay older than
    the field. `.optional()` rather than `.nullable()` is what makes that one value instead of two --
    and an explicit `null` is refused rather than quietly read as absent, so a sender that means
    "not yours" cannot pick a spelling this schema silently tolerates.

    `false` must survive, which is the other half: it is the state every machine starts in and the
    one an owner most needs to see, and it is exactly what an `omitempty` on a plain Go `bool` would
    have erased.
  */
  it("reports the sharing switch to a machine's owner and omits it for everybody else", () => {
    const row = { machineId: "m-1", permission: "read" as const };
    expect(MachineAccess.parse(row).shared).toBeUndefined();
    expect(MachineAccess.parse({ ...row, shared: false }).shared).toBe(false);
    expect(MachineAccess.parse({ ...row, shared: true }).shared).toBe(true);
    // Not a second spelling of absent, and not a permission value either.
    expect(MachineAccess.safeParse({ ...row, shared: null }).success).toBe(false);
    expect(MachineAccess.safeParse({ ...row, shared: "none" }).success).toBe(false);
  });

  /*
    The write body: the **target state**, required.

    Required rather than defaulted, and that is the whole of it: on this one route a missing member
    read as `false` would turn a malformed request into a revocation. The Go side spells the same
    bound as `jsonx.RequiredBool` and answers 400.
  */
  it("requires the target state on a sharing write", () => {
    expect(MachineSharingRequest.parse({ shared: false })).toEqual({ shared: false });
    for (const body of [{}, { shared: null }, { shared: "true" }, { shared: 1 }]) {
      expect(MachineSharingRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("U1 account schemas", () => {
  it("validates RegisterRequest", () => {
    expect(RegisterRequest.parse({ email: "a@b.co", password: "longpass1", displayName: "A" }))
      .toMatchObject({ email: "a@b.co" });
    expect(RegisterRequest.safeParse({ email: "x", password: "1", displayName: "" }).success).toBe(false);
  });
  it("validates LoginRequest / LoginResponse", () => {
    LoginRequest.parse({ email: "a@b.co", password: "x" });
    LoginResponse.parse({ token: "t", refreshToken: "r", userId: "u", displayName: "A" });
  });
  it("validates DeviceRegisterRequest + DeviceInfo", () => {
    DeviceRegisterRequest.parse({ publicKey: "pk", kind: "desktop", name: "Lap" });
    DeviceInfo.parse({ deviceId: "d", publicKey: "pk", kind: "cli", name: "n", createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), revokedAt: null });
  });
});

describe("U2 workspace schemas", () => {
  it("validates workspace create requests", () => {
    expect(WorkspaceCreateRequest.parse({ name: "Acme" })).toEqual({ name: "Acme" });
    expect(WorkspaceCreateRequest.safeParse({ name: "" }).success).toBe(false);
  });

  it("validates workspace member requests", () => {
    const req = { userId: "u-1", role: "admin" };
    expect(WorkspaceMemberRequest.parse(req)).toEqual(req);
    expect(WorkspaceMemberRequest.safeParse({ userId: "u-1", role: "collaborator" }).success).toBe(false);
  });

  it("validates org project info", () => {
    const info = {
      projectId: "p-1",
      workspaceId: "w-1",
      name: "Site",
      createdAt: new Date().toISOString(),
    };
    expect(OrgProjectInfo.parse(info)).toEqual(info);
  });

  it("defaults workspace invites to member", () => {
    expect(WorkspaceInviteRequest.parse({})).toEqual({ role: "member" });
  });
});

describe("U3 auth-key schemas", () => {
  it("validates auth-key info and create responses", () => {
    const info = {
      id: "ak-1",
      workspaceId: "w-1",
      role: "member",
      name: "Laptop setup",
      maxUses: 1,
      uses: 0,
      createdByUserId: "u-1",
      expiresAt: new Date().toISOString(),
      revokedAt: null,
      createdAt: new Date().toISOString(),
    };
    expect(AuthKeyInfo.parse(info)).toEqual(info);
    expect(AuthKeyCreateResponse.parse({ authKey: "raw-token", info })).toEqual({ authKey: "raw-token", info });
  });

  it("defaults auth-key create requests", () => {
    expect(AuthKeyCreateRequest.parse({ name: "One shot" })).toEqual({
      name: "One shot",
      role: "member",
      maxUses: 1,
    });
    expect(AuthKeyCreateRequest.safeParse({ name: "", ttlSeconds: 0 }).success).toBe(false);
  });

  it("refuses an auth-key lifetime longer than the cap", () => {
    // An enrollment credential is a bearer secret that travels over chat, so "expiring" has to be
    // a property of the schema rather than of the caller's good manners: without the bound, one
    // request mints a standing secret that outlives the teammate it was issued for.
    //
    // The literals are deliberate. Writing `AUTH_KEY_MAX_TTL_SECONDS + 1` would pass against a
    // build where the constant does not exist at all: `undefined + 1` is `NaN`, and `z.number()`
    // rejects `NaN` — so the assertion would be green without any cap in the schema.
    expect(AUTH_KEY_MAX_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(AuthKeyCreateRequest.safeParse({ name: "At the cap", ttlSeconds: 2_592_000 }).success).toBe(true);
    expect(AuthKeyCreateRequest.safeParse({ name: "One second over", ttlSeconds: 2_592_001 }).success).toBe(false);
    expect(AuthKeyCreateRequest.safeParse({ name: "A year", ttlSeconds: 31_536_000 }).success).toBe(false);
  });

  it("refuses an auth key that would claim workspace ownership", () => {
    // The role an auth key carries is the role a machine enrols at, and a workspace has one owner.
    // Refusing it in the schema is what makes the CLI's refusal a boundary rather than a nicety:
    // `POST /workspaces/:id/auth-keys` is reachable with any admin's bearer token.
    expect(AuthKeyCreateRequest.safeParse({ name: "Escalate", role: "owner" }).success).toBe(false);
    for (const role of ["admin", "member", "viewer"]) {
      expect(AuthKeyCreateRequest.safeParse({ name: "Fine", role }).success).toBe(true);
    }
  });

  it("refuses a use count Postgres cannot store", () => {
    // `AuthKey.maxUses` is an `Int`. Without the bound, `maxUses: 1e21` passes `z.number().int()`
    // and turns into a 500 from the insert instead of a 400 from validation.
    expect(AuthKeyCreateRequest.safeParse({ name: "Huge", maxUses: 2_147_483_647 }).success).toBe(true);
    expect(AuthKeyCreateRequest.safeParse({ name: "Huger", maxUses: 2_147_483_648 }).success).toBe(false);
    expect(AuthKeyCreateRequest.safeParse({ name: "Absurd", maxUses: 1e21 }).success).toBe(false);
  });

  it("validates enroll-with-key requests and responses", () => {
    const req = { authKey: "raw-token", publicKey: "machine-pk", name: "dev-box" };
    expect(EnrollMachineWithKeyRequest.parse(req)).toEqual(req);
    expect(EnrollMachineWithKeyRequest.safeParse({ ...req, authKey: "" }).success).toBe(false);

    const res = { machineId: "m-1", workspaceId: "w-1", role: "member" };
    expect(EnrollMachineWithKeyResponse.parse(res)).toEqual(res);
  });
});

describe("U4 device auth schemas", () => {
  it("validates device auth start requests with and without a device public key", () => {
    const withoutKey = { deviceKind: "cli" };
    expect(DeviceAuthStartRequest.parse(withoutKey)).toEqual(withoutKey);

    const withKey = { deviceKind: "desktop", devicePublicKey: "device-pk" };
    expect(DeviceAuthStartRequest.parse(withKey)).toEqual(withKey);
    expect(DeviceAuthStartRequest.safeParse({ deviceKind: "desktop", devicePublicKey: "" }).success).toBe(false);
  });

  it("validates device auth start and poll request responses", () => {
    const start = {
      deviceCode: "raw-device-code",
      userCode: "ABCD-EFGH",
      verificationUrl: "http://relay.test/device?user_code=ABCD-EFGH",
      interval: 5,
      expiresAt: new Date().toISOString(),
    };
    expect(DeviceAuthStartResponse.parse(start)).toEqual(start);
    expect(DeviceAuthPollRequest.parse({ deviceCode: "raw-device-code" })).toEqual({ deviceCode: "raw-device-code" });
  });

  it("validates every device auth poll status variant", () => {
    const variants = [
      { status: "authorization_pending" },
      { status: "denied" },
      { status: "expired" },
      { status: "ok", token: "token", refreshToken: "refresh", userId: "u-1", deviceId: "d-1" },
      { status: "ok", token: "token", refreshToken: "refresh", userId: "u-1" },
    ];
    for (const variant of variants) {
      expect(DeviceAuthPollResponse.parse(variant)).toEqual(variant);
    }
    expect(DeviceAuthPollResponse.safeParse({ status: "unknown" }).success).toBe(false);
  });

  it("validates device auth approve and inspect payloads", () => {
    expect(DeviceAuthApproveRequest.parse({ userCode: "ABCD-EFGH" })).toEqual({ userCode: "ABCD-EFGH" });
    expect(DeviceAuthApproveRequest.safeParse({ userCode: "" }).success).toBe(false);
    expect(DeviceAuthInspectRequest.parse({ userCode: "ABCD1234" })).toEqual({ userCode: "ABCD1234" });
    expect(DeviceAuthInspectRequest.safeParse({ userCode: "" }).success).toBe(false);

    const inspected = {
      deviceKind: "desktop",
      devicePublicKey: "device-pk",
      requestedFrom: "203.0.113.10",
      userAgent: "Mozilla/5.0",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    expect(DeviceAuthInspectResponse.parse(inspected)).toEqual(inspected);
    expect(
      DeviceAuthInspectResponse.parse({
        ...inspected,
        devicePublicKey: null,
        requestedFrom: null,
        userAgent: null,
      }),
    ).toEqual({
      ...inspected,
      devicePublicKey: null,
      requestedFrom: null,
      userAgent: null,
    });
    expect(DeviceAuthInspectResponse.safeParse({ ...inspected, devicePublicKey: "" }).success).toBe(false);
    expect(DeviceAuthInspectResponse.safeParse({ ...inspected, deviceKind: "unknown" }).success).toBe(false);
  });
});

describe("T6 recovery share schemas", () => {
  it("validates guardian and org recovery share provision payloads", () => {
    const guardian = {
      userId: "u-1",
      threshold: 2,
      totalShares: 3,
      shares: [
        { guardianDeviceId: "d-1", sealedShare: "s1", nonce: "n1", senderPublicKey: "spk1" },
        { guardianDeviceId: "d-2", sealedShare: "s2", nonce: "n2", senderPublicKey: "spk2" },
      ],
    };
    expect(RecoveryShareProvisionRequest.parse(guardian)).toEqual(guardian);
    expect(RecoveryShareProvisionRequest.safeParse({ ...guardian, threshold: 1 }).success).toBe(false);
    expect(RecoveryShareProvisionRequest.safeParse({ ...guardian, shares: [guardian.shares[0]] }).success).toBe(false);
    expect(RecoveryShareInfo.parse({
      id: "rs-1",
      userId: "u-1",
      guardianDeviceId: "d-1",
      threshold: 2,
      totalShares: 3,
      sealedShare: "s1",
      nonce: "n1",
      senderPublicKey: "spk1",
    })).toMatchObject({ id: "rs-1", guardianDeviceId: "d-1" });

    const org = {
      orgRecoveryPublicKey: "OPK",
      threshold: 3,
      totalShares: 5,
      shares: [
        { adminDeviceId: "d-1", sealedShare: "s1", nonce: "n1", senderPublicKey: "spk1" },
        { adminDeviceId: "d-2", sealedShare: "s2", nonce: "n2", senderPublicKey: "spk2" },
      ],
    };
    expect(OrgRecoveryProvisionRequest.parse(org)).toEqual(org);
    expect(OrgRecoveryProvisionRequest.safeParse({ ...org, orgRecoveryPublicKey: "" }).success).toBe(false);
    expect(OrgRecoveryShareInfo.parse({
      id: "ors-1",
      workspaceId: "w-1",
      adminDeviceId: "d-1",
      threshold: 3,
      totalShares: 5,
      sealedShare: "s1",
      nonce: "n1",
      senderPublicKey: "spk1",
    })).toMatchObject({ id: "ors-1", adminDeviceId: "d-1" });
  });
});

describe("T5 archive fork schemas", () => {
  it("validates fork requests, responses, and live events", () => {
    const req = { targetMachineId: "m-1", newSessionId: "s-new", cwd: "C:\\repo" };
    expect(ArchiveForkRequest.parse(req)).toEqual(req);
    expect(ArchiveForkRequest.parse({ targetMachineId: "m-1", newSessionId: "s-new" }))
      .toEqual({ targetMachineId: "m-1", newSessionId: "s-new" });
    expect(ArchiveForkRequest.safeParse({ targetMachineId: "", newSessionId: "s-new" }).success).toBe(false);

    const res = { newSessionId: "s-new", archiveId: "a-1" };
    expect(ArchiveForkResponse.parse(res)).toEqual(res);

    const event = {
      type: "session.fork",
      archiveSessionId: "s-old",
      newSessionId: "s-new",
      parentSessionId: "s-old",
      vendor: "claude",
      cwd: "C:\\repo",
      workspaceId: "w-1",
    };
    expect(SessionForkEvent.parse(event)).toEqual(event);
    expect(SessionForkEvent.safeParse({ ...event, vendor: "unknown" }).success).toBe(false);
  });
});

describe("T7 archive key rotation schemas", () => {
  it("validates rotate requests, responses, and live events", () => {
    expect(ArchiveRotateKeyRequest.parse({})).toEqual({});
    expect(ArchiveRotateKeyRequest.parse({ reason: "revoke u-1" })).toEqual({ reason: "revoke u-1" });
    expect(ArchiveRotateKeyResponse.parse({ newKeyId: 1 })).toEqual({ newKeyId: 1 });

    const event = {
      type: "session.rotate-key",
      sessionId: "s-1",
      archiveId: "a-1",
      newKeyId: 2,
    };
    expect(SessionRotateKeyEvent.parse(event)).toEqual(event);
    expect(SessionRotateKeyEvent.safeParse({ ...event, type: "session.fork" }).success).toBe(false);
  });
});

describe("U6 org tree + checkout schemas", () => {
  it("validates org trees with checkout nodes", () => {
    const tree = {
      workspaces: [{
        workspaceId: "w-1",
        name: "Acme",
        role: "owner",
        createdAt: new Date().toISOString(),
        projects: [{
          projectId: "p-1",
          workspaceId: "w-1",
          name: "Site",
          createdAt: new Date().toISOString(),
          checkouts: [{
            checkoutId: "co-1",
            projectId: "p-1",
            machineId: "m-1",
            path: "/repo/site",
            daemonProjectId: "dp-1",
            createdAt: new Date().toISOString(),
          }],
        }],
      }],
    };
    expect(OrgTree.parse(tree)).toEqual(tree);
  });

  it("validates checkout create requests", () => {
    const req = { machineId: "m-1", path: "/repo/site", daemonProjectId: "dp-1" };
    expect(CheckoutCreateRequest.parse(req)).toEqual(req);
    expect(CheckoutCreateRequest.parse({ machineId: "m-1", path: "/repo/site" })).toEqual({ machineId: "m-1", path: "/repo/site" });
    expect(CheckoutCreateRequest.safeParse({ machineId: "m-1", path: "" }).success).toBe(false);
    expect(CheckoutCreateRequest.safeParse({ machineId: "m-1", path: "/repo/site", daemonProjectId: "" }).success).toBe(false);
  });

  it("validates org events", () => {
    const event = {
      type: "org",
      change: "checkout.created",
      workspaceId: "w-1",
      projectId: "p-1",
      checkoutId: "co-1",
    };
    expect(OrgEvent.parse(event)).toEqual(event);
    expect(OrgEvent.parse({ type: "org", change: "member.changed", workspaceId: "w-1" }))
      .toEqual({ type: "org", change: "member.changed", workspaceId: "w-1" });
    expect(OrgEvent.safeParse({ type: "org", change: "unknown", workspaceId: "w-1" }).success).toBe(false);
  });
});

describe("relay forwarding schemas (0b)", () => {
  it("accepts machine- and session-scope frames; rejects session scope without sessionId", () => {
    const mf = { type: "relay.frame", scope: "machine", machineId: "m-1", nonce: "n", ciphertext: "c" };
    expect(RelayFrame.parse(mf)).toEqual(mf);
    const sf = { type: "relay.frame", scope: "session", machineId: "m-1", sessionId: "s-1", nonce: "n", ciphertext: "c" };
    expect(RelayFrame.parse(sf)).toEqual(sf);
    expect(RelayFrame.safeParse({ ...sf, sessionId: undefined }).success).toBe(false);
    expect(RelayFrame.safeParse({ ...mf, ciphertext: "" }).success).toBe(false);
  });

  it("accepts key grants and the uplink/event wrappers", () => {
    const grant = {
      scope: "session", machineId: "m-1", sessionId: "s-1", granteeUserId: "u-1",
      boxedKey: "bk", nonce: "n", senderPublicKey: "mpk",
    };
    expect(KeyGrant.parse(grant)).toEqual(grant);
    const machineGrant = { ...grant, scope: "machine", sessionId: undefined };
    delete (machineGrant as Record<string, unknown>).sessionId;
    expect(KeyGrant.parse(machineGrant)).toEqual(machineGrant);
    const up = { type: "uplink.key.grant", grant };
    expect(UplinkMessage.parse(up)).toEqual(up);
    const ev = { type: "key.grant", grant };
    expect(KeyGrantEvent.parse(ev)).toEqual(ev);
  });

  it("accepts room requests and rejects unknown kinds", () => {
    expect(RoomRequest.parse({ type: "machine.join", machineId: "m-1" })).toEqual({ type: "machine.join", machineId: "m-1" });
    expect(RoomRequest.parse({ type: "session.join", sessionId: "s-1" })).toEqual({ type: "session.join", sessionId: "s-1" });
    expect(RoomRequest.parse({ type: "session.leave", sessionId: "s-1" })).toEqual({ type: "session.leave", sessionId: "s-1" });
    expect(RoomRequest.safeParse({ type: "room.join", roomId: "x" }).success).toBe(false);
  });

  it("accepts the machine owner response", () => {
    const owner = { userId: "u-1", publicKey: "upk", displayName: "Yihao" };
    expect(MachineOwnerResponse.parse(owner)).toEqual(owner);
  });
});
describe("relay presence schemas (0c)", () => {
  it("accepts uplink.presence deltas", () => {
    const msg = {
      type: "uplink.presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Local" }],
    };
    expect(UplinkPresence.parse(msg)).toEqual(msg);
    expect(UplinkMessage.parse(msg)).toEqual(msg);
  });

  it("accepts user online/offline registry events", () => {
    const on = { type: "registry.user.online", userId: "u-1" };
    const off = { type: "registry.user.offline", userId: "u-1" };
    expect(RegistryEvent.parse(on)).toEqual(on);
    expect(RegistryEvent.parse(off)).toEqual(off);
  });
});

describe("RegistrySession.state", () => {
  const base = {
    sessionId: "s-1",
    machineId: "m-1",
    status: "running" as const,
    encryptedMeta: "blob",
    updatedAt: "2026-06-15T09:30:00.000Z",
  };

  /**
   * **Dead, not occupied.** The requirement is that a machine which does not report a state is not
   * assumed *alive*; `dead` meets that without the cost that made `occupied` wrong everywhere else —
   * it would make every session on a machine running an older daemon permanently unwritable, with
   * nothing the user could do about it.
   *
   * Safe because this index is coarse by construction: the relay never decrypts the rest, so the
   * value is a routing hint. Acting on it asks the session's own daemon, which derives liveness from
   * the vendor registry on the machine where the process would actually be — the only party that can
   * see the truth, checking at the moment it matters.
   */
  it("defaults to dead when a machine reports no state", () => {
    expect(RegistrySession.parse(base).state).toBe("dead");
  });

  /** A legacy machine sending `class` is mapped, and never reaches the default above. */
  it("maps a legacy class rather than falling through to the default", () => {
    expect(RegistrySession.parse({ ...base, class: "human-started" }).state).toBe("occupied");
    expect(RegistrySession.parse({ ...base, class: "app-managed" }).state).toBe("alive");
  });
});

describe("private workspace & signed share manifest schemas (#981)", () => {
  it("accepts ShareManifestEntry, ShareManifestBody, and SignedShareManifest", () => {
    const entry = { userId: "u-2", role: "observer" as const, upk: "upk-sharee" };
    expect(ShareManifestEntry.parse(entry)).toEqual(entry);
    expect(ShareManifestEntry.parse({ ...entry, expiresAt: "2027-01-01T00:00:00.000Z" }).expiresAt)
      .toBe("2027-01-01T00:00:00.000Z");

    const body = {
      machineId: "m-1",
      ownerUserId: "u-1",
      ownerUpk: "upk-owner",
      version: 1,
      issuedAt: "2026-12-08T00:00:00.000Z",
      entries: [entry],
    };
    expect(ShareManifestBody.parse(body)).toEqual(body);
    expect(ShareManifestBody.safeParse({ ...body, version: 0 }).success).toBe(false);

    const signed = { manifest: body, sig: "sig-b64" };
    expect(SignedShareManifest.parse(signed)).toEqual(signed);
  });

  it("accepts trustMode and requirePrivate on enrolment and permissions shapes", () => {
    expect(WorkspaceCreateRequest.parse({ name: "Secret", trustMode: "private" }).trustMode).toBe("private");
    expect(EnrollMachineWithKeyRequest.parse({
      authKey: "k",
      publicKey: "pk",
      name: "box",
      requirePrivate: true,
    }).requirePrivate).toBe(true);
    expect(EnrollMachineWithKeyResponse.parse({
      machineId: "m-1",
      workspaceId: "w-1",
      role: "member",
      trustMode: "private",
    }).trustMode).toBe("private");
    const perms = MachinePermissionsResponse.parse({
      machineId: "m-1",
      workspaceId: "w-1",
      shared: true,
      trustMode: "private",
      roles: { owner: "write", admin: "write", member: "read", viewer: "none" },
      users: [{
        userId: "u-2",
        displayName: "Bob",
        workspaceRole: "member",
        grant: "write",
        effective: "write",
        upk: "upk-bob",
      }],
      shareManifest: null,
    });
    expect(perms.trustMode).toBe("private");
    expect(perms.users[0].upk).toBe("upk-bob");
    expect(perms.shareManifest).toBeNull();
  });
});
