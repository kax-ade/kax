import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AltchaDeps } from "../../altcha/useAltcha.js";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { CredentialsStep } from "./CredentialsStep.js";

/**
 * The create-account tab asks for the password twice.
 *
 * This is the one screen in the flow where a typed password cannot be corrected by trying again:
 * `register` creates the account *with* the typo, and the relay has no idea anything went wrong -
 * it answers 200, the client logs straight in with the same string, and the mistake only surfaces
 * on some later machine that no longer has the value in memory. Hence a second box, and hence a
 * disabled button rather than a warning: there is nothing useful to do with a submission whose
 * password the user has not confirmed.
 */

/** No proof of work, so the button's only gate is the form itself. */
function noProof(): AltchaDeps {
  return {
    fetchChallenge: async () => null,
    solve: async () => ({ ok: true, payload: "P", number: 1 }),
  };
}

/** A relay that accepts the registration and the login that follows it, recording both bodies. */
function relayFetch(): { fetchImpl: typeof fetch; sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    sent.push({ path, ...(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>) });
    const bodies: Record<string, unknown> = {
      "/auth/register": { userId: "u1", emailVerificationRequired: false },
      "/auth/login": { token: "tok", refreshToken: "rt", userId: "u1", displayName: "Ada" },
    };
    return {
      ok: path in bodies,
      status: path in bodies ? 200 : 404,
      url: String(input),
      json: async () => bodies[path],
      text: async () => "{}",
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, sent };
}

function renderStep(props: Partial<Parameters<typeof CredentialsStep>[0]> = {}) {
  const onAuthenticated = vi.fn();
  const { fetchImpl, sent } = relayFetch();
  render(
    <CredentialsStep
      relayUrl="https://relay.test"
      onAuthenticated={onAuthenticated}
      fetchImpl={fetchImpl}
      altchaDeps={noProof()}
      {...props}
    />,
  );
  return { onAuthenticated, sent };
}

/** Everything the register tab needs except the confirmation. */
function fillRegister(password = "correct-horse"): void {
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
  fireEvent.change(screen.getByLabelText("display name"), { target: { value: "Ada Lovelace" } });
  fireEvent.change(screen.getByLabelText("password"), { target: { value: password } });
}

const createButton = () => screen.getByRole("button", { name: "Create account" });

/**
 * Wait until the proof-of-work gate has stopped holding the button down.
 *
 * Without this, "the button is disabled" is not an assertion about the confirmation at all: the
 * altcha state starts as `loading`, which disables the button on its own, so the check would pass
 * against a component that has no second box in it. `noProof` settles to `disabled`, and the
 * notice unmounts when it does -- which is the one observable signal that it has.
 */
async function proofSettled(): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId("altcha-status")).toBeNull());
}

