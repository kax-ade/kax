import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../platform/windowChrome.js", () => ({
  setTrafficLightInset: send,
  useWindowChrome: () => ({ active: true, native: true, fullscreen: false, left: ["close", "minimize", "maximize"] }),
}));
import { LeftControlsHost } from "./LeftControlsHost.js";

afterEach(() => { vi.restoreAllMocks(); send.mockClear(); });

it("places the native buttons at the requested inset and the row's centre", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, width: 86, height: 47, x: 0, y: 0, right: 86, bottom: 47, toJSON: () => ({}),
  });
  render(<LeftControlsHost inset={16} />);
  expect(send).toHaveBeenCalledWith(16, 24);
});
