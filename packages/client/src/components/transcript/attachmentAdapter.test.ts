import { describe, expect, it, vi } from "vitest";
import type { CompleteAttachment, PendingAttachment } from "@cadre/assistant-ui-base";
import { createStagingAttachmentAdapter } from "./attachmentAdapter.js";

/**
 * The staging adapter, examined at the two points where it can do real damage: the path it builds
 * and the moment it decides a message may be sent.
 *
 * Everything here is about a file the user did not name. A pasted screenshot arrives called
 * `image.png` every time; a dragged file carries whatever the OS handed the browser, which is not
 * a path anyone typed and is not trusted to be one.
 */

function fake(name: string, type: string, bytes = "hello"): File {
  return new File([bytes], name, { type });
}

function harness(overrides: Record<string, unknown> = {}) {
  const writes: { path: string; bytes: Uint8Array; opts?: { overwrite?: boolean } }[] = [];
  const dirs: string[] = [];
  const problems: (string | undefined)[] = [];
  const created = createStagingAttachmentAdapter({
    machineId: "m1",
    cwd: "/home/ada/project",
    makeDir: vi.fn(async (_machineId: string, path: string) => { dirs.push(path); }),
    writeFile: vi.fn(
      async (
        _machineId: string,
        path: string,
        bytes: Uint8Array,
        opts?: { overwrite?: boolean },
      ) => {
        writes.push({ path, bytes, opts });
      },
    ),
    onProblem: (problem) => { problems.push(problem); },
    now: () => new Date(2026, 7, 19, 14, 5, 6),
    // Pinned for the same reason as the clock. What it stands in for is random, and the case
    // below is the one that holds it to being random.
    token: () => "q7x2m",
    ...overrides,
  });
  /*
   * `add` is declared as "a pending attachment *or* an async generator of them", because the same
   * interface also serves adapters that report upload progress as they go. This one never
   * generates, and every case below reads fields straight off what it returns, so the narrowing is
   * done once here rather than as a cast at each call.
   */
  const adapter = {
    ...created,
    async add(options: { file: File }): Promise<PendingAttachment> {
      const pending = await created.add(options);
      if (Symbol.asyncIterator in pending) throw new Error("the staging adapter does not stream");
      return pending;
    },
  };
  return { adapter, writes, dirs, problems };
}

/** The text part `send` returns, which is the only thing the transcript reads back out. */
function staged(attachment: CompleteAttachment): string {
  const part = attachment.content?.[0];
  if (part?.type !== "text") throw new Error("no text part on the completed attachment");
  return part.text;
}

