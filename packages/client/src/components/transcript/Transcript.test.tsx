import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import {
  EMPTY_TAIL,
  ReadOnlyTranscript,
  TranscriptComposer,
  TranscriptRuntimeProvider,
  TranscriptThread,
  nextAnnouncement,
  windowStart,
} from "./Transcript.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

function mount(
  events: SessionEventMsg[],
  props: {
    onSend?: (text: string) => void;
    disabled?: boolean;
    viewerUserId?: string;
    ownsUnattributed?: boolean;
  } = {},
) {
  return render(
    <TranscriptRuntimeProvider events={events} sessionId="s-1" {...props}>
      <TranscriptThread />
      <TranscriptComposer />
    </TranscriptRuntimeProvider>,
  );
}

/**
 * The bubble a turn is drawn in: the box with the fill and the border, not the alignment wrapper
 * outside it and not the block element inside it.
 *
 * The climb is what markdown rendering costs this helper. A turn's text now lives in a `<p>` (or a
 * `<li>`, or a `<pre>`) inside the bubble rather than directly in it, so `getByText` lands one or
 * two levels deep. `rounded-lg` is `BUBBLE`'s own; the markdown blocks use `rounded-md`/`rounded`.
 */
function bubbleFor(text: string): HTMLElement {
  const node = screen.getByText(text) as HTMLElement;
  return node.closest<HTMLElement>("[class*='rounded-lg']") ?? node;
}

/** The `MessagePrimitive.Root` a part belongs to - the element that decides the side. */
function turnFor(text: string): HTMLElement {
  const root = bubbleFor(text).closest<HTMLElement>("[class*='items-']");
  if (!root) throw new Error(`no aligned turn wrapper around ${text}`);
  return root;
}

/** Every turn's speaker, in document order, whether or not it is drawn on screen. */
function allSpeakers(): string[] {
  return [...document.querySelectorAll("[data-turn-speaker]")].map((el) => el.textContent ?? "");
}

/** Only the speakers a sighted reader sees: `SpeakerName` hides the rest with `sr-only`. */
function visibleSpeakers(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-turn-speaker]")]
    .filter((el) => !el.className.includes("sr-only"))
    .map((el) => el.textContent ?? "");
}

