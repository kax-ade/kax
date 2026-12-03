import { describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { AccountSettings, choseSecureMode, type AccountSettingsProps } from "./AccountSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * What these own, and what they deliberately do not.
 *
 * The crypto -- that the new code opens the wrap and the old one stops working -- is proved in
 * `relay/recovery-rotation.test.ts`, which runs under node because argon2id and jsdom's `TextEncoder`
 * produce `Uint8Array`s from a realm tweetnacl refuses. What is left here is the part a screenshot
 * cannot check and the crypto test cannot see: that nothing is sent before the user consents, and
 * that a failed write never puts a code on screen.
 */
const noop = () => ({}) as unknown as Controller;

function server(over: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: "https://relay.test#u-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: "pk",
    secretKey: "sk",
    displayName: "tester",
    usk: "usk-held",
    ...over,
  };
}

/** The server rows are a remote surface: drawn only with remote workspaces switched on. */
function remoteStore() {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: true });
  return store;
}

function renderSection(servers: JoinedServer[], injected: AccountSettingsProps = {}) {
  const store = remoteStore();
  store.setState({ servers });
  return render(
    <AppProvider value={{ store, controller: noop() }}>
      <AccountSettings {...injected} />
    </AppProvider>,
  );
}

/**
 * The same section, but with the membership actually signed in on this device.
 *
 * The avatar routes are Bearer-authenticated and the bearer lives on the *membership's own* context,
 * not on the active one - this list is every server joined, including ones this client is not
 * connected to. So a row is only a control once its context carries a token, which is the state this
 * builds and `renderSection` deliberately does not.
 */
function renderSignedIn(joined: JoinedServer, injected: AccountSettingsProps = {}) {
  const store = remoteStore();
  store.getState().addServer(joined);
  store.getState().ensureContextForServer(joined);
  store.getState().patchContext(joined.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "tok";
  });
  const view = render(
    <AppProvider value={{ store, controller: noop() }}>
      <AccountSettings {...injected} />
    </AppProvider>,
  );
  return { ...view, store };
}

/*
  jsdom has neither half of the object-URL API, and both are on the path a picture takes here: the
  read ends in `createObjectURL` and replacing one ends in `revokeObjectURL`.
*/
/*
  Defined **unconditionally**, and as configurable own properties, rather than with `??=`.

  `??=` assumes the runtime does not already have these, which is a claim about jsdom that the
  process outside jsdom can falsify: Node has had `URL.createObjectURL` since v16, so whether the
  name is already taken -- and by what -- varies with the Node the suite happens to run under. When
  the native survives, `vi.spyOn` below is spying on a function that expects a `node:buffer` Blob and
  is handed a jsdom one, so it throws; `fetchAvatarBlobUrl` catches, returns `undefined`, and the
  failures read as "no picture was drawn" rather than as "this stub did not take".

  That is precisely what happened: green on Node 26 locally, four failures on Node 22 in CI, same
  commit. `defineProperty` makes the spy target a plain, configurable, writable own property in
  every runtime, so the test depends on nothing the environment supplies.
*/
Object.defineProperty(URL, "createObjectURL", {
  value: () => "blob:stub",
  writable: true,
  configurable: true,
});
Object.defineProperty(URL, "revokeObjectURL", {
  value: () => {},
  writable: true,
  configurable: true,
});

/** The status probe, injected: see `Injected` in the component for why not via `fetchImpl`. */
/*
 * `recoveryPublicKey: null` on purpose in the shared helper: these cases are about the three-way row
 * state and the consent machine, not about key matching, and a placeholder like "rpk" is not a real
 * ed25519 public key -- so once the match check landed it would have pushed every one of them into
 * the mismatch row. Null is the relay saying nothing about which key, which the component treats as
 * "no check possible". The match itself has its own two tests, with real keypairs.
 */
function statusImpl(provisioned: boolean) {
  return vi.fn(async () => ({
    provisioned,
    recoveryPublicKey: null,
    devicesMissingWrap: [],
  }));
}

/** A probe that fails, for the unreachable-relay row. */
function failingStatus(detail: string) {
  return vi.fn(async () => {
    throw new Error(detail);
  });
}