describe("staging an attachment on the session's machine", () => {
  it("stages video bytes with source provenance and an explicit vendor limitation", async () => {
    const { adapter, writes } = harness();
    const file = fake('game\n"capture".MP4', "", "original video");
    const complete = await adapter.send(await adapter.add({ file }));
    const text = staged(complete);
    expect(new TextDecoder().decode(writes[1]?.bytes)).toBe("original video");
    expect(text.split("\n")).toEqual([
      `Video reference: ${JSON.stringify(file.name)} (14 bytes; source: user-supplied file).`,
      writes[1]?.path,
      "This is a file reference only; no native video input or extracted frames were sent. Video analysis requires tools available to the agent.",
    ]);
  });

  it("refuses a video over the size limit before reading or writing its bytes", async () => {
    const { adapter, writes } = harness({ maxBytes: 8 });
    const file = fake("large.mp4", "video/mp4", "123456789");
    const read = vi.spyOn(file, "arrayBuffer");
    await expect(adapter.add({ file })).rejects.toThrow(/limited/);
    expect(read).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it("calls an image an image and everything else a file", async () => {
    const { adapter } = harness();
    // The distinction is not cosmetic: the composer picks the chip, and the vendor CLI decides
    // whether to look at the file or read it, from the extension the name below preserves.
    expect((await adapter.add({ file: fake("shot.png", "image/png") })).type).toBe("image");
    expect((await adapter.add({ file: fake("run.log", "text/plain") })).type).toBe("file");
  });

  it("survives a file the browser has no type for", async () => {
    const { adapter } = harness();
    const pending = await adapter.add({ file: fake("Makefile", "") });
    expect(pending.type).toBe("file");
    // Not the empty string: `contentType: ""` would claim the browser answered when it did not.
    expect(pending.contentType).toBeUndefined();
  });

  it("refuses an oversized file at pick time, naming the limit", async () => {
    const { adapter, writes } = harness({ maxBytes: 8 });
    await expect(adapter.add({ file: fake("big.bin", "application/octet-stream", "123456789") }))
      .rejects.toThrow(/big\.bin.*limited/s);
    // Refused before a byte moved. The wire ceiling would have refused it too, but only after
    // chunking the whole file across the relay.
    expect(writes).toHaveLength(0);
  });

  it("writes the bytes into the staging directory and hands back the path", async () => {
    const { adapter, writes, dirs } = harness();
    const complete = await adapter.send(await adapter.add({ file: fake("shot.png", "image/png") }));

    expect(dirs).toEqual(["/home/ada/project/.cadre/attachments"]);
    const upload = writes[1];
    expect(upload?.path).toBe("/home/ada/project/.cadre/attachments/20260819-140506-2q7x2m-shot.png");
    expect(new TextDecoder().decode(upload?.bytes)).toBe("hello");
    // The message carries the same path the bytes went to, and nothing else.
    expect(staged(complete)).toBe(upload?.path);
    expect(complete.status).toEqual({ type: "complete" });
  });

  it("hides the staging directory from git, once", async () => {
    const { adapter, writes, dirs } = harness();
    await adapter.send(await adapter.add({ file: fake("a.png", "image/png") }));
    await adapter.send(await adapter.add({ file: fake("b.png", "image/png") }));

    const ignores = writes.filter((w) => w.path.endsWith("/.gitignore"));
    expect(ignores).toHaveLength(1);
    expect(new TextDecoder().decode(ignores[0]?.bytes)).toBe("*\n");
    // Staging inside somebody's checkout is only tolerable because the directory is invisible;
    // preparing it twice would also mean two mkdirs per pane for no reason.
    expect(dirs).toHaveLength(1);
  });
});

describe("the name the file is staged under", () => {
  it("cannot climb out of the staging directory", async () => {
    const { adapter, writes } = harness();
    // A name, not a path: this one is what a hostile or merely careless source hands over, and
    // every separator in it has to stop being one before it reaches `writeFile`.
    await adapter.send(await adapter.add({ file: fake("../../etc/passwd", "text/plain") }));

    const path = writes[1]?.path ?? "";
    expect(path.startsWith("/home/ada/project/.cadre/attachments/")).toBe(true);
    expect(path).not.toContain("..");
    expect(path).not.toContain("/etc/");
  });

  it("keeps two files pasted in the same second apart", async () => {
    const { adapter, writes } = harness();
    await adapter.send(await adapter.add({ file: fake("image.png", "image/png", "one") }));
    await adapter.send(await adapter.add({ file: fake("image.png", "image/png", "two") }));

    // Every paste from a clipboard is called `image.png`. A timestamp alone collides, and the
    // second write would silently replace the first -- with the first message already sent.
    const paths = writes.filter((w) => !w.path.endsWith(".gitignore")).map((w) => w.path);
    expect(new Set(paths).size).toBe(2);
  });

  /**
   * Two composers, not two files - the counter is per-adapter, so it cannot tell them apart.
   *
   * The same session open in two panes (a second window, or a second person) gives two adapters
   * that both start counting at one. Paste the same screenshot into each within a second and the
   * stamp, the counter and the name all agree; without the token the second write would land on
   * the first one's path, and the first message - already sent - would name a file holding
   * somebody else's bytes.
   */
  it("keeps two panes apart when everything else about them agrees", async () => {
    const one = harness({ token: undefined });
    const two = harness({ token: undefined });
    await one.adapter.send(await one.adapter.add({ file: fake("image.png", "image/png") }));
    await two.adapter.send(await two.adapter.add({ file: fake("image.png", "image/png") }));

    expect(one.writes[1]?.path).not.toBe(two.writes[1]?.path);
  });

  it("asks the machine to create the file rather than replace one", async () => {
    const { adapter, writes } = harness();
    await adapter.send(await adapter.add({ file: fake("image.png", "image/png") }));

    // The backstop under the token: whatever the name turns out to be, the daemon is told to
    // refuse an existing one rather than write over it. A collision is then a failed send with a
    // reason on screen, never a silently wrong file behind a path already in the transcript.
    expect(writes[1]?.opts).toEqual({ overwrite: false });
  });

  it("keeps the extension when it truncates a very long name", async () => {
    const { adapter, writes } = harness();
    await adapter.send(await adapter.add({ file: fake(`${"n".repeat(300)}.png`, "image/png") }));

    const path = writes[1]?.path ?? "";
    expect(path.endsWith(".png")).toBe(true);
    // The extension is how the vendor decides it is looking at an image, so the base is what
    // gives way; the whole name has to stay inside what a filesystem will accept.
    expect(path.slice(path.lastIndexOf("/") + 1).length).toBeLessThan(120);
  });
});

describe("the machine's own spelling, and its failures", () => {
  it("shows a Windows path in the message while writing a normalized one", async () => {
    const { adapter, writes } = harness({ cwd: "C:/Users/ada/project", pathStyle: "windows" });
    const complete = await adapter.send(await adapter.add({ file: fake("a.png", "image/png") }));

    // The wire and the daemon take forward slashes; the CLI reading this prompt on Windows is
    // shown the path the way its own shell writes it.
    expect(writes[1]?.path).toBe(
      "C:/Users/ada/project/.cadre/attachments/20260819-140506-2q7x2m-a.png",
    );
    expect(staged(complete)).toBe(
      String.raw`C:\Users\ada\project\.cadre\attachments\20260819-140506-2q7x2m-a.png`,
    );
  });

  it("fails the send when the upload fails", async () => {
    const writeFile = vi.fn(async () => { throw new Error("machine went away"); });
    const { adapter } = harness({ writeFile });

    // The composer awaits this before it calls `onNew`, so a rejection is what keeps a message
    // naming a file that was never written from reaching the agent.
    await expect(adapter.send(await adapter.add({ file: fake("a.png", "image/png") })))
      .rejects.toThrow("machine went away");
  });

  it("tries the directory again after a failed preparation", async () => {
    let attempts = 0;
    const makeDir = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient");
    });
    const { adapter, writes } = harness({ makeDir });

    await expect(adapter.send(await adapter.add({ file: fake("a.png", "image/png") })))
      .rejects.toThrow("transient");
    // A cached rejection would make one flaky call the permanent answer for this pane, with a
    // reload as the only way out.
    await adapter.send(await adapter.add({ file: fake("b.png", "image/png") }));
    expect(writes.some((w) => w.path.endsWith("-b.png"))).toBe(true);
  });
});

