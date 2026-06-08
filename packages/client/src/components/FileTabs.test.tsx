import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { FileTabs } from "./FileTabs.js";

describe("FileTabs", () => {
  it("renders open paths, marks active, closes, and switches", () => {
    const onActivate = vi.fn(); const onClose = vi.fn();
    render(
      <FileTabs
        open={[{ path: "/p/a.ts", dirty: true }, { path: "/p/b.ts", dirty: false }]}
        activePath="/p/a.ts" onActivate={onActivate} onClose={onClose}
      />,
    );
    expect(screen.getByText("a.ts")).toBeDefined();
    expect(screen.getByText("b.ts")).toBeDefined();
    fireEvent.click(screen.getByText("b.ts"));
    expect(onActivate).toHaveBeenCalledWith("/p/b.ts");
    fireEvent.click(screen.getByLabelText("close /p/a.ts"));
    expect(onClose).toHaveBeenCalledWith("/p/a.ts");
  });
});
