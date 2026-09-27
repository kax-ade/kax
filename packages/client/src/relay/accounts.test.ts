import { describe, expect, it } from "vitest";
import { fetchAltchaChallenge, login, register } from "./accounts.js";

function stub(
  routes: Record<string, { status?: number; body?: unknown }>,
): { fetch: typeof fetch; bodies: Record<string, unknown> } {
  const bodies: Record<string, unknown> = {};
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname;
    if (init?.body) bodies[path] = JSON.parse(String(init.body));
    const answer = routes[path];
    if (!answer) throw new TypeError(`unstubbed ${path}`);
    const status = answer.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => answer.body,
      text: async () => JSON.stringify(answer.body ?? {}),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetch: impl, bodies };
}

const RELAY = "https://relay.example.com";

describe("login", () => {
  it("returns the tokens the relay issued", async () => {
    const { fetch, bodies } = stub({
      "/auth/login": {
        body: { token: "t", refreshToken: "r", userId: "u1", displayName: "Ada" },
      },
    });

    const result = await login(RELAY, "ada@example.com", "correct-horse", fetch);

    expect(result).toEqual({ token: "t", refreshToken: "r", userId: "u1", displayName: "Ada" });
    expect(bodies["/auth/login"]).toEqual({ email: "ada@example.com", password: "correct-horse" });
  });

  it("says the address is unconfirmed rather than that the password is wrong", async () => {
    // 403 is the verification gate, 401 is a bad credential. Collapsing them would send
    // someone to reset a password that was correct.
    const { fetch } = stub({ "/auth/login": { status: 403, body: { error: "email not verified" } } });
    await expect(login(RELAY, "a@example.com", "pw", fetch)).rejects.toThrow(/not been confirmed/i);
  });

  it("says an operator suspended the account rather than that the address is unconfirmed", async () => {
    // The other 403 (#747): clicking a confirmation link does nothing for a suspended account.
    const { fetch } = stub({ "/auth/login": { status: 403, body: { error: "account suspended" } } });
    await expect(login(RELAY, "a@example.com", "pw", fetch)).rejects.toThrow(/suspended by the relay's operator/i);
  });

  it("reports a bad credential without guessing which half was wrong", async () => {
    const { fetch } = stub({ "/auth/login": { status: 401, body: { error: "unauthorized" } } });
    await expect(login(RELAY, "a@example.com", "pw", fetch)).rejects.toThrow(/email or password/i);
  });
});

describe("register", () => {
  it("sends the proof and reports that no verification is needed", async () => {
    const { fetch, bodies } = stub({
      "/auth/register": { body: { userId: "u1", emailVerificationRequired: false } },
    });

    const result = await register(
      RELAY,
      { email: "a@example.com", password: "correct-horse", displayName: "Ada", altcha: "PROOF" },
      fetch,
    );

    expect(result).toEqual({ userId: "u1", emailVerificationRequired: false });
    expect(bodies["/auth/register"]).toEqual({
      email: "a@example.com",
      password: "correct-horse",
      displayName: "Ada",
      altcha: "PROOF",
    });
  });

  it("omits the proof entirely when there is none", async () => {
    // A relay with no key configured wants no `altcha` member at all.
    const { fetch, bodies } = stub({
      "/auth/register": { body: { userId: "u1", emailVerificationRequired: false } },
    });
    await register(RELAY, { email: "a@example.com", password: "pw12345678", displayName: "A" }, fetch);
    expect(bodies["/auth/register"]).not.toHaveProperty("altcha");
  });

  it("surfaces a stale proof as its own failure so the caller can re-solve", async () => {
    const { fetch } = stub({ "/auth/register": { status: 400, body: { error: "altcha expired" } } });
    await expect(
      register(RELAY, { email: "a@example.com", password: "pw12345678", displayName: "A", altcha: "P" }, fetch),
    ).rejects.toMatchObject({ altchaStale: true });
  });

  it("reports a taken address as something the user can fix", async () => {
    const { fetch } = stub({ "/auth/register": { status: 409, body: { error: "email already registered" } } });
    await expect(
      register(RELAY, { email: "a@example.com", password: "pw12345678", displayName: "A" }, fetch),
    ).rejects.toThrow(/already registered/i);
  });
});

describe("fetchAltchaChallenge", () => {
  it("returns the challenge when the relay asks for a proof", async () => {
    const challenge = {
      algorithm: "SHA-256",
      challenge: "aa",
      maxnumber: 1000,
      salt: "s?expires=1&",
      signature: "bb",
    };
    const { fetch } = stub({ "/auth/altcha/challenge": { body: challenge } });
    await expect(fetchAltchaChallenge(RELAY, fetch)).resolves.toEqual(challenge);
  });

  it("reads a 501 as 'this relay wants no proof' rather than as a failure", async () => {
    // The opt-out deployment, which is every dev stack. Treating the withdrawal as an error
    // would make local registration impossible.
    const { fetch } = stub({ "/auth/altcha/challenge": { status: 501, body: { error: "not served here" } } });
    await expect(fetchAltchaChallenge(RELAY, fetch)).resolves.toBeNull();
  });

  it("reads a 404 the same way, for an older relay", async () => {
    const { fetch } = stub({ "/auth/altcha/challenge": { status: 404 } });
    await expect(fetchAltchaChallenge(RELAY, fetch)).resolves.toBeNull();
  });

  it("still fails loudly on a real outage", async () => {
    // 503 is not "no proof needed" -- registering without one would just fail differently.
    const { fetch } = stub({ "/auth/altcha/challenge": { status: 503 } });
    await expect(fetchAltchaChallenge(RELAY, fetch)).rejects.toThrow();
  });
});

// `fetch` follows 307 and 308 by re-sending the body, so a relay that passed the /version
// probe could still bounce these two routes to another origin and be handed the password.
// Vetting where /version landed says nothing about where /auth/login lands.
describe("credentials never chase a redirect", () => {
  function capturingFetch(): { fetch: typeof fetch; inits: RequestInit[] } {
    const inits: RequestInit[] = [];
    const impl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      inits.push(init ?? {});
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: "t", refreshToken: "r", userId: "u", displayName: "D", emailVerificationRequired: false }),
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { fetch: impl, inits };
  }

  it("refuses a redirect on login", async () => {
    const { fetch, inits } = capturingFetch();
    await login(RELAY, "a@example.com", "pw", fetch);
    expect(inits[0].redirect).toBe("error");
  });

  it("refuses a redirect on register", async () => {
    const { fetch, inits } = capturingFetch();
    await register(RELAY, { email: "a@example.com", password: "pw12345678", displayName: "A" }, fetch);
    expect(inits[0].redirect).toBe("error");
  });
});