describe("transcript rendering", () => {
  it("renders assistant text and tool calls", () => {
    mount([evt(0, "assistant_text", { text: "hello world" }), evt(1, "tool_call", { name: "Bash" })]);
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByText(/\[tool\] Bash/)).toBeDefined();
  });

  /**
   * The mirror normalizers put a model's thinking, a compaction summary and a local command's
   * stdout in `status.detail`. Rendering only `phase` dropped every one of them - present on the
   * wire, invisible on screen - which reads as the transcript having lost the reasoning.
   */
  it("renders a status detail rather than dropping it", () => {
    mount([evt(0, "status", { phase: "thinking", detail: "weighing two designs" })]);
    expect(screen.getByText(/weighing two designs/)).toBeDefined();
  });

  it("folds a long status detail into a disclosure instead of flooding the log", () => {
    const long = "x".repeat(400);
    const { container } = mount([evt(0, "status", { phase: "thinking", detail: long })]);
    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getByText(/\[status\] thinking/)).toBeDefined();
  });

  it("still renders a status with no detail", () => {
    mount([evt(0, "status", { phase: "session started" })]);
    expect(screen.getByText("[status] session started")).toBeDefined();
  });

  /**
   * Defect #93: a chat view that will never receive anything explains itself here, where the
   * conversation would have been. The daemon has always said why (`structured: false` plus a
   * reason); until now nothing rendered it, so the user got `[status] running` and an empty pane
   * beside a perfectly healthy terminal.
   */
  it("says why a session's chat has nothing in it, instead of printing the phase", () => {
    mount([evt(0, "status", { phase: "running", structured: false, reason: "no transcript path; terminal bytes only" })]);
    expect(screen.getByText(/no transcript to show/)).toBeDefined();
    expect(screen.getByText(/terminal bytes only/)).toBeDefined();
    // ...and points at the view that does work.
    expect(screen.getByText(/terminal view still shows/i)).toBeDefined();
  });

  it("says when the transcript starts arriving after all, so the warning is not the last word", () => {
    mount([
      evt(0, "status", { phase: "running", structured: false, reason: "nothing written 10s after a message" }),
      evt(1, "status", { phase: "running", structured: true, reason: "transcript is being read after all" }),
    ]);
    expect(screen.getByText(/receiving this session's transcript again/)).toBeDefined();
  });

  it("renders the raw line for transcript_line fallback events", () => {
    mount([evt(0, "transcript_line", { raw: "some raw line" })]);
    expect(screen.getByText("some raw line")).toBeDefined();
  });

  /**
   * Every `data-*` part needs a renderer or it renders as literally nothing, so this asserts one
   * per converter part type rather than trusting the map.
   */
  it("renders a component for every data part the converter emits", () => {
    mount([
      evt(0, "status", { phase: "session started" }),
      evt(1, "transcript_line", { text: "raw tail line" }),
      evt(2, "error", { message: "boom" }),
      evt(3, "permission_request", { requestId: "r-1", tool: "Bash" }),
      evt(4, "approval_resolved", { requestId: "r-1", userId: "u-1", name: "Ada", decision: "allow" }),
    ]);
    expect(screen.getByText("[status] session started")).toBeDefined();
    expect(screen.getByText("raw tail line")).toBeDefined();
    expect(screen.getByText("[error] boom")).toBeDefined();
    expect(screen.getByText("[permission] Bash")).toBeDefined();
    expect(screen.getByText("Ada approved: r-1")).toBeDefined();
  });

  /**
   * Multi-human sessions are the case a chat layout is most likely to get wrong: the reader's own
   * turns go right and filled, everybody else's go left, named, and in a different bubble. The
   * author itself still comes from `metadata.custom`, which nothing but this renderer reads.
   */
  it("puts the reader's own turn on the right with no name label", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], { viewerUserId: "u-2" });
    expect(screen.getByText("ship it")).toBeDefined();
    expect(turnFor("ship it").className).toContain("items-end");
    expect(bubbleFor("ship it").className).toContain("bg-primary");
    expect(screen.queryByText("Grace")).toBeNull();
  });

  it("puts another human's turn on the left, named, in a bubble that is not the agent's", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "assistant_text", { text: "shipping" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(turnFor("ship it").className).toContain("items-start");
    expect(screen.getByText("Grace")).toBeDefined();
    // Distinct from the agent's, or "left" would be the only thing saying they are different.
    expect(bubbleFor("ship it").className).not.toBe(bubbleFor("shipping").className);
  });

  /**
   * An unknown reader must not have someone else's words attributed to them; the fallback is
   * "somebody else", which keeps the name visible rather than silently claiming the turn.
   */
  it("treats a turn as another human's when the reader is unknown", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })]);
    expect(turnFor("ship it").className).toContain("items-start");
    expect(screen.getByText("Grace")).toBeDefined();
  });

  it("names a run of turns by one person once", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "user_message", { userId: "u-2", name: "Grace", text: "please" }),
      ],
      { viewerUserId: "u-9" },
    );
    // Both turns really are on screen; one *visible* label between them, and the continuation sits
    // tight against the turn it continues rather than opening a new block.
    expect(screen.getByText("ship it")).toBeDefined();
    expect(screen.getByText("please")).toBeDefined();
    expect(visibleSpeakers()).toEqual(["Grace"]);
    // Read linearly there is no "between", so every turn still names its speaker for a screen
    // reader - which is the half the visual grouping cannot carry.
    expect(allSpeakers()).toEqual(["Grace", "Grace"]);
    expect(turnFor("ship it").className).toContain("mt-4");
    expect(turnFor("please").className).toContain("mt-1");
  });

  /**
   * `convert.ts` coerces a missing `userId`/`name` to `""`, so an id-only comparison would fold
   * two anonymous-but-differently-named people into one block and hide the second name.
   */
  it("does not group two different people who both arrive without an id", () => {
    mount(
      [
        evt(0, "user_message", { name: "Grace", text: "ship it" }),
        evt(1, "user_message", { name: "Alan", text: "not yet" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.getByText("Alan")).toBeDefined();
    expect(turnFor("not yet").className).toContain("mt-4");
  });

  /**
   * A turn carries what the person typed and, when they differ, what the model was actually sent -
   * an expanded slash command, a prepended AGENTS.md. The bubble is the human's words; the payload
   * sits behind a disclosure so an agent stays debuggable without putting words in someone's mouth.
   */
  it("shows the typed text in the bubble and the sent payload behind a disclosure", () => {
    const full = `<agents-instructions>${"x".repeat(500)}</agents-instructions>\nship it`;
    const { container } = mount(
      [evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it", fullText: full, injected: [{ kind: "agents_instructions", chars: 521 }] })],
      { viewerUserId: "u-2" },
    );
    expect(screen.getByText("ship it")).toBeDefined();
    // The payload is present but collapsed, and the summary says how much was added.
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(screen.getByText(/full input sent to the model/)).toBeDefined();
    expect(screen.getByText(/521/)).toBeDefined();
  });

  it("offers no disclosure when the payload is exactly what was typed", () => {
    const { container } = mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], {
      viewerUserId: "u-2",
    });
    expect(container.querySelector("details")).toBeNull();
  });

  /**
   * A long typed prompt is a preview until the reader asks for the rest.
   *
   * Measured from a real transcript: the largest human turns run 290-499 characters with nothing
   * injected, so they carry no payload disclosure and simply bury the reply underneath them.
   */
  it("clamps a long human turn to a preview and expands it on demand", () => {
    const long = `${"word ".repeat(120)}end`;
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: long })], { viewerUserId: "u-2" });

    const toggle = screen.getByRole("button", { name: /show the whole prompt/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(long)).toBeNull();
    // The preview really is a prefix of the prompt, not a re-wording of it.
    const preview = screen.getByText(/^word word/);
    expect(preview.textContent!.length).toBeLessThan(long.length);
    expect(long.startsWith(preview.textContent!.replace(/…$/, ""))).toBe(true);

    fireEvent.click(toggle);
    expect(screen.getByText(long)).toBeDefined();
    expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
  });

  /**
   * A preview must never show a character the person did not type. `slice` counts UTF-16 code
   * units, so a cut landing inside a surrogate pair leaves a lone half that renders as `�`;
   * the reported length counts code points for the same reason - an emoji is one character to
   * whoever typed it.
   */
  it("does not cut an astral character in half, and counts characters not code units", () => {
    // 239 spaceless characters, then an emoji straddling the 240th code unit.
    const long = `${"a".repeat(239)}\u{1F600}${"b".repeat(80)}`;
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: long })], { viewerUserId: "u-2" });

    const preview = screen.getByText(/^a{50}/);
    expect(preview.textContent).not.toContain("�");
    expect([...preview.textContent!].every((ch) => ch === "a" || ch === "…")).toBe(true);
    expect(screen.getByRole("button", { name: /show the whole prompt/i }).textContent).toContain(
      [...long].length.toLocaleString(),
    );
  });

  it("leaves a short human turn and every agent turn unclamped", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "assistant_text", { text: `${"word ".repeat(120)}end` }),
      ],
      { viewerUserId: "u-2" },
    );
    expect(screen.queryByRole("button", { name: /show the whole prompt/i })).toBeNull();
    expect(screen.getByText(`${"word ".repeat(120)}end`)).toBeDefined();
  });

  /**
   * "What I typed" and "what the model received" are different questions, so a long turn that also
   * carries a differing payload keeps both controls rather than merging them into one.
   */
  it("keeps the prompt toggle and the payload disclosure apart", () => {
    const long = `${"word ".repeat(120)}end`;
    const { container } = mount(
      [evt(0, "user_message", { userId: "u-2", name: "Grace", text: long, fullText: `<agents-instructions/>\n${long}`, injected: [{ kind: "agents_instructions", chars: 22 }] })],
      { viewerUserId: "u-2" },
    );
    expect(screen.getByRole("button", { name: /show the whole prompt/i })).toBeDefined();
    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getByText(/full input sent to the model/)).toBeDefined();
  });

  /** A rewritten slash command strips nothing, so the toggle must not be gated on `injected`. */
  it("still offers the payload when nothing was stripped", () => {
    const { container } = mount(
      [evt(0, "user_message", { userId: "u-2", name: "Grace", text: "/model fable", fullText: "<command-name>model</command-name>", injected: [] })],
      { viewerUserId: "u-2" },
    );
    expect(container.querySelector("details")).not.toBeNull();
  });

  /** No attribution at all means there is nothing to label - and no invented name to label with. */
  it("labels an unattributed turn with nothing rather than a placeholder", () => {
    mount([evt(0, "user_message", { text: "ship it" })], { viewerUserId: "u-9" });
    expect(screen.getByText("ship it")).toBeDefined();
    expect(screen.queryByText(/unknown/i)).toBeNull();
  });

  /**
   * A mirrored session on this machine: the transcript file records no identity for whoever typed,
   * but "human-started, here" says it was the reader. Their own words must not come back drawn as
   * a stranger's, which is what the fabricated `human` author used to cause.
   */
  it("claims an unattributed turn when the session was typed on this machine", () => {
    mount([evt(0, "user_message", { text: "ship it" })], { viewerUserId: "u-9", ownsUnattributed: true });
    expect(turnFor("ship it").className).toContain("items-end");
    expect(bubbleFor("ship it").className).toContain("bg-primary");
  });

  it("leaves an unattributed turn on the left when the session is mirrored from elsewhere", () => {
    mount([evt(0, "user_message", { text: "ship it" })], { viewerUserId: "u-9", ownsUnattributed: false });
    expect(turnFor("ship it").className).toContain("items-start");
  });

  /**
   * The session-level rule answers only for turns with *no* author. A turn naming somebody else
   * still belongs to them, whatever kind of session it arrived in - otherwise a shared mirror
   * would hand the reader every participant's words.
   */
  it("never lets the session rule override an explicit author", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], {
      viewerUserId: "u-9",
      ownsUnattributed: true,
    });
    expect(turnFor("ship it").className).toContain("items-start");
    expect(screen.getByText("Grace")).toBeDefined();
  });

  /** A user turn after an agent turn is a new block, whoever spoke last. */
  it("does not group a turn that follows the agent", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "assistant_text", { text: "shipping" }),
        evt(2, "user_message", { userId: "u-2", name: "Grace", text: "please" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getAllByText("Grace")).toHaveLength(2);
    expect(turnFor("please").className).toContain("mt-4");
  });

  it("names both people when two humans alternate", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "user_message", { userId: "u-3", name: "Alan", text: "not yet" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.getByText("Alan")).toBeDefined();
  });

  it("folds a tool result onto its call and expands the payload", () => {
    mount([
      evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "src/App.tsx" } }),
      evt(1, "tool_result", { toolCallId: "t-1", output: { ok: true } }),
    ]);

    const summary = screen.getByText((content, element) => element?.tagName.toLowerCase() === "summary" && content.includes("Read"));
    fireEvent.click(summary);
    expect(screen.getByText(/file_path/)).toBeDefined();
    expect(screen.getByText(/"ok": true/)).toBeDefined();
  });

  it("renders an orphaned tool result without inventing a call line", () => {
    mount([evt(0, "tool_result", { toolCallId: "t-missing", output: "stranded output" })]);
    expect(screen.getByText("[ok] stranded output")).toBeDefined();
    expect(screen.queryByText(/\[tool\]/)).toBeNull();
  });

  it("labels a failed tool result as an error rather than as ok", () => {
    mount([
      evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }),
      evt(1, "tool_result", { toolCallId: "t-1", output: "CADRE refused the call", isError: true }),
    ]);
    // The tag used to be `[ok]` unconditionally, so a failure read `[ok] CADRE refused the call`
    // in red - the word contradicting the colour it was painted in. That also left the colour as
    // the only truthful signal, which is the one a reader who cannot see it does not get.
    expect(screen.getByText("[error] CADRE refused the call")).toBeDefined();
    expect(screen.queryByText(/\[ok\]/)).toBeNull();
  });
});

