import { expect, it, vi } from "vitest";
import { applyWorkbenchTheme } from "./theme.js";

const monaco = vi.hoisted(() => {
  const themes = [{ settingsId: "cadre-light" }, { settingsId: "cadre-dark" }];
  let active = { settingsId: "__vs" };
  return {
    getColorThemes: async () => themes,
    getColorTheme: () => active,
    setColorTheme: vi.fn(async (theme: { settingsId: string }) => { active = theme; }),
    updateValue: async () => {},
  };
});

vi.mock("./host.js", () => ({ isWorkbenchStarted: () => true }));
vi.mock("./services.js", () => ({ workbenchReady: async () => {} }));
vi.mock("@codingame/monaco-vscode-api", () => ({
  getService: async () => monaco,
  IWorkbenchThemeService: Symbol(),
  IConfigurationService: Symbol(),
}));

it("applies the final light request after a dark request queued during the first light", async () => {
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const apply = monaco.setColorTheme.getMockImplementation()!;
  monaco.setColorTheme.mockImplementationOnce(async (theme) => {
    await holdFirst;
    await apply(theme);
  });
  const first = applyWorkbenchTheme("light");
  await vi.waitFor(() => expect(monaco.setColorTheme).toHaveBeenCalledTimes(1));
  const dark = applyWorkbenchTheme("dark");
  const last = applyWorkbenchTheme("light");
  await vi.dynamicImportSettled();
  releaseFirst();

  await expect(Promise.all([first, dark, last])).resolves.toEqual([true, true, true]);
  expect(monaco.setColorTheme.mock.calls.map(([theme]) => theme.settingsId))
    .toEqual(["cadre-light", "cadre-dark", "cadre-light"]);
  expect(monaco.getColorTheme().settingsId).toBe("cadre-light");
});
