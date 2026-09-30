import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PluginInstallRequestMsg } from "@cadre/protocol";
import { PluginInstallDialog } from "./PluginInstallDialog.js";

/**
 * The sentence, spelled out here rather than read from the catalog.
 *
 * Deliberate duplication: a test that asked `t()` for the string and then looked for whatever came
 * back would pass just as happily against an empty catalog entry, which is the failure this whole
 * file exists to catch. See the assertion below for what stands behind it.
 */
const PERMISSION_SENTENCE =
  "This release grants every permission a plugin declares — including session and git data — and does not yet enforce them: a plugin that declares nothing can still read them. A plugin's actions on a chat go through a confirmation you see first, and you can turn those confirmations off in Settings. Neither covers a plugin that runs a background service: it runs with the same access as the daemon.";

function mount(source: PluginInstallRequestMsg) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(<PluginInstallDialog source={source} machineName="Studio" onConfirm={onConfirm} onCancel={onCancel} />);
  return { onConfirm, onCancel };
}

describe("PluginInstallDialog", () => {
  /**
   * **The one assertion that matters most in this file.** There is no per-permission prompt in this
   * release: a manifest's `permissions` are granted as declared and a `service` runs with the
   * daemon's own access. Nobody can consent to that if it is not said, so it is said here — and a
   * dialog that quietly stopped saying it would look completely normal, which is why the check is
   * on the literal sentence rather than on a key or a test id.
   */
  it("says what installing a package grants, in the words the design mandates", () => {
    mount({ kind: "path", path: "/home/ann/hello-frame-1.0.0.tgz" });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
  });

  it("says it for a URL source too, not only for a file", () => {
    mount({ kind: "url", url: "https://example.com/hello-frame-1.0.0.tgz" });
    expect(within(screen.getByRole("dialog")).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
  });

  /**
   * The archive's file name is what a person recognises; the whole path is what they can *check*.
   * Both, and the second untruncated — see the component's comment on why a middle ellipsis is the
   * wrong idea here.
   */
  it("names the archive and shows its whole path", () => {
    mount({ kind: "path", path: "C:\\Users\\ann\\Downloads\\hello-frame-1.0.0.tgz" });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("hello-frame-1.0.0.tgz")).toBeDefined();
    expect(within(dialog).getByText("C:\\Users\\ann\\Downloads\\hello-frame-1.0.0.tgz").tagName).toBe("CODE");
  });

  it("shows a URL whole, so a lookalike host is visible", () => {
    const url = "https://plugins.exarnple.com/dl/hello-frame-1.0.0.tgz";
    mount({ kind: "url", url });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(url).tagName).toBe("CODE");
  });

  /**
   * A file is read, a URL is downloaded, and this dialog says which. Its whole job is to state
   * accurately what is about to happen, and one shared "download and unpack" sentence told a person
   * picking a local file that CADRE was about to go to the network.
   */
  it("says what it will actually do: read a local file, download a URL", () => {
    mount({ kind: "path", path: "/home/ann/hello-frame-1.0.0.tgz" });
    expect(within(screen.getByRole("dialog")).getByText("CADRE will read and unpack it on Studio.")).toBeDefined();
    expect(within(screen.getByRole("dialog")).queryByText(/download/)).toBeNull();
  });

  it("says it will download a URL", () => {
    mount({ kind: "url", url: "https://example.com/hello-frame-1.0.0.tgz" });
    expect(within(screen.getByRole("dialog")).getByText("CADRE will download and unpack it on Studio.")).toBeDefined();
  });

  /** No plugin name anywhere: there is no manifest before the install, and a file name is not one. */
  it("names the machine the package is going onto", () => {
    mount({ kind: "url", url: "https://example.com/p.tgz" });
    expect(within(screen.getByRole("dialog")).getByText(/Studio/)).toBeDefined();
  });

  it("hands the source back on Add, and nothing on Cancel", async () => {
    const source: PluginInstallRequestMsg = { kind: "url", url: "https://example.com/p.tgz" };
    const { onConfirm, onCancel } = mount(source);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(onConfirm).toHaveBeenCalledWith(source);
    expect(onCancel).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("cancels on Escape rather than adding", async () => {
    const { onConfirm, onCancel } = mount({ kind: "path", path: "/tmp/p.tgz" });
    await userEvent.setup().keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