describe("AccountSettings", () => {
  /**
   * Remote workspaces off, the desktop default: the page is the local profile alone, even with a
   * server on file - no rows, no recovery, nothing about signing in.
   */
  it("shows only the local profile while remote workspaces are off", () => {
    const store = createSessionStore();
    store.setState({ servers: [server()] });
    render(<AppProvider value={{ store, controller: noop() }}><AccountSettings statusImpl={statusImpl(true)} /></AppProvider>);
    expect(screen.getByRole("textbox", { name: "Display name" })).toBeDefined();
    expect(screen.queryByText(/relay\.test/)).toBeNull();
    expect(screen.queryByText(/No servers joined/)).toBeNull();
    expect(screen.queryByText(/Recovery code/)).toBeNull();
  });

  it("offers regeneration only when the account is provisioned and this device holds the key", async () => {
    renderSection([server()], { statusImpl: statusImpl(true) });
    expect(await screen.findByText("Recovery code: configured")).toBeDefined();
    expect(screen.getByRole("button", { name: "Regenerate recovery code" })).toBeDefined();
  });

  it("explains, without offering a button, when this device holds no key", async () => {
    renderSection([server({ usk: undefined, recoverySecretKey: undefined })], { statusImpl: statusImpl(true) });
    expect(await screen.findByText("Recovery code: configured, but not on this device")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
  });

  it("explains, without offering a button, when recovery was never set up", async () => {
    renderSection([server()], { statusImpl: statusImpl(false) });
    expect(await screen.findByText("Recovery code: never set up")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
  });

  it("offers no button when the key held here is not the account's, and says which it is", async () => {
    // Raised in review: this device holds *a* key, so the old two-way test called it rotatable, and
    // rotating would have replaced a working wrap with one sealed to the wrong secret.
    const account = generateSigningKeyPair();
    const somethingElse = generateSigningKeyPair();
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "NEVER-SHOWN" }));
    renderSection([server({ usk: somethingElse.secretKey })], {
      statusImpl: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
        devicesMissingWrap: [],
      })),
      rotateImpl,
    });

    expect(await screen.findByText("Recovery code: configured, with a different key")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
    expect(rotateImpl).not.toHaveBeenCalled();
  });

  it("offers the button when the key held here is the account's", async () => {
    const account = generateSigningKeyPair();
    renderSection([server({ usk: account.secretKey })], {
      statusImpl: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
        devicesMissingWrap: [],
      })),
    });

    expect(await screen.findByRole("button", { name: "Regenerate recovery code" })).toBeDefined();
  });

  it("says the status could not be checked rather than calling it un-provisioned", async () => {
    // The distinction matters: "never set up" beside an unreachable relay would invite someone to
    // provision a second key over a first one they still hold.
    renderSection([server()], { statusImpl: failingStatus("getting recovery status failed (503).") });
    expect(await screen.findByText("Recovery code: could not be checked")).toBeDefined();
    // Said as an alert, like the account's other failures, so it is heard and wraps whole.
    expect(screen.getByText(/503/).getAttribute("role")).toBe("alert");
    expect(screen.queryByText("Recovery code: never set up")).toBeNull();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
  });

  it("sends nothing until the named consent button is pressed", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "AAAA-BBBB-CCCC-DDDD" }));
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));

    // The consent screen is up and the warning is on it. Nothing has been sent.
    expect(screen.getByText(/This does not help if your old code leaked/)).toBeDefined();
    expect(rotateImpl).not.toHaveBeenCalled();
    expect(screen.queryByText("AAAA-BBBB-CCCC-DDDD")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));
    await waitFor(() => expect(rotateImpl).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("AAAA-BBBB-CCCC-DDDD")).toBeDefined();
  });

  it("cancelling consent sends nothing and returns to the button", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "NEVER-SHOWN" }));
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(rotateImpl).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Regenerate recovery code" })).toBeDefined();
  });

  it("shows no code when the write fails, and says the old one still works", async () => {
    const rotateImpl = vi.fn(async () => {
      throw new Error("replacing the recovery code failed (503).");
    });
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));

    expect(await screen.findByText(/Your old code still works/)).toBeDefined();
    // The one thing that must never happen: a code written down for a wrap that never landed.
    expect(screen.queryByText(/^[A-Z0-9]{4}-/)).toBeNull();
  });

  it("reports an un-provisioned account from the write without claiming success", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "not-provisioned" as const }));
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));

    expect(await screen.findByText(/no recovery key to replace/)).toBeDefined();
  });

  it("saves the shown code to a file with the code and the caveat in it", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "QRST-7HJK-2WXY-4MNP" }));
    const saveImpl = vi.fn(async () => "saved" as const);
    renderSection([server()], {
      statusImpl: statusImpl(true),
      rotateImpl,
      saveImpl,
      now: new Date("2026-08-19T10:00:00Z"),
    });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));
    fireEvent.click(await screen.findByLabelText("save recovery code to a file"));

    await waitFor(() => expect(saveImpl).toHaveBeenCalledTimes(1));
    const [contents, filename] = saveImpl.mock.calls[0] as unknown as [string, string];
    expect(contents).toContain("QRST-7HJK-2WXY-4MNP");
    expect(filename).toBe("cadre-recovery-code-relay.test-2026-08-19.txt");
    // Exact, not /saved/: that also matches the "I saved it" button and would pass without a status.
    expect(await screen.findByText("saved")).toBeDefined();
  });
});