describe("transcript composer", () => {
  // `ComposerRuntimeCore.send` awaits its (empty) attachment tasks before calling `onNew`, so the
  // send lands a microtask later even with no attachments configured.
  it("submits trimmed text on Enter and clears the input", async () => {
    const onSend = vi.fn();
    mount([], { onSend });
    const box = screen.getByPlaceholderText<HTMLTextAreaElement>("Type a message...");
    fireEvent.change(box, { target: { value: "  hi  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("hi"));
    expect(box.value).toBe("");
  });

  it("disables the input when the session cannot take input", () => {
    mount([], { onSend: vi.fn(), disabled: true });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  });

  it("leaves the input enabled for a session that can take input", () => {
    mount([], { onSend: vi.fn() });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(false);
  });

  /**
   * Submission was Enter-only, which is not reachable for switch access or some dictation setups,
   * and is not discoverable at all. The button follows the same send rule Enter does.
   */
  it("offers a Send control that follows the same rule as Enter", async () => {
    const onSend = vi.fn();
    mount([], { onSend });
    const send = screen.getByRole("button", { name: "Send message" });
    // Nothing typed: the same state in which Enter does nothing.
    expect((send as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  ship it  " } });
    expect((send as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("ship it"));
  });

  /** The placeholder was the accessible name, and a placeholder is gone as soon as there is text. */
  it("keeps an accessible name after the first keystroke", () => {
    mount([], { onSend: vi.fn() });
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.getAttribute("aria-label")).toBe("Message");
    fireEvent.change(box, { target: { value: "half a thought" } });
    // The placeholder is still the e2e selector, and no longer the only name.
    expect(box.getAttribute("placeholder")).toBe("Type a message...");
    expect(screen.getByLabelText("Message")).toBe(box);
  });

  /** A disabled composer used to explain itself with `opacity-50` and nothing else. */
  it("says why it cannot be typed in, and points the description at the field", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" disabled>
        <TranscriptComposer reason="You are an observer in this session." />
      </TranscriptRuntimeProvider>,
    );
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/observer/i);
  });

  /**
   * The note must be *reachable*, not merely present: it is the answer to "why can I not type", and
   * a paragraph a screen reader never reaches does not answer it. So this asserts the wiring through
   * `aria-describedby`, the way the observer case above does, rather than that the words exist
   * somewhere in the document.
   *
   * It deliberately does not pin the exact phrasing. The previous assertion matched `/read-only/i`
   * against copy that read "Read-only mirror - this session was started outside CADRE", and so was
   * holding in place both the deleted `mirror` concept and the origin-based justification that
   * `SessionState` replaced.
   */
  it("describes a read-only composer with a reachable note, and disables it", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" disabled>
        <TranscriptComposer readOnly />
      </TranscriptRuntimeProvider>,
    );
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/cannot be written/i);
  });
});