describe("confirming the password on the register tab", () => {
  it("asks twice when creating an account and once when signing in", () => {
    renderStep({ initialMode: "register" });
    expect(screen.getByLabelText("confirm password")).toBeDefined();

    fireEvent.click(screen.getByRole("tab", { name: "Sign in" }));
    // Nothing to confirm on the way in: a typo there costs one round trip and no account.
    expect(screen.queryByLabelText("confirm password")).toBeNull();
  });

  it("will not submit an unconfirmed password", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    await proofSettled();
    // Every other field is valid and nothing else is holding the button, so this is the
    // confirmation and nothing else.
    expect(createButton()).toHaveProperty("disabled", true);
  });

  it("will not submit two passwords that disagree", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-hors" } });
    await proofSettled();

    expect(createButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("The two passwords don't match.")).toBeDefined();
  });

  it("says nothing about a mismatch before a confirmation has been typed", () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    // An empty box is not a wrong answer. Reporting one here would put an error under a field the
    // user has not reached, on the first keystroke of a password they are typing correctly.
    expect(screen.queryByText("The two passwords don't match.")).toBeNull();
  });

  it("withdraws the mismatch once the two agree", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    const confirm = screen.getByLabelText("confirm password");
    fireEvent.change(confirm, { target: { value: "correct-hors" } });
    expect(screen.getByText("The two passwords don't match.")).toBeDefined();

    fireEvent.change(confirm, { target: { value: "correct-horse" } });
    expect(screen.queryByText("The two passwords don't match.")).toBeNull();
    // Awaited, not because the match is async but because the proof-of-work notice starts out
    // "loading" and gates the button until it reports that this relay wants no proof.
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));
  });

  it("keeps the mismatch description mounted and referenced while the two still agree", () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    const confirm = screen.getByLabelText("confirm password");
    const describedBy = confirm.getAttribute("aria-describedby");
    expect(describedBy).toBe("signin-confirm-password-problem");

    /*
     * Present and empty rather than absent, which is the whole point of the empty paragraph.
     *
     * A description attached to a field that already has focus is not re-read by most screen
     * readers, and a live region that arrives at the same moment as its text is commonly treated
     * as new content rather than as a change to watch. A mismatch first appearing while the user
     * is still typing in this box -- the ordinary case -- would then be announced by neither.
     * So the region has to exist before there is anything to put in it.
     */
    const description = document.getElementById(String(describedBy));
    expect(description).not.toBeNull();
    expect(description?.textContent).toBe("");
    expect(description?.getAttribute("aria-live")).toBe("polite");
  });

  it("registers with the confirmed password, and sends it once", async () => {
    const { onAuthenticated, sent } = renderStep({ initialMode: "register" });
    fillRegister();
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-horse" } });
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));
    fireEvent.click(createButton());

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalled());
    /*
     * Every request, matched exactly rather than field by field.
     *
     * The confirmation is this client's own rule -- the relay is not told about it and has no
     * field for it -- so what has to be proved is that it appears *nowhere*, and a `toMatchObject`
     * plus a couple of guessed key names cannot prove that: it would pass just as happily against
     * a body carrying `passwordConfirmation`, or against a leak into the login that follows. So
     * these are whole-value equalities over the whole list, which fail on any key nobody named.
     */
    expect(sent).toEqual([
      {
        path: "/auth/register",
        email: "ada@example.com",
        password: "correct-horse",
        displayName: "Ada Lovelace",
      },
      { path: "/auth/login", email: "ada@example.com", password: "correct-horse" },
    ]);
  });

  /**
   * Editing the *first* box after the second one matched has to un-confirm the password.
   *
   * The comparison is between two current values and not a latch, but nothing above would notice
   * if it became one: every case types the password first and the confirmation second, so an
   * implementation that remembered "these matched once" would pass all of them and then let
   * somebody create an account with a password whose last keystrokes were never confirmed.
   */
  it("un-confirms the password when the first box is edited afterwards", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-horse" } });
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));

    fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse-battery" } });
    expect(createButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("The two passwords don't match.")).toBeDefined();
  });

  /**
   * A confirmation left behind by the register tab must not gate signing in.
   *
   * The state is shared across the tabs -- one component, one `confirmation` -- and the sign-in tab
   * has no box to correct it with. If `canSubmit` consulted it in both modes, starting to register,
   * mistyping the second box and then switching to sign in would leave the button dead with
   * nothing on screen explaining why, and no way to revive it but a reload.
   */
  // Switching flows while one is in flight would show a registration's result under the sign-in
  // tab. The other tab is locked until the request settles.
  it("locks the other tab while a sign-in is in flight", async () => {
    let finish!: (response: Response) => void;
    const fetchImpl = (() => new Promise<Response>((resolve) => { finish = resolve; })) as unknown as typeof fetch;
    renderStep({ fetchImpl });
    fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse" } });
    expect(screen.queryAllByRole("status").some((node) => node.textContent === "Working...")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(screen.getByRole("tab", { name: "Create account" })).toHaveProperty("disabled", true));
    expect(screen.getByRole("tab", { name: "Sign in" })).toHaveProperty("disabled", false);
    // The disabled submit's busy words are announced, since a disabled button's change is not read.
    expect(screen.getAllByRole("status").some((node) => node.textContent === "Working...")).toBe(true);
    finish({ ok: false, status: 401, url: "https://relay.test/auth/login", json: async () => ({}), text: async () => "{}" } as unknown as Response);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Create account" })).toHaveProperty("disabled", false));
  });

  it("does not let a mismatch left on the register tab gate signing in", async () => {
    renderStep({ initialMode: "register" });
    fillRegister();
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-hors" } });
    await proofSettled();
    expect(createButton()).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("tab", { name: "Sign in" }));
    const signIn = screen.getByRole("button", { name: "Sign in" });
    expect(signIn).toHaveProperty("disabled", false);
  });
});