/*
  The profile picture, which shares this section because it is the other thing that is true of an
  account rather than of a session.

  These own the wiring rather than the image maths: that the bytes leaving are the *resized* ones,
  that a row with no token offers nothing, and that a failed write says so instead of silently
  leaving the old face up. `avatar-image.ts` owns whether the resize itself is right, and it cannot
  run here at all - jsdom has no `OffscreenCanvas`, which is exactly why the resize is injected.
*/
/**
 * "Export recovery key" (#755). The file itself -- its format, its 0600 mode, and that it recovers
 * the account -- is owned by the Rust verb's tests and by `relay/recovery-key-roundtrip.test.ts`.
 * What this owns is the screen: offered only where this device holds the account's own key, nothing
 * exported before the warning is acknowledged, and the right account named to the host.
 */
/**
 * #980, owner decision 2026-10-26: an account that chose Secure tier keeps it, and Settings says so
 * in a read-only note. An account in the default mode sees nothing new.
 */
describe("the Secure mode note", () => {
  function tierStatus(over: { secure?: boolean; secureTierChosen?: boolean; provisioned?: boolean }) {
    return vi.fn(async () => ({
      provisioned: over.provisioned ?? true,
      recoveryPublicKey: null,
      devicesMissingWrap: [],
      rootWrapKinds: over.secure === false ? ["password" as const] : [],
      ...(over.secure === undefined ? {} : { secure: over.secure }),
      ...(over.secureTierChosen === undefined ? {} : { secureTierChosen: over.secureTierChosen }),
    }));
  }

  it("tells a Secure-mode account that the password alone will not unlock it, and how to recover", async () => {
    renderSection([server()], { statusImpl: tierStatus({ secure: true, secureTierChosen: true }) });
    const note = await screen.findByRole("note", { name: "Secure mode" });
    expect(note.textContent).toContain("This account is in Secure mode.");
    expect(note.textContent).toContain("Your password alone cannot unlock it on a new device.");
    expect(note.textContent).toContain("your recovery code (or an exported recovery key), or another device that holds this account's key");
    expect(note.textContent).toContain("docs/user-guide.md");
    // Read-only: nothing in the note changes the mode.
    expect(note.querySelectorAll("button, input, a, [role=switch], [role=radio]")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /secure|normal|password unlock/i })).toBeNull();
  });

  it("is said on a device that does not hold the root, too", async () => {
    renderSection([server({ usk: undefined, recoverySecretKey: undefined })], {
      statusImpl: tierStatus({ secure: true, secureTierChosen: true }),
    });
    expect(await screen.findByText("Recovery code: configured, but not on this device")).toBeDefined();
    expect(screen.getByRole("note", { name: "Secure mode" })).toBeDefined();
  });

  it("says nothing new for an account in the default mode", async () => {
    renderSection([server()], { statusImpl: tierStatus({ secure: false, secureTierChosen: false }) });
    expect(await screen.findByText("Recovery code: configured")).toBeDefined();
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByText(/Secure mode/)).toBeNull();
  });

  it("is said in Chinese too", async () => {
    await changeLocale("zh-CN");
    try {
      renderSection([server()], { statusImpl: tierStatus({ secure: true, secureTierChosen: true }) });
      const note = await screen.findByRole("note", { name: "安全模式" });
      expect(note.textContent).toContain("仅凭密码无法在新设备上解锁它");
    } finally {
      await act(async () => {
        await changeLocale(DEFAULT_LOCALE);
      });
    }
  });

  it("is claimed only when the relay reports both the choice and no password wrap", () => {
    const base = { recoveryPublicKey: null, devicesMissingWrap: [] };
    expect(choseSecureMode({ ...base, provisioned: true, secure: true, secureTierChosen: true })).toBe(true);
    // Secure only by default: healed to password unlock on the next password sign-in.
    expect(choseSecureMode({ ...base, provisioned: true, secure: true, secureTierChosen: false })).toBe(false);
    // The relay says the password reaches the root: never claim otherwise.
    expect(choseSecureMode({ ...base, provisioned: true, secure: false, secureTierChosen: true })).toBe(false);
    // An older relay that reports neither field: not known, so not claimed.
    expect(choseSecureMode({ ...base, provisioned: true })).toBe(false);
    // Vacuously secure: nothing to unlock yet.
    expect(choseSecureMode({ ...base, provisioned: false, secure: true, secureTierChosen: true })).toBe(false);
  });
});

