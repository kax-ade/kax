import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ConfigurationChoice } from "./ConfigurationChoice.js";

it("shows the path editor only while its choice is selected", () => {
  const props = {
    name: "source", value: "path", title: "Path", disabled: false, onChange: () => {},
    editor: <input aria-label="executable path" defaultValue="/usr/local/bin/node" />,
  };
  const { rerender } = render(<ConfigurationChoice {...props} checked={false} />);
  expect(screen.queryByRole("textbox", { name: "executable path" })).toBeNull();
  rerender(<ConfigurationChoice {...props} checked />);
  expect((screen.getByRole("textbox", { name: "executable path" }) as HTMLInputElement).value).toBe("/usr/local/bin/node");
  rerender(<ConfigurationChoice {...props} checked={false} />);
  expect(screen.queryByRole("textbox", { name: "executable path" })).toBeNull();
});
