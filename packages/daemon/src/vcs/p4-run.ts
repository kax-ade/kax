import { execFile } from "node:child_process";

export interface P4RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface P4RunOptions {
  cwd?: string;
  input?: string;
}

export interface P4Runner {
  run(args: string[], opts?: P4RunOptions): Promise<P4RunResult>;
}

export const realP4Runner: P4Runner = {
  run(args, opts = {}) {
    return new Promise((resolve) => {
      const child = execFile("p4", args, { cwd: opts.cwd, encoding: "utf8" }, (error, stdout, stderr) => {
        const code = error ? numericCode(error.code) : 0;
        resolve({ stdout, stderr, code });
      });
      if (opts.input !== undefined) {
        child.stdin?.end(opts.input);
      }
    });
  },
};

function numericCode(code: string | number | null | undefined): number {
  return typeof code === "number" ? code : 1;
}