describe("exporting the recovery key", () => {
  it("is offered only where this device holds the account's key", async () => {
    renderSection([server()], { statusImpl: statusImpl(true), exportKeyAvailable: true });
    expect(await screen.findByRole("button", { name: "Export recovery key" })).toBeDefined();
  });

  it("is not offered on a device that holds no key", async () => {
    renderSection([server({ usk: undefined, recoverySecretKey: undefined })], {
      statusImpl: statusImpl(true),
      exportKeyAvailable: true,
    });
    await screen.findByText("Recovery code: configured, but not on this device");
    expect(screen.queryByRole("button", { name: "Export recovery key" })).toBeNull();
  });

  it("is not offered on a device holding the wrong key", async () => {
    const account = generateSigningKeyPair();
    const other = generateSigningKeyPair();
    renderSection([server({ usk: other.secretKey })], {
      statusImpl: vi.fn(async () => ({ provisioned: true, recoveryPublicKey: account.publicKey, devicesMissingWrap: [] })),
      exportKeyAvailable: true,
    });
    await screen.findByText("Recovery code: configured, with a different key");
    expect(screen.queryByRole("button", { name: "Export recovery key" })).toBeNull();
  });

  it("exports nothing until the warning is acknowledged, then names this account to the host", async () => {
    const exportKeyImpl = vi.fn(async () => true);
    renderSection([server()], {
      statusImpl: statusImpl(true),
      exportKeyAvailable: true,
      exportKeyImpl,
      now: new Date("2026-09-25T12:00:00Z"),
    });

    fireEvent.click(await screen.findByRole("button", { name: "Export recovery key" }));
    expect(screen.getByText(/The exported file IS your account/)).toBeDefined();
    expect(exportKeyImpl).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Choose where to save it" }));
    await waitFor(() => expect(exportKeyImpl).toHaveBeenCalledTimes(1));
    expect(exportKeyImpl).toHaveBeenCalledWith({
      relayUrl: "https://relay.test",
      userId: "u-1",
      suggestedName: "cadre-recovery-key-relay.test-2026-09-25.txt",
    });
    expect(await screen.findByText(/Keep it in a password manager/)).toBeDefined();
  });

  it("says nothing was saved when the dialog is dismissed, and reports a failure", async () => {
    // First call: the dialog dismissed. Second: the sidecar refused the write.
    let calls = 0;
    const exportKeyImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return false;
      throw new Error("error: could not create /x (Permission denied)");
    });
    renderSection([server()], { statusImpl: statusImpl(true), exportKeyAvailable: true, exportKeyImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Export recovery key" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose where to save it" }));
    await waitFor(() => expect(exportKeyImpl).toHaveBeenCalledTimes(1));
    await screen.findByRole("button", { name: "Export recovery key" });
    expect(screen.queryByText(/Keep it in a password manager/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Export recovery key" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose where to save it" }));
    expect(await screen.findByText(/Permission denied/)).toBeDefined();
  });

  it("points at the CLI rather than offering a download when there is no desktop host", async () => {
    renderSection([server()], { statusImpl: statusImpl(true), exportKeyAvailable: false });
    expect(await screen.findByText(/cadre account export-recovery-key/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Export recovery key" })).toBeNull();
  });
});