/**
 * Which fields say they are mandatory, and which do not.
 *
 * `canSubmit` is the authority and it requires all four boxes, but a disabled button reports only
 * that *something* is missing -- it names no field. So each field has to say so itself, and the
 * interesting half of that is the negative: the two register-only fields must not claim to be
 * required while somebody is signing in, because that tab has no way to satisfy them.
 */
describe("marking the required fields", () => {
  /**
   * Every input on screen, in document order, paired with what it claims about being required.
   *
   * Deliberately the whole inventory rather than a lookup per field. "Is this one input marked?"
   * is the assertion that cannot fail usefully: it passes while the three fields beside it are
   * silently unmarked, which is the state this change is fixing -- and it would also pass if a
   * field that is *not* required grew the attribute. A whole-list equality fails in both
   * directions, and fails by showing which field is wrong.
   */
  const inputsWithRequired = (): [string, string | null][] =>
    [...document.querySelectorAll("input")].map((input) => [
      input.getAttribute("aria-label") ?? input.id,
      input.getAttribute("aria-required"),
    ]);

  it("marks the email and the password on the sign-in tab, and has nothing else to mark", () => {
    renderStep({ initialMode: "signin" });
    expect(inputsWithRequired()).toEqual([
      ["email", "true"],
      ["password", "true"],
    ]);
  });

  it("marks the display name and the confirmation too, on the tab that requires them", () => {
    renderStep({ initialMode: "register" });
    expect(inputsWithRequired()).toEqual([
      ["email", "true"],
      ["display name", "true"],
      ["password", "true"],
      ["confirm password", "true"],
    ]);
  });

  /**
   * Switching tabs has to withdraw the two claims, not just hide them.
   *
   * Pinned separately from the `initialMode` cases above because a future implementation could keep
   * the register-only fields mounted and hidden -- at which point "not rendered on sign-in" stops
   * being what makes this true, and a screen reader would be told about two mandatory fields the
   * user cannot see or fill.
   */
  it("withdraws the register-only requirements when the user switches to signing in", () => {
    renderStep({ initialMode: "register" });
    fireEvent.click(screen.getByRole("tab", { name: "Sign in" }));
    expect(inputsWithRequired()).toEqual([
      ["email", "true"],
      ["password", "true"],
    ]);
  });

  /**
   * Required and empty is not the same as wrong.
   *
   * The confirmation carries `aria-invalid` when the two values disagree, and a freshly opened
   * register tab must not have both at once: a field announced as required *and* invalid before a
   * single keystroke tells the user they have already made a mistake.
   */
  it("does not announce the untouched confirmation as invalid as well as required", () => {
    renderStep({ initialMode: "register" });
    const confirm = screen.getByLabelText("confirm password");
    expect(confirm.getAttribute("aria-required")).toBe("true");
    expect(confirm.getAttribute("aria-invalid")).toBeNull();

    // And once it really does disagree, both are true -- required is not withdrawn by being wrong.
    fillRegister();
    fireEvent.change(confirm, { target: { value: "correct-hors" } });
    expect(confirm.getAttribute("aria-required")).toBe("true");
    expect(confirm.getAttribute("aria-invalid")).toBe("true");
  });
});

/**
 * The eight-character minimum, and whether anything but the screen says so.
 *
 * `canSubmit` refuses a shorter password on register and the button simply stays dead, so the rule
 * is discoverable only by hitting it unless the field carries it. What has to be pinned is the
 * *link* -- input -> id -> element -> sentence -- because "the hint renders" passed against the
 * broken version, where the paragraph was on screen and attached to nothing.
 */
