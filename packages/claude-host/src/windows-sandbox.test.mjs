import { describe, expect, it } from 'vitest';
import { SandboxRuntimeConfigSchema } from '@anthropic-ai/sandbox-runtime';
import { wrapCommandWithSandboxWindows } from '@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js';
import { Readable, Writable } from 'node:stream';
import { launchRequest, relayRuntimeOutput, selectedEnvironment } from '../../../crates/cadre-process/src/windows-sandbox.mjs';

const settings = {
  cadre: { forwardEnv: ['CUSTOM_SETTING', 'OPENAI_API_KEY', 'USERPROFILE', 'HTTPS_PROXY'] },
  network: { allowedDomains: ['api.openai.com', 'github.com'], deniedDomains: [] },
  filesystem: { allowWrite: [], denyWrite: [], allowRead: [], denyRead: [] },
};

describe('Windows sandbox launch', () => {
  it('authenticates fragmented runtime output without leaking the capability or changing agent bytes', async () => {
    const token = 'ab'.repeat(32);
    const header = Buffer.from(`CADRE_SANDBOX_INPUT:${token}\n`);
    const payload = Buffer.from([0, 255, 10, 13, 128, 65]);
    const chunks = [];
    let authenticated;
    const output = new Writable({ write(chunk, _, done) { chunks.push(Buffer.from(chunk)); done(); } });
    await relayRuntimeOutput(Readable.from([header.subarray(0, 7), header.subarray(7, 40), Buffer.concat([header.subarray(40), payload])]), output, value => { authenticated = value; });
    expect(authenticated).toBe(token);
    expect(Buffer.concat(chunks)).toEqual(payload);
    for (const frame of ['invalid\n', 'x'.repeat(85), 'CADRE_SANDBOX_INPUT:short\n', '']) {
      await expect(relayRuntimeOutput(Readable.from([Buffer.from(frame)]), output, () => { throw new Error('accepted invalid frame'); })).rejects.toThrow(/capability frame|before authenticating/);
    }
  });

  it('carries exact argv through the pinned wrapper and keeps settings out of its command line', () => {
    const argv = ['C:/Program Files/agent.cmd', '', 'a b', "one'two", 'a"b', '%PATH% & echo bad', '$x; `echo bad`', 'line\nend', '日本語'];
    const source = { CUSTOM_SETTING: 'a=b\nsecond line', CODEX_HOME: 'C:/profile/codex', OPENAI_API_KEY: 'fixture-secret' };
    const pipe = '\\\\.\\pipe\\cadre-sandbox-fixture';
    const request = launchRequest(argv, settings, source, 'C:/Program Files/Cadre/cadre.exe', pipe);
    const wrapped = wrapCommandWithSandboxWindows({
      command: request.command, binShell: request.shell,
      setEnvVars: { OPENAI_API_KEY: 'fixture-sentinel' },
      srtWin: { exe: 'srt-win.exe', prependArgs: [] },
    });
    expect(wrapped.argv.slice(-4)).toEqual(['C:/Program Files/Cadre/cadre.exe', '--cadre-sandbox-exec', pipe, JSON.stringify(argv)]);
    expect(JSON.parse(Buffer.from(request.prefix.trim(), 'base64').toString('utf8')))
      .toEqual({ CUSTOM_SETTING: source.CUSTOM_SETTING, CODEX_HOME: source.CODEX_HOME });
    expect(JSON.stringify(request)).not.toContain('fixture-secret');
    expect(wrapped.argv.join(' ')).not.toContain(source.CUSTOM_SETTING);
    expect(SandboxRuntimeConfigSchema.parse(request.config).credentials.envVars)
      .toContainEqual({ name: 'OPENAI_API_KEY', mode: 'mask', injectHosts: ['api.openai.com'] });
  });

  it('threads --pty geometry through the pinned wrapper without exposing settings', () => {
    const argv = ['C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', '-NoProfile', '-Command', 'Write-Output ok'];
    const pipe = '\\\\.\\pipe\\cadre-sandbox-pty-fixture';
    const request = launchRequest(argv, settings, { CUSTOM_SETTING: 'pty-val' }, 'C:/Program Files/Cadre/cadre.exe', pipe, '121x41');
    const wrapped = wrapCommandWithSandboxWindows({
      command: request.command, binShell: request.shell,
      srtWin: { exe: 'srt-win.exe', prependArgs: [] },
    });
    expect(wrapped.argv.slice(-6)).toEqual([
      'C:/Program Files/Cadre/cadre.exe',
      '--cadre-sandbox-exec',
      '--pty',
      '121x41',
      pipe,
      JSON.stringify(argv),
    ]);
    expect(JSON.parse(Buffer.from(request.prefix.trim(), 'base64').toString('utf8')))
      .toEqual({ CUSTOM_SETTING: 'pty-val' });
    expect(wrapped.argv.join(' ')).not.toContain('pty-val');
  });

  it('scopes a provider credential to its configured endpoint', () => {
    const config = { ...settings, network: { allowedDomains: ['provider.example.com', 'github.com'], deniedDomains: [] } };
    const request = launchRequest(['agent'], config, { OPENAI_API_KEY: 'fixture-secret', OPENAI_BASE_URL: 'https://provider.example.com/v1' });
    expect(SandboxRuntimeConfigSchema.parse(request.config).credentials.envVars[0].injectHosts)
      .toEqual(['provider.example.com']);
  });

  it('uses Windows case-insensitive credential names consistently', () => {
    const config = { ...settings, cadre: { forwardEnv: ['openai_api_key'] } };
    const request = launchRequest(['agent'], config, { openai_api_key: 'fixture-secret' });
    expect(request.config.credentials.envVars).toEqual([
      { name: 'OPENAI_API_KEY', mode: 'mask', injectHosts: ['api.openai.com'] },
    ]);
  });

  it('requires explicit host scopes for other configured credentials', () => {
    const config = { ...settings, cadre: { forwardEnv: ['CUSTOM_TOKEN'] } };
    expect(() => launchRequest(['agent'], config, { CUSTOM_TOKEN: 'fixture-secret' })).toThrow('needs a host scope');
    const request = launchRequest(['agent'], config, {
      CUSTOM_TOKEN: 'fixture-secret', CADRE_SANDBOX_CREDENTIAL_HOSTS: JSON.stringify({ CUSTOM_TOKEN: ['github.com'] }),
    });
    expect(SandboxRuntimeConfigSchema.parse(request.config).credentials.envVars[0].injectHosts).toEqual(['github.com']);
    expect(JSON.stringify(request)).not.toContain('fixture-secret');
    const brokerConfig = { ...config, cadre: { ...config.cadre, credentialHosts: JSON.stringify({ CUSTOM_TOKEN: ['github.com'] }) } };
    const clearedEnvRequest = launchRequest(['agent'], brokerConfig, { CUSTOM_TOKEN: 'fixture-secret' });
    expect(SandboxRuntimeConfigSchema.parse(clearedEnvRequest.config).credentials.envVars[0].injectHosts).toEqual(['github.com']);
  });

  it('requires explicit scopes for unknown provider-prefixed secrets', () => {
    for (const name of ['OPENAI_WEBHOOK_SECRET', 'ANTHROPIC_CUSTOM_TOKEN']) {
      const config = { ...settings, cadre: { forwardEnv: [name] } };
      expect(() => launchRequest(['agent'], config, { [name]: 'fixture-secret' }))
        .toThrow('needs a host scope');
    }
  });

  it('leaves isolated profile, proxy, tool proxy, and git settings under runtime control', () => {
    const source = {
      CUSTOM_SETTING: 'value', HOME: 'host', HTTP_PROXY: 'host', GIT_CONFIG_COUNT: '10',
      npm_config_proxy: 'host', NPM_CONFIG_HTTPS_PROXY: 'host', npm_config_noproxy: '*',
      UNRELATED_SECRET: 'not selected',
    };
    expect(selectedEnvironment(Object.keys(source).filter(name => name !== 'UNRELATED_SECRET'), source))
      .toEqual({ CUSTOM_SETTING: 'value' });
  });

  it('bounds the private environment prefix before launch', () => {
    expect(() => launchRequest(['agent'], settings, { CUSTOM_SETTING: 'x'.repeat(1048576) })).toThrow('exceeds 1 MiB');
  });
});
