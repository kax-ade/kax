import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, navigate } from "../App.js";
import Legal from "./Legal.js";
import { LegalLinks } from "./LegalLinks.js";
import privacyNotice from "../../../../docs/legal/privacy-notice.md?raw";
import betaTerms from "../../../../docs/legal/beta-terms.md?raw";

/**
 * The privacy notice and the beta terms, and the links that reach them (#753).
 *
 * The two documents are imported here the same way the page imports them, so the assertions on
 * their text hold whichever file is edited: this file cannot pass against a document that stopped
 * saying what the alpha promises.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("the documents render", () => {
  it("renders the privacy notice at /privacy, with both alpha markers", async () => {
    window.history.replaceState(null, "", "/privacy");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: /privacy notice/i })).toBeDefined();
    expect(screen.getByText(/not reviewed by a lawyer/i)).toBeDefined();
    expect(screen.getByRole("heading", { name: "What we cannot read" })).toBeDefined();
  });

  it("renders the beta terms at /terms", async () => {
    window.history.replaceState(null, "", "/terms");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: /beta terms/i })).toBeDefined();
    expect(screen.getByText(/not reviewed by a lawyer/i)).toBeDefined();
    expect(screen.getByRole("heading", { name: /This is an alpha/ })).toBeDefined();
  });

  it("links the two documents to each other in-app, not to the .md files", async () => {
    const navigate = vi.fn();
    render(<Legal doc="terms" navigate={navigate} />);
    // The beta terms point at `./privacy-notice.md`, which exists on GitHub and is not a route here.
    const link = screen.getByRole("link", { name: /privacy notice/i });
    expect(link.getAttribute("href")).toBe("/privacy");
    await userEvent.setup().click(link);
    expect(navigate).toHaveBeenCalledWith("/privacy");
    // A link to GitHub keeps its own href and is not routed.
    expect(screen.getByRole("link", { name: /MIT licence/i }).getAttribute("href")).toContain("github.com");
  });

  it("renders the alpha's known issues at /known-issues (#756)", async () => {
    window.history.replaceState(null, "", "/known-issues");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: /known issues in the alpha/i })).toBeDefined();
    expect(screen.getByRole("heading", { name: "By design for the alpha" })).toBeDefined();
    expect(document.title).toBe("Known issues - CADRE");
  });

  it("sends the known issues' links to other repository files to GitHub, not to this site's start page", () => {
    render(<Legal doc="knownIssues" navigate={vi.fn()} />);
    // `./README.md` from `docs/alpha/`: as a bare relative href it would resolve to `/README.md` here.
    const programme = screen.getByRole("link", { name: /alpha tester programme/i });
    expect(programme.getAttribute("href")).toBe("https://github.com/DASHUIBOJI/gear-cadre/blob/main/docs/alpha/README.md");
    expect(programme.getAttribute("target")).toBe("_blank");
    /*
      `../known-limitations.md#…` climbs out of `docs/alpha/` and keeps its anchor.

      **Chosen by anchor, not by the one link this test was written against.** The document now links
      `known-limitations.md` from more than one row — the plugin row (`#plugins`, added with
      third-party plugin install) and the approvals row named below — so a lookup by the visible text
      alone throws "found multiple elements" and takes the whole suite red. Both links are asserted
      to resolve to the repository file rather than to this site's own root, which is the property
      the test is actually about; the approvals one is additionally pinned to its anchor, since
      keeping the fragment is the half that a naive rewrite would drop.
    */
    /*
      **Presence, not a count.** Two rows may legitimately point at one section later on, and a
      duplicated destination is not a defect this case should have an opinion about; a *dropped*
      anchor is the regression worth catching, and that is what a zero here means.
    */
    const limitations = (anchor: string) => screen.getAllByRole("link", { name: "known limitations" })
      .filter((link) => link.getAttribute("href")?.endsWith(`#${anchor}`));
    expect(limitations("approvals-depend-on-the-agent-asking").length).toBeGreaterThan(0);
    expect(limitations("plugins").length).toBeGreaterThan(0);
    // Every one of them points at the repository file, and none at this site's own root.
    for (const link of screen.getAllByRole("link", { name: "known limitations" })) {
      expect(link.getAttribute("href")).toMatch(
        /^https:\/\/github\.com\/DASHUIBOJI\/gear-cadre\/blob\/main\/docs\/known-limitations\.md#.+/,
      );
    }
  });
});

/**
 * What the privacy notice must say. Each assertion is a topic the alpha depends on: the items the
 * relay stores that an earlier summary omitted (#756), the deletion routes that now exist, the
 * sub-processors, and the no-crash-reporter stance (#750). They are keyword checks on the
 * *document*: a topic dropped in a later edit fails here, but whether the words are still *true*
 * of the schema is a review question, not something these can answer.
 */
