// @vitest-environment node
import { describe, expect, it } from "vitest";
import { filmPicks, nextFilmDelay } from "./film.js";

describe("adaptive sampled film", () => {
  it("keeps cheap attempts near 15 Hz and backs off for elapsed and host work", () => {
    expect(nextFilmDelay(1, 1)).toBe(65);
    expect(nextFilmDelay(80, 2)).toBe(160);
    expect(nextFilmDelay(40, 30)).toBe(240);
  });
  it("selects eight chronological frames around the moment and fills both edges", () => {
    const times = Array.from({ length: 30 }, (_, index) => index * 50);
    expect(filmPicks(times, 15)).toEqual([9, 11, 13, 15, 17, 19, 21, 23]);
    expect(filmPicks(times, 0)).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
    expect(filmPicks(times, 29)).toEqual([15, 17, 19, 21, 23, 25, 27, 29]);
    expect(filmPicks([0, 1, 2, 3], 2)).toEqual([2]);
    expect(filmPicks([], 0)).toEqual([]);
    expect(filmPicks([0], -1)).toEqual([]);
  });
});
