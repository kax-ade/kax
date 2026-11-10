// Inert runtime API: exercise the real broker/CLI protocol without provisioning a sandbox.
exports.SandboxRuntimeConfigSchema = { parse: value => value };
exports.SandboxManager = {
  async initialize() {},
  async wrapWithSandboxArgv(command, shell) {
    if (process.env.CADRE_TEST_SANDBOX_PIPE_FILE) {
      const fs = await import('node:fs');
      const temporary = process.env.CADRE_TEST_SANDBOX_PIPE_FILE + '.tmp';
      fs.writeFileSync(temporary, shell.args[1]);
      fs.renameSync(temporary, process.env.CADRE_TEST_SANDBOX_PIPE_FILE);
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(process.env.CADRE_TEST_SANDBOX_PIPE_GATE)) {
        if (Date.now() > deadline) throw new Error('outside pipe probe did not finish');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    // The pinned native runner consumes its launch record on stdin, then leaves the agent at EOF.
    const runner = "const child=require('child_process').spawnSync(process.argv[1],process.argv.slice(2),{stdio:['ignore','inherit','inherit']});process.exitCode=child.status??1";
    return { argv: [process.execPath, '-e', runner, shell.exe, ...shell.args, command], env: { ...process.env, HTTPS_PROXY: 'runtime proxy' } };
  },
  cleanupAfterCommand() {},
  async reset() {},
};