describe("read-only transcript", () => {
  it("renders events with no composer at all", () => {
    render(<ReadOnlyTranscript events={[evt(0, "assistant_text", { text: "archived hello" })]} sessionId="s-1" />);
    expect(screen.getByText("archived hello")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  /**
   * The archive reader mounts this with **no `AppProvider` above it**, so anything the renderer
   * reaches for through context has to have a working default. `usePlatform` does (the module
   * platform), which is what lets a markdown link still know where to open; a hook that threw
   * here would take the whole archive view down and only in the archive view.
   */
  it("renders markdown without an AppProvider above it", () => {
    const { container } = render(
      <ReadOnlyTranscript
        events={[evt(0, "assistant_text", { text: "# Archived\n\nwith `code` and [a link](https://x.test/)" })]}
        sessionId="s-1"
      />,
    );
    // `h3`: a chat heading is demoted two levels so a turn cannot claim to be the page title.
    expect(container.querySelector("h3")?.textContent).toBe("Archived");
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(container.querySelector("a[data-markdown-link=external]")).not.toBeNull();
  });
});

/**
 * Markdown on the chat surface.
 *
 * The renderer itself is covered in `markdown/Markdown.test.tsx`; what is asserted here is the
 * *wiring* - which turns get it, and what the clamped preview does about it.
 */
describe("transcript markdown", () => {
  it("renders an agent turn as markdown", () => {
    const { container } = mount([
      evt(0, "assistant_text", { text: "## Done\n\nEdited `forward.ts`:\n\n```ts\nconst a = 1;\n```" }),
    ]);
    // `## Done` renders as `h4` - see `Markdown.tsx`'s heading ladder for why a chat demotes.
    expect(container.querySelector("h4")?.textContent).toBe("Done");
    expect(container.querySelector("pre code")?.textContent).toContain("const a = 1;");
    // The screenshot that started this: literal backticks in an agent bubble.
    expect(container.textContent).not.toContain("`forward.ts`");
  });

  it("renders a short human turn as markdown too", () => {
    const { container } = mount([evt(0, "user_message", { text: "please fix `forward.ts`" })]);
    expect(container.querySelector("code")?.textContent).toBe("forward.ts");
  });

  /**
   * A preview is a cut at a character count, and markdown is not character-local: cutting inside a
   * fence would leave it open, and an open fence swallows the rest of the message into a code
   * block. So the clamped form stays plain text and only the expanded one is parsed.
   */
  it("leaves a clamped prompt preview as plain text and renders markdown once expanded", () => {
    const text = `\`\`\`sql\nSELECT ${"col, ".repeat(60)}\nFROM t;\n\`\`\``;
    expect(text.length).toBeGreaterThan(240);
    const { container } = mount([evt(0, "user_message", { text })]);
    // Nothing was parsed: the fence marker is still on screen and there is no code block.
    expect(container.querySelector("pre")).toBeNull();
    expect(container.textContent).toContain("```sql");

    fireEvent.click(screen.getByRole("button", { name: /show the whole prompt/i }));
    expect(container.querySelector("pre")).not.toBeNull();
  });
});

/**
 * The mounted window.
 *
 * `ThreadPrimitive.Messages` mounts every message unconditionally, and the cost of that is the
 * library's per-message resource graph rather than the DOM, so it is a linear term paid on every
 * streamed token. `WindowedMessages` keeps the newest slice mounted and grows it upwards as the
 * reader scrolls; these pin both halves of that, including the case where nothing is held back.
 */
describe("transcript windowing", () => {
  const turns = (count: number): SessionEventMsg[] =>
    Array.from({ length: count }, (_, i) =>
      evt(i, "user_message", { userId: "u-1", name: "Ada", text: `turn ${i}` }));

  it("mounts only the newest window of a long transcript", () => {
    const { container } = mount(turns(400));

    // 400 user turns are 400 messages: a user role flushes the assistant run, so none are joined.
    expect(container.querySelectorAll("[data-turn=user]")).toHaveLength(120);
    expect(screen.queryByText("turn 0")).toBeNull();
    expect(screen.queryByText("turn 279")).toBeNull();
    expect(screen.getByText("turn 280")).toBeDefined();
    expect(screen.getByText("turn 399")).toBeDefined();
    expect(container.querySelector("[data-holding-back]")?.getAttribute("data-holding-back")).toBe("280");
  });

  /** A transcript that fits must render exactly what it rendered before the window existed. */
  it("holds nothing back from a transcript that fits, and marks no sentinel", () => {
    const { container } = mount(turns(20));
    expect(container.querySelectorAll("[data-turn=user]")).toHaveLength(20);
    expect(screen.getByText("turn 0")).toBeDefined();
    expect(container.querySelector("[data-holding-back]")).toBeNull();
  });

  /**
   * The window's arithmetic, which the DOM cannot show: assistant-ui's external store does not
   * pick up a re-rendered `events` prop under Testing Library (it does not today either, with or
   * without the window), so the two properties that decide whether a reader keeps their place are
   * asserted on the function that decides them.
   */
  it("extends downwards as output arrives, and never slices past a shorter transcript", () => {
    // 200 messages, window of 120: the reader is looking at 80..199.
    expect(windowStart(80, 200)).toBe(80);
    // One more arrives. The start does not move, so nothing on screen moves either.
    expect(windowStart(80, 201)).toBe(80);
    expect(windowStart(80, 400)).toBe(80);
    // The same pane, retargeted at a transcript shorter than the request it accumulated.
    expect(windowStart(80, 100)).toBe(0);
    expect(windowStart(80, 0)).toBe(0);
    // A fresh window on a long transcript holds back everything but the newest step.
    expect(windowStart(880, 1000)).toBe(880);
  });
});

/**
 * What the transcript is, and when it speaks.
 *
 * A screen reader gets the transcript as one linear stream, so two things have to be true that the
 * visual design does not need: the region has to identify itself as a log, and each turn has to name
 * its speaker. And the announcements have to be keyed to *completed* output - a live region over
 * streaming tokens reads the reader a partial sentence per token and never lets them finish one.
 */
describe("transcript accessibility", () => {
  it("is a log, and does not announce its own content", () => {
    mount([evt(0, "assistant_text", { text: "hello" })]);
    const log = screen.getByRole("log");
    expect(log.getAttribute("aria-label")).toBe("transcript");
    // The liveness is deliberately off here: the announcer below owns announcements, and `log`
    // implies `polite`, so leaving it implicit is a per-token flood.
    expect(log.getAttribute("aria-live")).toBe("off");
  });

  it("names the speaker of every turn, including the reader's own", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-1", name: "Ada", text: "ship it" }),
        evt(1, "assistant_text", { text: "shipping" }),
      ],
      { viewerUserId: "u-1" },
    );
    // "You" rather than "Ada": the reader's own turns carry no visible label, so the accessible one
    // has to say whose they are.
    expect(allSpeakers()).toEqual(["You", "Agent"]);
    expect(visibleSpeakers()).toEqual([]);
  });

  it("calls an unattributed human turn what it is instead of inventing a participant", () => {
    mount([evt(0, "user_message", { text: "mirrored, nobody recorded who typed" })]);
    expect(allSpeakers()).toEqual(["Another person"]);
    expect(visibleSpeakers()).toEqual([]); // no invented heading on screen
  });

  it("announces a turn once it stops arriving, and never mid-token", () => {
    vi.useFakeTimers();
    // Fake timers also drive `requestAnimationFrame`, which is where assistant-ui's viewport calls
    // `scrollTo` - absent in jsdom, and nothing this test is about.
    const scrollTo = Element.prototype.scrollTo;
    Element.prototype.scrollTo = () => {};
    try {
      const view = render(
        <TranscriptRuntimeProvider events={[evt(0, "assistant_text", { text: "the answer is " })]} sessionId="s-1">
          <TranscriptThread />
        </TranscriptRuntimeProvider>,
      );
      const region = view.container.querySelector("[data-transcript-announcer]")!;
      expect(region.getAttribute("aria-live")).toBe("polite");

      // Mid-stream: nothing has been said yet, so there is nothing to announce.
      act(() => { vi.advanceTimersByTime(500); });
      expect(region.textContent).toBe("");

      // The stream goes quiet. Now it is an utterance.
      act(() => { vi.advanceTimersByTime(600); });
      expect(region.textContent).toBe("Agent: the answer is");
    } finally {
      Element.prototype.scrollTo = scrollTo;
      vi.useRealTimers();
    }
  });
});

