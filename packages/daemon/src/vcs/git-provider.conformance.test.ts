import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runProviderConformance } from "./conformance.js";
import { GitProvider } from "./git-provider.js";
import type { VcsProvider } from "./provider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { await exec("git", args, { cwd }); }

async function gitFixtureFactory(provider: VcsProvider) {
  const root = await mkdtemp(join(tmpdir(), "cadre-git-conf-"));
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "t@t.t");
  await git(root, "config", "user.name", "t");
  await writeFile(join(root, "a.txt"), "1\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "init");
  return {
    provider,
    projectPath: root,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

runProviderConformance(() => new GitProvider(), gitFixtureFactory);
