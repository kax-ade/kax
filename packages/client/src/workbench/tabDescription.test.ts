import { describe, expect, it } from "vitest";
import { VERBOSITY, fileTabDescription, fileTabTitle } from "./tabDescription.js";

describe("fileTabTitle", () => {
  it("is the name, and the whole path on hover", () => {
    expect(fileTabTitle("README.md", "C:\\work\\README.md", VERBOSITY.SHORT)).toBe("README.md");
    expect(fileTabTitle("README.md", "C:\\work\\README.md", VERBOSITY.LONG)).toBe("C:/work/README.md");
  });
});

describe("fileTabDescription", () => {
  it("answers each verbosity the way a file tab does", () => {
    const path = "/work/cadre/docs/README.md";
    expect(fileTabDescription(path, VERBOSITY.SHORT)).toBe("docs");
    expect(fileTabDescription(path, VERBOSITY.MEDIUM)).toBe("/work/cadre/docs");
    expect(fileTabDescription(path, VERBOSITY.LONG)).toBe("/work/cadre/docs/README.md");
    // VS Code calls it without an argument too; that is the short form.
    expect(fileTabDescription(path)).toBe("docs");
  });

  it("tells two same-named files in different folders apart", () => {
    expect(fileTabDescription("/work/cadre/README.md")).not.toBe(fileTabDescription("/work/cadre/docs/README.md"));
  });

  it("reads Windows separators and a file at the root", () => {
    expect(fileTabDescription("C:\\work\\cadre\\a.png")).toBe("cadre");
    expect(fileTabDescription("/a.png")).toBe("/");
    expect(fileTabDescription("C:\\a.png", VERBOSITY.MEDIUM)).toBe("C:/");
    expect(fileTabDescription("C:\\a.png")).toBe("C:/");
    expect(fileTabDescription("a.png")).toBe("");
  });
});