/**
 * What the announcer decides, at the seam where it can be driven.
 *
 * Streaming cannot be reproduced through the component: assistant-ui's external store does not pick
 * up a re-rendered `events` prop under Testing Library (the windowing tests document the same
 * limitation), so the debounce is asserted on the component above and the *content* decision here.
 */
describe("transcript announcements", () => {
  const encode = (key: string, speaker: string, text: string) => `${key} ${speaker} ${text}`;

  it("announces a whole new turn", () => {
    const { words, tail } = nextAnnouncement(encode("m-1", "Agent", "the answer is forty two"), EMPTY_TAIL);
    expect(words).toBe("the answer is forty two");
    expect(tail).toEqual({ key: "m-1", speaker: "Agent", text: "the answer is forty two" });
  });

  it("announces only the new words when a turn resumes", () => {
    const first = nextAnnouncement(encode("m-1", "Agent", "the answer is"), EMPTY_TAIL);
    const second = nextAnnouncement(encode("m-1", "Agent", "the answer is forty two"), first.tail);
    // Not the whole reply again: an `aria-atomic` region would read every word a second time.
    expect(second.words).toBe("forty two");
  });

  it("announces a different turn that happens to say the same thing", () => {
    const first = nextAnnouncement(encode("m-1", "Ada", "again"), EMPTY_TAIL);
    const second = nextAnnouncement(encode("m-2", "Ada", "again"), first.tail);
    expect(second.words).toBe("again");
  });

  it("says nothing when a turn has not grown", () => {
    const first = nextAnnouncement(encode("m-1", "Agent", "done"), EMPTY_TAIL);
    expect(nextAnnouncement(encode("m-1", "Agent", "done"), first.tail).words).toBe("");
  });

  it("keeps text that contains the separator it encodes with", () => {
    // Agent output is not sanitized, and `split` would have truncated the announcement at the NUL.
    const { words } = nextAnnouncement(encode("m-1", "Agent", "before after"), EMPTY_TAIL);
    expect(words).toBe("before after");
  });

  it("says nothing at all for an empty tail", () => {
    expect(nextAnnouncement("", EMPTY_TAIL).words).toBe("");
  });
});