/**
 * The library discards every error this adapter throws.
 *
 * Paste, drop and the paperclip each wrap `addAttachment` in `try {} catch {}` and swallow what
 * they catch, and a rejected `send` becomes an unhandled rejection above the click. So the only
 * difference between "too big" and "the feature is broken", from the user's chair, is whether the
 * adapter said so on the way past.
 */
describe("saying why a file did not attach", () => {
  it("reports the refusal it throws for an oversized file", async () => {
    const { adapter, problems } = harness({ maxBytes: 8 });
    await expect(adapter.add({ file: fake("big.bin", "application/octet-stream", "123456789") }))
      .rejects.toThrow();
    expect(problems).toEqual([expect.stringMatching(/big\.bin.*limited/s)]);
  });

  it("reports a failed upload, and still refuses to send", async () => {
    const writeFile = vi.fn(async () => { throw new Error("machine went away"); });
    const { adapter, problems } = harness({ writeFile });
    await expect(adapter.send(await adapter.add({ file: fake("a.png", "image/png") })))
      .rejects.toThrow("machine went away");

    // The reason has to survive into the message: "could not be saved" without it leaves a user
    // with nothing to act on and nothing to report.
    expect(problems.at(-1)).toMatch(/a\.png.*machine went away/s);
  });

  it("retires the problem when the next file is accepted", async () => {
    const { adapter, problems } = harness({ maxBytes: 8 });
    await expect(adapter.add({ file: fake("big.bin", "application/octet-stream", "123456789") }))
      .rejects.toThrow();
    await adapter.add({ file: fake("small.png", "image/png") });

    // Otherwise the first refusal sits under the composer for the rest of the session, describing
    // a file the user has already given up on.
    expect(problems.at(-1)).toBeUndefined();
  });

  it("says nothing when nothing went wrong", async () => {
    const { adapter, problems } = harness();
    await adapter.send(await adapter.add({ file: fake("a.png", "image/png") }));
    expect(problems.filter((problem) => problem !== undefined)).toEqual([]);
  });
});
