import { afterEach, expect, it, vi } from 'vitest';
import { blenderExecutablePath, blenderProgramPicker } from './blenderProgramPicker.js';
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); invoke.mockReset(); });
function desktop() { vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke() {} } }); vi.stubGlobal('navigator', { platform: 'MacIntel' }); }
it('uses the fixed no-argument command and resolves an application bundle without reading it', async () => {
  desktop(); invoke.mockResolvedValue('/Applications/Blender Custom.app');
  await expect(blenderProgramPicker.pick()).resolves.toBe('/Applications/Blender Custom.app/Contents/MacOS/Blender');
  expect(invoke).toHaveBeenCalledTimes(1); expect(invoke).toHaveBeenCalledWith('pick_blender_program');
});
it('keeps an explicitly chosen executable path and treats dismissal as no choice', async () => {
  desktop(); invoke.mockResolvedValueOnce('/opt/blender/Blender').mockResolvedValueOnce(null);
  await expect(blenderProgramPicker.pick()).resolves.toBe('/opt/blender/Blender');
  await expect(blenderProgramPicker.pick()).resolves.toBeNull();
});
it.each([undefined, '', 4, {}, 'relative.app', '/tmp/Other', '/tmp/Bad\0.app', `/${'x'.repeat(4096)}.app`])('refuses an unusable native reply %j', path => {
  expect(blenderExecutablePath(path)).toBeNull();
});
it('never invokes a native dialog in the browser or on another host OS', async () => {
  vi.stubGlobal('window', {}); vi.stubGlobal('navigator', { platform: 'MacIntel' });
  await expect(blenderProgramPicker.pick()).resolves.toBeNull();
  desktop(); vi.stubGlobal('navigator', { platform: 'Win32' });
  await expect(blenderProgramPicker.pick()).resolves.toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});