describe("deleting the account", () => {
  it("is offered on a signed-in membership", async () => {
    renderSignedIn(server(), { statusImpl: statusImpl(true) });
    expect(await screen.findByRole("button", { name: "Delete account..." })).toBeTruthy();
  });

  /**
   * Renders a signed-in membership and deletes it through the form, labelled in `labels`' language,
   * and returns the notice that says so.
   *
   * Found **by its text**, then checked to be the status region. `findByRole("status")` alone raced
   * `DeviceApprovals`, which renders a status of its own ("Could not list this account's machines")
   * once its request to the test server fails — whichever landed first was the one returned, and
   * the macOS nightly caught it (#1240).
   */
  async function deleteThroughTheForm(labels: { open: string; password: string; confirm: string; notice: string }) {
    const store = remoteStore();
    const joined = server();
    store.getState().addServer(joined);
    store.getState().ensureContextForServer(joined);
    store.getState().patchContext(joined.serverId, (ctx) => {
      if (ctx.identity) ctx.identity.accessToken = "tok";
    });
    const controller = {
      disconnectContext: vi.fn(async () => {}),
      forgetRelayCache: vi.fn(async () => {}),
    } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <AccountSettings statusImpl={statusImpl(true)} deleteImpl={vi.fn(async () => ({ kind: "deleted" as const }))} />
      </AppProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: labels.open }));
    fireEvent.change(screen.getByLabelText(labels.password), { target: { value: "pw-pw-pw-pw" } });
    fireEvent.click(screen.getByRole("button", { name: labels.confirm }));
    const notice = await screen.findByText(labels.notice);
    expect(notice.getAttribute("role")).toBe("status");
    return { notice, store };
  }

  it("says the account was deleted after its row has gone", async () => {
    const { store } = await deleteThroughTheForm({
      open: "Delete account...",
      password: "Your account password",
      confirm: "Delete account permanently",
      notice: "Your account on relay.test was deleted.",
    });
    expect(store.getState().servers).toHaveLength(0);
  });

  /** #1104: the notice lives in the parent, so translating `DeleteAccount` alone never reached it. */
  it("says so in Chinese too", async () => {
    await changeLocale("zh-CN");
    try {
      await deleteThroughTheForm({
        open: "删除账户...",
        password: "你的账户密码",
        confirm: "永久删除账户",
        notice: "你在 relay.test 上的账户已删除。",
      });
    } finally {
      await act(async () => {
        await changeLocale(DEFAULT_LOCALE);
      });
    }
  });

  it("is not offered where this device holds no token for the membership", async () => {
    renderSection([server()], { statusImpl: statusImpl(true) });
    await screen.findByText(/Recovery code/);
    expect(screen.queryByRole("button", { name: "Delete account..." })).toBeNull();
  });
});