describe("announcing the password minimum", () => {
  const passwordField = () => screen.getByLabelText("password");
  /*
   * `aria-describedby` is a *list*, so it is split rather than used as an id.
   *
   * The field names two paragraphs now -- the standing rule and, once it has been broken, the
   * breach -- and resolving each one separately is what keeps the original point of these cases:
   * every id the attribute names has to land on an element that is actually on the page. Reading
   * the whole attribute as a single id would look up `"a b"`, find nothing, and fail for a reason
   * that has nothing to do with the wiring.
   */
  const descriptions = () =>
    (passwordField().getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter((id) => id !== "")
      .map((id) => document.getElementById(id));
  const description = () => descriptions().find((node) => node?.textContent !== "") ?? null;

  it("points the password field at the visible hint that states the minimum", () => {
    renderStep({ initialMode: "register" });

    // Resolved through the attribute rather than looked up by a hard-coded id, so this fails if the
    // reference is missing, misspelt, or points at an element that is not on the page.
    expect(description()).not.toBeNull();
    expect(description()?.textContent).toBe("At least 8 characters.");
    // And it is the paragraph the sighted user reads, not a second copy of the same sentence: one
    // catalog key, one node, nothing that can drift out of step.
    expect(description()).toBe(screen.getByText("At least 8 characters."));
  });

  /**
   * Described, not announced -- and the distinction is not cosmetic.
   *
   * The confirmation's mismatch needs a live region because it becomes true while focus is already
   * in the box. This rule is true before the first keystroke, so focus is when to read it. A live
   * region here would re-announce as the password grew, interrupting the user mid-password.
   */
  it("describes the rule statically instead of speaking on every keystroke", () => {
    renderStep({ initialMode: "register" });
    // Existence first, deliberately. Without it the case still fails when the reference is missing
    // -- but only because `null?.getAttribute()` is `undefined` rather than `null`, which is an
    // accident of optional chaining and not a statement about live regions.
    expect(description()).not.toBeNull();
    expect(document.getElementById("signin-password-hint")?.getAttribute("aria-live")).toBeNull();
    // The roles that announce, named rather than banning every role: `note` or `paragraph` here
    // would be inert, and forbidding them would only pin markup nobody argued about.
    expect(["status", "alert", "log", "timer", "marquee"]).not.toContain(
      description()?.getAttribute("role"),
    );

    const before = description()?.textContent;
    fireEvent.change(passwordField(), { target: { value: "abc" } });
    fireEvent.change(passwordField(), { target: { value: "correct-horse" } });
    // Unchanged text is what makes a static description silent: nothing for a reader to re-read.
    expect(description()?.textContent).toBe(before);
  });

  /**
   * `minLength` would state the same rule and cost more than it is worth.
   *
   * The submit button is disabled until `canSubmit` agrees, so no submit event fires and native
   * constraint validation never runs -- it enforces nothing here. What it *does* do is make a
   * half-typed password match `:invalid` on its way to being valid, on an `Input` primitive shared
   * by every form in the app. Pinned so that "just add minLength" has to argue with a test.
   */
  it("states the rule in the accessibility tree rather than as native validity", () => {
    renderStep({ initialMode: "register" });
    expect(passwordField().getAttribute("minlength")).toBeNull();
    expect(passwordField().getAttribute("pattern")).toBeNull();
  });

  /**
   * Sign-in enforces no minimum on purpose, so it must claim none.
   *
   * A password set under an older policy still has to work, and `canSubmit` lets any non-empty one
   * through on that tab. An unconditional reference would also dangle: the hint is not rendered
   * there, so `aria-describedby` would point at nothing.
   */
  /**
   * The gap this whole group used to leave open: the rule was stated, and its breach was not.
   *
   * A password of five characters left `canSubmit` refusing, the button grey, and every field
   * looking filled in -- so the only account of what was wrong was a hint two lines up that reads
   * as advice rather than as a verdict. The reported symptom was "I filled in everything and the
   * button is grey", which is what a form with nothing to say looks like from the outside.
   */
  const problem = () => document.getElementById("signin-password-problem");
  const tooShortText = "Too short. Choose a password of at least 8 characters.";

  it("says so in as many words once a short password has been left", () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");
    fireEvent.blur(passwordField());

    expect(screen.getByText(tooShortText)).toBeDefined();
    // Named by the field, not merely somewhere on the page: an error nothing points at is not
    // reachable from the box it is about.
    expect(descriptions()).toContain(problem());
    expect(passwordField().getAttribute("aria-invalid")).toBe("true");
  });

  /**
   * Not while it is still being typed.
   *
   * "Too short" is true of every password on its way to being long enough, so a message keyed on
   * the value alone reddens the field on keystroke one of eight and stays red for six more. Blur
   * is the user saying they are done with the box.
   */
  it("holds its tongue while the password is still being typed", () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");

    expect(screen.queryByText(tooShortText)).toBeNull();
    expect(passwordField().getAttribute("aria-invalid")).toBeNull();
  });

  it("does not call an untouched empty box too short", () => {
    renderStep({ initialMode: "register" });
    // Tabbing through a form without typing is not an error, any more than an empty confirmation
    // is a mismatch.
    fireEvent.blur(passwordField());

    expect(screen.queryByText(tooShortText)).toBeNull();
  });

  it("withdraws it the moment the password is long enough, without a second visit", async () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");
    fireEvent.blur(passwordField());
    expect(screen.getByText(tooShortText)).toBeDefined();

    // Still blurred: once the box has been left, the message tracks the value live. Making the
    // user leave the field a second time to be told they had fixed it would be its own small trap.
    fireEvent.change(passwordField(), { target: { value: "correct-horse" } });
    expect(screen.queryByText(tooShortText)).toBeNull();
    expect(passwordField().getAttribute("aria-invalid")).toBeNull();

    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "correct-horse" } });
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));
  });

  it("states the minimum once, not twice, while the breach is on screen", () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");
    fireEvent.blur(passwordField());

    // The violation restates the number, so the standing hint yields rather than printing "8"
    // twice under one field.
    expect(screen.queryByText("At least 8 characters.")).toBeNull();
    // Emptied, not unmounted: `aria-describedby` names it unconditionally on this tab, so a
    // reference that came and went would dangle exactly when the field is invalid.
    expect(document.getElementById("signin-password-hint")?.textContent).toBe("");
    expect(descriptions()).not.toContain(null);
  });

  /**
   * Announced, unlike the rule above it, and mounted before it has anything to announce.
   *
   * The breach becomes true after the user has already left the box, so a description alone would
   * never be re-read; and a live region that arrives at the same moment as its text is commonly
   * treated as new content rather than as a change to watch.
   */
  it("keeps the problem region mounted and polite from first paint", () => {
    renderStep({ initialMode: "register" });

    expect(problem()).not.toBeNull();
    expect(problem()?.textContent).toBe("");
    expect(problem()?.getAttribute("aria-live")).toBe("polite");
  });

  /**
   * A blur is not the only way to be done with the box, and relying on one leaves the original
   * complaint reachable.
   *
   * A password manager filling all four fields at once need not produce a focus/blur cycle, and
   * clicking the dead button cannot supply one either -- a disabled control takes no focus, so the
   * field it would have blurred keeps it. Both land on "every box full, button grey, nothing said",
   * which is the exact report this message exists to answer.
   */
  it("speaks for a filled-in form that never blurred the password", () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");
    // No blur anywhere: every field is set the way an autofill sets it.
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "short" } });

    expect(screen.getByText(tooShortText)).toBeDefined();
  });

  /**
   * The invariant the fix is really for, stated once rather than per-rule.
   *
   * `canSubmit` has four clauses and three of them fail against a visibly empty box, which speaks
   * for itself. The fourth failed against a box that looks exactly like a filled-in one -- so the
   * rule is that a form with nothing blank in it and a dead button must always say why.
   */
  it("never leaves every box full, the button dead, and the screen silent", async () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: "short" } });
    await proofSettled();

    expect(createButton()).toHaveProperty("disabled", true);
    for (const field of ["email", "display name", "password", "confirm password"]) {
      expect((screen.getByLabelText(field) as HTMLInputElement).value).not.toBe("");
    }
    // Something -- not this exact sentence -- has to be on screen accounting for the refusal.
    expect(document.getElementById("signin-password-problem")?.textContent).not.toBe("");
  });

  /**
   * The advertised minimum and the enforced one, pinned to each other.
   *
   * Both sentences interpolate the constant instead of spelling the number, so this reads the
   * number back off the screen and checks the button turns on at exactly that length. It fails if
   * the constant and the copy ever part company -- including through a catalog edit, which no test
   * of the component alone would see.
   */
  it("turns the button on at exactly the length the hint advertises", async () => {
    renderStep({ initialMode: "register" });
    const advertised = Number(/(\d+)/.exec(description()?.textContent ?? "")?.[1]);
    expect(Number.isInteger(advertised)).toBe(true);

    const oneShort = "a".repeat(advertised - 1);
    fillRegister(oneShort);
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: oneShort } });
    await proofSettled();
    expect(createButton()).toHaveProperty("disabled", true);

    const exactly = "a".repeat(advertised);
    fireEvent.change(passwordField(), { target: { value: exactly } });
    fireEvent.change(screen.getByLabelText("confirm password"), { target: { value: exactly } });
    await waitFor(() => expect(createButton()).toHaveProperty("disabled", false));
  });

  it("claims no minimum on the sign-in tab, where none is enforced", () => {
    renderStep({ initialMode: "register" });
    fillRegister("short");
    fireEvent.blur(passwordField());
    fireEvent.click(screen.getByRole("tab", { name: "Sign in" }));

    // Any non-empty password is accepted there, so one set under an older policy still works --
    // and a form that called it too short would be telling the user something false.
    expect(screen.queryByText(tooShortText)).toBeNull();
    expect(document.getElementById("signin-password-problem")).toBeNull();
    expect(passwordField().getAttribute("aria-invalid")).toBeNull();
  });

  it("withdraws the claim on the sign-in tab, where no minimum is enforced", () => {
    renderStep({ initialMode: "register" });
    fireEvent.click(screen.getByRole("tab", { name: "Sign in" }));

    expect(passwordField().getAttribute("aria-describedby")).toBeNull();
    expect(document.getElementById("signin-password-hint")).toBeNull();
    expect(screen.queryByText("At least 8 characters.")).toBeNull();
  });
});

