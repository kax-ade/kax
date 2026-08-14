/**
 * What happens when the workbench cannot start.
 *
 * jsdom is the one place this is easy to provoke honestly: `initWorkbench`'s first act is a
 * `Promise.all` of dynamic imports into `@codingame/monaco-vscode-api`, whose packages ship CSS only
 * Vite's `?inline` plugin can load - so under vitest the start fails for real, at the first step,
 * with no mocking anywhere. That is exactly the shape of the failure this file is about: a chunk that
 * did not load.
 *
 * The module is stateful and there is one copy per test file, so these assertions are deliberately
 * ordered inside one test rather than split across several.
 */
import { describe, expect, it } from "vitest";
import type { FileSystem } from "../fs/types.js";
import { createWorkbenchHost, isWorkbenchStarted, resetWorkbenchHostForTests } from "./host.js";
import {
  initWorkbench, registerWorkspaceRoot, registeredRoots, resetWorkbenchFileSystems,
  resetWorkbenchStartSteps, setWorkbenchFileSystems, setWorkbenchPathStyles, workbenchStartStep,
  workbenchReady,
} from "./services.js";

describe("a workbench that fails to start", () => {
  it("is retryable, and says what went wrong until it is retried", async () => {
    resetWorkbenchHostForTests();
    const host = createWorkbenchHost();

    const first = initWorkbench(host);
    const failure = await first.catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);

    /**
     * The reason, not "initWorkbench() was never called".
     *
     * Every other surface chains off `workbenchReady()`, so this string is what the retry card, the
     * console and any future crash report get to show. Answering "never called" would send a reader
     * looking for a missing call that is right there in `main.tsx`.
     */
    const reported = await workbenchReady().catch((err: unknown) => err);
    expect(reported).toBe(failure);

    /**
     * A second call really starts again.
     *
     * `started ??=` used to cache the **rejected** promise for the life of the page: every later
     * `workbenchReady()`, `attachWorkbenchPart` and `initSessionPanes` then rejected with this same
     * failure forever, which is what left two empty parts and a window in which no session tab
     * could ever open. A fresh promise is the observable difference between a retry and a replay.
     */
    const second = initWorkbench(host);
    expect(second).not.toBe(first);
    await expect(second).rejects.toThrow();

    /**
     * And the app is told there is no workbench.
     *
     * The flag is set optimistically before the first await so a React effect landing mid-start may
     * talk to VS Code. Left true after a start that never reached `initialize()`, it sends every one
     * of those surfaces at a service graph that does not exist - where `getService` waits rather
     * than throwing, so they hang instead of falling back to their inert behaviour.
     */
    expect(isWorkbenchStarted()).toBe(false);
  });

  /**
   * The half that makes a retry *safe* rather than merely possible.
   *
   * Almost nothing in the start is idempotent: `initialize()` throws on a second call and
   * `registerCustomProvider` throws once services exist. So a retry has to resume from the first
   * step that did not finish - otherwise a failure in a late registration would be replaced by a
   * confusing "already initialized", and the workbench would be unrecoverable for the page.
   */
  describe("a retry", () => {
    it("skips the steps that already succeeded", async () => {
      resetWorkbenchStartSteps();
      let runs = 0;
      await workbenchStartStep("initialize", async () => { runs += 1; });

      await workbenchStartStep("initialize", async () => {
        runs += 1;
        throw new Error("initialize() may only be called once per page");
      });

      expect(runs).toBe(1);
    });

    it("runs a step that failed again", async () => {
      resetWorkbenchStartSteps();
      let runs = 0;
      const failing = async () => {
        runs += 1;
        if (runs === 1) throw new Error("the grammars did not load");
      };

      await expect(workbenchStartStep("grammars", failing)).rejects.toThrow("the grammars did not load");
      await workbenchStartStep("grammars", failing);
      await workbenchStartStep("grammars", failing);

      expect(runs).toBe(2);
    });
  });
});

/**
 * Where a machine's declared path rules actually reach a URI (#33).
 *
 * These assertions run under jsdom - a client with **posix** rules - which is the platform that
 * could not open a Windows machine at all: `registerWorkspaceRoot` threw `path must be absolute:
 * C:/work/cadre` before the machine had any way to say otherwise, and the Explorer's root list came
 * back empty.
 */
describe("workspace roots follow each machine's path rules", () => {
  const emptyFs = {
    readDir: async () => [],
    readFile: async () => "",
    writeFile: async () => {},
    stat: async () => ({ size: 0, isDir: true }),
  } as unknown as FileSystem;

  function install(styles: Record<string, "windows" | "posix">): void {
    resetWorkbenchFileSystems();
    setWorkbenchFileSystems(() => emptyFs);
    setWorkbenchPathStyles((machineId) => styles[machineId]);
  }

  it("addresses a Windows machine from a posix client, and a posix machine beside it", async () => {
    install({ "m-win": "windows", "m-posix": "posix" });

    expect(await registerWorkspaceRoot("m-win", "C:/work/cadre")).toBe("cadre://m-win/c%3A/work/cadre");
    expect(await registerWorkspaceRoot("m-posix", "/home/me/proj")).toBe("cadre://m-posix/home/me/proj");
    expect(registeredRoots()).toEqual([
      "cadre://m-win/c%3A/work/cadre",
      "cadre://m-posix/home/me/proj",
    ]);
  });

  /**
   * The machine that has not said - an older daemon, or a row that has not arrived yet - still
   * gets addressable roots, from the path's own shape rather than from this client's platform.
   */
  it("falls back to the path when the machine has not said", async () => {
    install({});

    expect(await registerWorkspaceRoot("m-quiet", "C:/work/cadre")).toBe("cadre://m-quiet/c%3A/work/cadre");
    expect(await registerWorkspaceRoot("m-quiet", "/srv/app")).toBe("cadre://m-quiet/srv/app");
  });
});