describe("the profile picture", () => {
  /** A relay that answers every avatar request with "no picture", so a row settles on the initial. */
  function noPicture() {
    return vi.fn(async () => new Response("", { status: 404 }));
  }

  it("uploads what the resize produced, not the file the user picked", async () => {
    const resized = new Blob(["small"], { type: "image/png" });
    const toAvatarPngImpl = vi.fn(async () => resized);
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === "PUT"
        ? new Response(JSON.stringify({ version: "v2" }), { status: 200 })
        : new Response("", { status: 404 }));

    renderSignedIn(server(), {
      statusImpl: statusImpl(true),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      toAvatarPngImpl,
    });

    const picker = screen.getByLabelText("Profile picture for tester") as HTMLInputElement;
    const chosen = new File(["a-very-large-photo"], "me.jpg", { type: "image/jpeg" });
    fireEvent.change(picker, { target: { files: [chosen] } });

    await waitFor(() => expect(toAvatarPngImpl).toHaveBeenCalledWith(chosen));
    const put = fetchImpl.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(put).toBeDefined();
    expect((put![1] as RequestInit).body).toBe(resized);
  });

  it("says what went wrong rather than leaving a silent failure", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === "PUT"
        ? new Response("that is not an image", { status: 415 })
        : new Response("", { status: 404 }));

    renderSignedIn(server(), {
      statusImpl: statusImpl(true),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      toAvatarPngImpl: async (b) => b,
    });

    fireEvent.change(screen.getByLabelText("Profile picture for tester"), {
      target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
    });

    expect(await screen.findByText(/that is not an image/)).toBeDefined();
  });

  /*
    A membership this device has never signed in on has no bearer, so there is no request it could
    make. It says so instead of offering a button whose only outcome is a 401.
  */
  it("offers nothing on a membership with no token here", async () => {
    renderSection([server()], { statusImpl: statusImpl(true), fetchImpl: noPicture() as unknown as typeof fetch });

    expect(await screen.findByText("Sign in on this server to set a picture.")).toBeDefined();
    expect((screen.getByRole("button", { name: "Upload a picture" }) as HTMLButtonElement).disabled).toBe(true);
  });

  /*
    Replacing the picture revokes the URL the row was showing, and unmounting revokes the last one.

    This row is the one place a `blob:` URL has no other owner. `fetchCurrentAvatarUrl` is uncached
    by design -- it must never hand back a picture the user has just replaced -- so every read mints
    a fresh URL and nothing but this component holds it. Before the fix, opening settings and
    pressing Replace three times left four decoded images alive for the life of the tab, and closing
    the dialog leaked the last one; jsdom does not complain, and neither does a browser, which is
    exactly why it needs a test rather than a look.
  */
  it("revokes the picture it was showing, on replace and on unmount", async () => {
    let minted = 0;
    const created = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++minted}`);
    const revoked: string[] = [];
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => void revoked.push(url));
    // Every read answers with bytes, so each one mints a URL this row then owns.
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === "PUT"
        ? new Response(JSON.stringify({ version: "v2" }), { status: 200 })
        : new Response(new Blob(["png"]), { status: 200 }));

    const view = renderSignedIn(server(), {
      statusImpl: statusImpl(true),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      toAvatarPngImpl: async (b) => b,
    });

    const first = await screen.findByRole("presentation", { hidden: true });
    expect(first.getAttribute("src")).toBe("blob:1");

    fireEvent.change(screen.getByLabelText("Profile picture for tester"), {
      target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
    });

    // The re-read after the write mints a second URL, and the first is let go rather than leaked.
    await waitFor(() => {
      expect((screen.getByRole("presentation", { hidden: true })).getAttribute("src")).not.toBe("blob:1");
    });
    expect(revoked).toContain("blob:1");

    // Closing the dialog is an unmount, and the URL still on screen is the row's to release.
    const showing = (screen.getByRole("presentation", { hidden: true })).getAttribute("src")!;
    view.unmount();
    expect(revoked).toContain(showing);
    // No URL minted here goes unreleased, which is the property rather than any one revoke above.
    expect(new Set(revoked).size).toBe(created.mock.results.length);
    created.mockRestore();
    revoke.mockRestore();
  });

  /** No picture yet means no Remove: there is nothing to take away, and the row says "Upload". */
  it("hides Remove until there is a picture", async () => {
    renderSignedIn(server(), {
      statusImpl: statusImpl(true),
      fetchImpl: noPicture() as unknown as typeof fetch,
    });

    expect(await screen.findByRole("button", { name: "Upload a picture" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it.each(["PUT", "DELETE"] as const)("releases the picture when a %s reload finishes after unmount", async (method) => {
    const create = vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:initial")
      .mockReturnValueOnce("blob:late");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    let finishReload!: (response: Response) => void;
    const reload = new Promise<Response>((resolve) => { finishReload = resolve; });
    const reloadStarted = vi.fn();
    let wrote = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (init?.method === method) {
        wrote = true;
        return method === "PUT" ? Response.json({ version: "v2" }) : new Response(null, { status: 204 });
      }
      if (!String(input).endsWith("/users/u-1/avatar")) return Response.json([]);
      if (!wrote) return new Response("initial");
      reloadStarted();
      return reload;
    };
    try {
      const view = renderSignedIn(server(), {
        statusImpl: statusImpl(true),
        fetchImpl,
        toAvatarPngImpl: async (blob) => blob,
      });
      expect(await screen.findByRole("button", { name: "Remove" })).toBeDefined();
      if (method === "PUT") {
        fireEvent.change(screen.getByLabelText("Profile picture for tester"), {
          target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
        });
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
      }
      await waitFor(() => expect(reloadStarted).toHaveBeenCalledOnce());
      view.unmount();
      await act(async () => { finishReload(new Response("late")); });
      expect(revoke.mock.calls).toEqual(create.mock.results.map(({ value }) => [value]));
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it("keeps the replacement when the initial picture finishes loading later", async () => {
    const create = vi.spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:replacement")
      .mockReturnValueOnce("blob:initial");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    let finishInitial!: (response: Response) => void;
    const initial = new Promise<Response>((resolve) => { finishInitial = resolve; });
    let wrote = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (init?.method === "PUT") {
        wrote = true;
        return Response.json({ version: "v2" });
      }
      if (!String(input).endsWith("/users/u-1/avatar")) return Response.json([]);
      return wrote ? new Response("replacement") : initial;
    };
    try {
      const view = renderSignedIn(server(), {
        statusImpl: statusImpl(true),
        fetchImpl,
        toAvatarPngImpl: async (blob) => blob,
      });
      fireEvent.change(screen.getByLabelText("Profile picture for tester"), {
        target: { files: [new File(["x"], "x.png", { type: "image/png" })] },
      });

      const picture = await screen.findByRole("presentation", { hidden: true });
      expect(picture.getAttribute("src")).toBe("blob:replacement");
      await act(async () => { finishInitial(new Response("initial")); });
      await waitFor(() => expect(revoke.mock.calls).toEqual([["blob:initial"]]));
      expect(screen.getByRole("presentation", { hidden: true }).getAttribute("src")).toBe("blob:replacement");

      view.unmount();
      expect(revoke.mock.calls).toEqual([["blob:initial"], ["blob:replacement"]]);
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });

  it.each([true, false])("finishes a pending removal after token rotation (success: %s)", async (success) => {
    const joined = server();
    let finishDelete!: () => void;
    const deleting = new Promise<void>((resolve) => { finishDelete = resolve; });
    const readTokens: Array<string | null> = [];
    let removed = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (init?.method === "DELETE") {
        await deleting;
        removed = success;
        return success
          ? new Response(null, { status: 204 })
          : new Response("removal rejected", { status: 401 });
      }
      if (!String(input).endsWith("/users/u-1/avatar")) return Response.json([]);
      readTokens.push(new Headers(init?.headers).get("authorization"));
      return removed ? new Response(null, { status: 404 }) : new Response("initial");
    };
    const { store } = renderSignedIn(joined, { statusImpl: statusImpl(true), fetchImpl });
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));

    await act(async () => {
      store.getState().patchContext(joined.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "rotated";
      });
    });
    const remove = await screen.findByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    await act(async () => { finishDelete(); });
    if (success) {
      expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
      expect(readTokens).toEqual(["Bearer tok", "Bearer rotated", "Bearer rotated"]);
      expect((screen.getByRole("button", { name: "Upload a picture" }) as HTMLButtonElement).disabled).toBe(false);
    } else {
      expect(screen.getByRole("alert").textContent).toContain("removal rejected");
      expect(readTokens).toEqual(["Bearer tok", "Bearer rotated"]);
      expect(remove.disabled).toBe(false);
    }
  });
});
