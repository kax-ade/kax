import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { ProviderIcon } from "./ProviderIcon.js";

it("uses each provider's asset and animates only while working", () => {
  for (const vendor of ["claude", "codex", "gemini"] as const) {
    const { container, rerender, unmount } = render(<ProviderIcon vendor={vendor} />);
    const icon = container.querySelector<HTMLElement>("[data-provider-icon]")!;
    expect(icon.dataset.providerIcon).toBe(vendor);
    if (vendor === "codex") expect(icon.style.maskImage).toContain("codex.svg");
    else expect(icon.getAttribute("src")).toContain(`${vendor}.svg`);
    expect(icon.dataset.providerWorking).toBe("false");
    expect(icon.className).not.toContain("animate-spin");
    rerender(<ProviderIcon vendor={vendor} working />);
    expect(icon.dataset.providerWorking).toBe("true");
    expect(icon.className).toContain("motion-safe:animate-spin");
    unmount();
  }
});
