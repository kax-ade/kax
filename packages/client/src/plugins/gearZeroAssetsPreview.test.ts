import { expect, it } from "vitest";
import { animationLabel } from "../../../../plugins/gear-zero-assets/preview.js";

it("keeps meaningful clip names and distinguishes duplicate exporter labels", () => {
  expect([
    animationLabel("Orbital Waltz", 0),
    animationLabel("Armature|Armature|preset:biped: Run ", 1),
    animationLabel("Armature|preset:biped:Run", 2),
    animationLabel("Armature|  ", 3),
  ]).toEqual(["1 · Orbital Waltz", "2 · Run", "3 · Run", "4 · 动画"]);
});