describe("the privacy notice covers what the alpha promised", () => {
  it("names every stored item the relay's own schema holds", () => {
    for (const item of [
      "display name",
      "avatar",
      "local folder path",
      "workspace and project names",
      "who is online",
      "IP address",
      "TURN credentials",
      "recovery shares",
    ]) {
      expect(privacyNotice.toLowerCase()).toContain(item.toLowerCase());
    }
  });

  it("says what it cannot read, and no telemetry", () => {
    expect(privacyNotice).toMatch(/end-to-end encrypted/i);
    expect(privacyNotice).toMatch(/send us \*\*no usage data and no crash reports\*\*/);
    expect(privacyNotice).toMatch(/There is no Sentry or other remote crash reporter/);
    expect(privacyNotice).toMatch(/off by default and require your explicit opt-in/);
  });

  it("names the sub-processors and the deletion routes", () => {
    for (const item of ["Clerk", "TURN server", "Tencent EdgeOne", "GitHub"]) {
      expect(privacyNotice).toContain(item);
    }
    expect(privacyNotice).toContain("Delete your account");
    expect(privacyNotice).toMatch(/Settings › Account/);
    expect(privacyNotice).toMatch(/backed up nightly/i);
    expect(privacyNotice).toMatch(/survive in\s+backups\s+for about a month/);
    // Deleting an account removes the relay's copies of the archive keys, not every copy: the
    // notice must not promise that the retained ciphertext is unreadable to everybody.
    expect(privacyNotice).not.toMatch(/nobody can read them/i);
    expect(privacyNotice).toMatch(/on your own devices,\s+and in backups until they rotate out/);
  });

  it("carries the aggregate-counts paragraph that docs/alpha/metrics.md proposes", () => {
    // `metrics.md` says a change to either text is a change to both; this is the half a test can see.
    expect(privacyNotice).toMatch(/aggregate counts/i);
    expect(privacyNotice).toMatch(/never published or shared at a level that identifies an individual/i);
    expect(privacyNotice).toMatch(/more than one person present/);
  });
});

describe("the beta terms cover what the alpha promised", () => {
  it("covers warranty, wipes, acceptable use, vendor accounts and suspension", () => {
    expect(betaTerms).toMatch(/No warranty/i);
    expect(betaTerms).toMatch(/wiped/i);
    expect(betaTerms).toMatch(/Acceptable use/i);
    expect(betaTerms).toMatch(/own accounts, credentials and API keys/i);
    expect(betaTerms).toMatch(/Suspension/i);
  });

  it("carries the non-affiliation disclaimer", () => {
    expect(betaTerms).toMatch(/trademarks of Anthropic, PBC/);
    expect(betaTerms).toMatch(/not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI/);
  });
});

describe("the links to the documents", () => {
  it("appear under the register form, as consent", async () => {
    render(<LegalLinks navigate={vi.fn()} variant="consent" />);
    const consent = screen.getByTestId("legal-consent");
    expect(consent.textContent).toMatch(/By creating an account you agree to the/);
    expect(screen.getByRole("link", { name: "beta terms" }).getAttribute("href")).toBe("/terms");
    expect(screen.getByRole("link", { name: "privacy notice" }).getAttribute("href")).toBe("/privacy");
  });

  it("open in a new tab from the register form, so what was typed there survives reading them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({emailVerificationRequired:false}))));
    window.history.replaceState(null, "", "/register");
    render(<App />);
    const email = await screen.findByLabelText(/email/i) as HTMLInputElement;
    await userEvent.type(email, "reader@example.com");
    expect(screen.getByTestId("legal-consent").textContent).toMatch(/open in a new tab/);
    for (const name of ["beta terms", "privacy notice"]) {
      const link = screen.getByRole("link", { name });
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      await userEvent.click(link);
      expect(window.location.pathname).toBe("/register");
      expect((screen.getByLabelText(/email/i) as HTMLInputElement).value).toBe("reader@example.com");
    }
  });

  it("mark the documents as English, which they are in every UI language", async () => {
    window.history.replaceState(null, "", "/terms");
    render(<App />);
    const heading = await screen.findByRole("heading", { level: 1 });
    const english = heading.closest('[lang="en"]');
    expect(english).not.toBeNull();
    expect(english).not.toBe(document.documentElement);
    // The translated button is not part of the English document.
    expect(english?.contains(screen.getByRole("button"))).toBe(false);
  });

  it("are absent on somebody else's gateway, which serves this same bundle", () => {
    const { container } = render(<LegalLinks navigate={vi.fn()} variant="consent" hosted={false} />);
    expect(container.innerHTML).toBe("");
  });

  it("are on the register page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({emailVerificationRequired:false}))));
    window.history.replaceState(null, "", "/register");
    render(<App />);
    expect(await screen.findByTestId("legal-consent")).toBeDefined();
  });

  it("are on the welcome page", () => {
    window.history.replaceState(null, "", "/");
    render(<App />);
    expect(screen.getByRole("link", { name: "Beta terms" }).getAttribute("href")).toBe("/terms");
    expect(screen.getByRole("link", { name: "Privacy notice" }).getAttribute("href")).toBe("/privacy");
  });
});

describe("navigating there", () => {
  it("follows a click on the welcome page's terms link without a reload", async () => {
    // The register form's links open a new tab instead (see "the links to the documents").
    window.history.replaceState(null, "", "/");
    render(<App />);
    await userEvent.setup().click(screen.getByRole("link", { name: "Beta terms" }));
    expect(window.location.pathname).toBe("/terms");
    expect(await screen.findByRole("heading", { level: 1, name: /beta terms/i })).toBeDefined();
  });

  it("keeps the app's own `navigate` export working for these paths", async () => {
    render(<App />);
    act(() => navigate("/privacy"));
    expect(await screen.findByRole("heading", { level: 1, name: /privacy notice/i })).toBeDefined();
  });
});