/**
 * The one sentence in this component that is *generated* rather than labelled.
 *
 * Every other string here goes through `t`, and the catalogs declare
 * `signin.credentialsStep.mismatch` in both languages -- but the component was still rendering the
 * English literal, so nothing referenced the key. Neither i18n catalog test can see that: one
 * compares English against Chinese and the other looks for orphaned *Chinese* keys, and this key is
 * orphaned in both catalogs at once. Hence a rendering assertion in a second locale, which is the
 * only place the wiring is observable.
 *
 * Safe to switch the locale here because `pool: "forks"` gives each test file its own process, so
 * this cannot leak into the ~158 assertions on literal English elsewhere in the suite. Restored
 * anyway, for the cases below it in this file.
 */
describe("the mismatch message in another language", () => {
  afterEach(async () => {
    await changeLocale(DEFAULT_LOCALE);
  });

  it("translates rather than falling back to English", async () => {
    await changeLocale("zh-CN");
    renderStep({ initialMode: "register" });
    fillRegisterZh();
    fireEvent.change(screen.getByLabelText("确认密码"), { target: { value: "correct-hors" } });

    expect(screen.getByText("两次输入的密码不一致。")).toBeDefined();
    expect(screen.queryByText("The two passwords don't match.")).toBeNull();
  });
});

describe("tab keyboard navigation (#998)", () => {
  it("uses roving tabindex and switches tabs with ArrowRight/ArrowLeft/Home/End", () => {
    renderStep({ initialMode: "signin" });
    const signInTab = screen.getByRole("tab", { name: "Sign in" });
    const registerTab = screen.getByRole("tab", { name: "Create account" });

    expect(signInTab.tabIndex).toBe(0);
    expect(registerTab.tabIndex).toBe(-1);

    signInTab.focus();
    fireEvent.keyDown(signInTab, { key: "ArrowRight" });
    expect(document.activeElement).toBe(registerTab);
    expect(registerTab.getAttribute("aria-selected")).toBe("true");
    expect(registerTab.tabIndex).toBe(0);
    expect(signInTab.tabIndex).toBe(-1);

    fireEvent.keyDown(registerTab, { key: "Home" });
    expect(document.activeElement).toBe(signInTab);
    expect(signInTab.getAttribute("aria-selected")).toBe("true");
  });
});

/** `fillRegister`, against the Chinese labels. */
function fillRegisterZh(): void {
  fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "ada@example.com" } });
  fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Ada Lovelace" } });
  fireEvent.change(screen.getByLabelText("密码"), { target: { value: "correct-horse" } });
}
