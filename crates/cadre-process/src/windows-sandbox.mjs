import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const providerEnv = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TERM', 'LANG', 'LC_ALL',
];
const isolatedEnv = /^(?:USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|USERNAME|USER|LOGNAME|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|npm_config_(?:proxy|https_proxy|noproxy)|PATH|PATHEXT|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|GIT_CONFIG_.*|CADRE_SANDBOX.*)$/i;
const secretEnv = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD)$/i;

export function selectedEnvironment(requested, source = process.env) {
  const values = {};
  for (const name of new Set([...providerEnv, ...requested])) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || isolatedEnv.test(name)) continue;
    if (source[name] !== undefined) values[name.toUpperCase()] = source[name];
  }
  return values;
}

export function usesInheritedPty(settings) {
  return settings.cadre?.pty === true;
}

function injectionHosts(name, selected, source, settings) {
  const overrides = JSON.parse(settings.cadre?.credentialHosts ?? source.CADRE_SANDBOX_CREDENTIAL_HOSTS ?? '{}');
  if (overrides[name]) {
    if (!Array.isArray(overrides[name]) || !overrides[name].length) throw new Error(`invalid credential hosts for ${name}`);
    return overrides[name];
  }
  if (name === 'ANTHROPIC_API_KEY' || name === 'ANTHROPIC_AUTH_TOKEN') return [new URL(selected.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').hostname];
  if (name === 'OPENAI_API_KEY') return [new URL(selected.OPENAI_BASE_URL ?? 'https://api.openai.com').hostname];
  if (name === 'GEMINI_API_KEY' || name === 'GOOGLE_API_KEY') return ['generativelanguage.googleapis.com'];
  throw new Error(`credential ${name} needs a host scope in CADRE_SANDBOX_CREDENTIAL_HOSTS`);
}

export function launchRequest(argv, settings, source = process.env, executable = process.execPath, inputPipe) {
  const selected = selectedEnvironment(settings.cadre?.forwardEnv ?? [], source);
  const masked = Object.keys(selected).filter(name => secretEnv.test(name));
  const credentials = {
    ...settings.credentials,
    envVars: [
      ...(settings.credentials?.envVars ?? []),
      ...masked.map(name => ({ name, mode: 'mask', injectHosts: injectionHosts(name, selected, source, settings) })),
    ],
  };
  // Masked values travel only through the runtime's sentinels, never the prelude/argv.
  for (const name of masked) delete selected[name];
  const prefix = Buffer.from(JSON.stringify(selected)).toString('base64') + '\n';
  if (Buffer.byteLength(prefix) > 1048576) throw new Error('sandbox environment exceeds 1 MiB');
  const { cadre: _cadre, ...runtimeSettings } = settings;
  return {
    config: {
      ...runtimeSettings,
      network: masked.length ? {
        ...runtimeSettings.network,
        tlsTerminate: runtimeSettings.network?.tlsTerminate ?? {},
      } : runtimeSettings.network,
      credentials,
    },
    command: JSON.stringify(argv),
    shell: { exe: executable, args: ['--cadre-sandbox-exec', ...(inputPipe ? [inputPipe] : [])] },
    prefix,
  };
}

export async function relayRuntimeOutput(source, destination, authenticated) {
  let header = Buffer.alloc(0);
  let ready = false;
  for await (const chunk of source) {
    let output = chunk;
    if (!ready) {
      const newline = chunk.indexOf(10);
      header = Buffer.concat([header, newline < 0 ? chunk : chunk.subarray(0, newline)]);
      if (header.length > 84) throw new Error('invalid sandbox input capability frame');
      if (newline < 0) continue;
      const match = /^CADRE_SANDBOX_INPUT:([a-f0-9]{64})$/.exec(header.toString('latin1'));
      if (!match) throw new Error('invalid sandbox input capability frame');
      authenticated(match[1]);
      ready = true;
      output = chunk.subarray(newline + 1);
    }
    if (output.length && !destination.write(output)) await once(destination, 'drain');
  }
  if (!ready) throw new Error('sandbox exited before authenticating input');
}

export async function main([runtime, settingsFile, executable, ...argv]) {
  let manager;
  let child;
  let input;
  let inputFailure;
  let inputLines;
  try {
    const api = await import(pathToFileURL(join(dirname(runtime), 'index.js')).href);
    manager = api.SandboxManager;
    const settings = JSON.parse(await readFile(settingsFile, 'utf8'));
    const pipe = `\\\\.\\pipe\\cadre-sandbox-${randomUUID()}`;
    const account = await api.getWindowsSandboxUserStatusAsync?.({ srtWin: { exe: api.VENDORED_SRT_WIN_EXE, prependArgs: [] } });
    const request = launchRequest(argv, settings, process.env, executable, pipe);
    const inputToken = randomBytes(32).toString('hex');
    input = spawn(executable, ['--cadre-sandbox-pipe-server', pipe, account?.sid ?? ''], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    });
    inputLines = createInterface({ input: input.stdout });
    const inputIterator = inputLines[Symbol.asyncIterator]();
    const nextInputLine = async () => {
      const result = await inputIterator.next();
      if (result.done) throw new Error('sandbox input bridge exited before launch');
      return result.value;
    };
    const ready = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('sandbox input bridge did not start')), 10000);
      nextInputLine().then(value => { clearTimeout(timeout); resolve(value); }, error => { clearTimeout(timeout); reject(error); });
    });
    if (ready !== 'ready') throw new Error('invalid sandbox input bridge response');
    input.stdin.on('error', () => {});
    input.stdin.write(inputToken);
    input.once('exit', (code) => {
      if (code !== 0) { inputFailure = new Error('sandbox input bridge failed'); child?.kill(); }
    });
    request.config.windows = {
      ...request.config.windows,
      srtWin: { path: api.VENDORED_SRT_WIN_EXE },
    };
    await manager.initialize(api.SandboxRuntimeConfigSchema.parse(request.config));
    if (inputFailure) throw inputFailure;
    const wrapped = await manager.wrapWithSandboxArgv(
      request.command, request.shell, undefined, undefined, process.cwd(),
    );
    const pty = usesInheritedPty(settings);
    child = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
      shell: false,
      windowsHide: true,
      stdio: pty ? ['inherit', 'inherit', 'inherit'] : ['ignore', 'pipe', 'inherit'],
      env: { ...wrapped.env, CADRE_SANDBOX_INPUT_TOKEN: inputToken },
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
    const authenticated = await Promise.race([
      nextInputLine(),
      exited.then(() => { throw new Error('sandbox child exited before authenticating input'); }),
    ]);
    if (authenticated !== `CADRE_SANDBOX_INPUT:${inputToken}`) {
      throw new Error('invalid sandbox input capability frame');
    }
    input.stdin.write(request.prefix);
    process.stdin.pipe(input.stdin);
    const output = pty
      ? Promise.resolve()
      : (async () => {
        for await (const chunk of child.stdout) {
          if (chunk.length && !process.stdout.write(chunk)) await once(process.stdout, 'drain');
        }
      })();
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
    [process.exitCode] = await Promise.all([exited, output]);
    if (inputFailure) throw inputFailure;
  } catch (error) {
    console.error(`Could not launch sandboxed agent: ${error.message}`);
    process.exitCode = 1;
  } finally {
    if (input?.stdin) process.stdin.unpipe(input.stdin);
    child?.kill();
    input?.kill();
    inputLines?.close();
    process.stdin.pause();
    manager?.cleanupAfterCommand();
    await manager?.reset();
  }
}
