/** JetBrains-style: basename when unique among the given paths; otherwise the
 * minimal trailing path segments needed to disambiguate from same-basename rivals. */
export function fileTabLabels(paths: string[]): Map<string, string> {
  const split = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean);
  const segs = new Map(paths.map((p) => [p, split(p)] as const));
  const suffix = (s: string[], n: number) => s.slice(Math.max(0, s.length - n)).join("/");
  const labels = new Map<string, string>();
  for (const p of paths) {
    const mine = segs.get(p)!;
    const base = mine.length ? mine[mine.length - 1] : p;
    const rivals = paths.filter((q) => q !== p && segs.get(q)!.at(-1) === base);
    if (rivals.length === 0) { labels.set(p, base); continue; }
    let k = 2;
    while (k <= mine.length && rivals.some((q) => suffix(segs.get(q)!, k) === suffix(mine, k))) k++;
    labels.set(p, suffix(mine, Math.min(k, mine.length || 1)));
  }
  return labels;
}
