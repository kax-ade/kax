import { FsStatResult } from "../../packages/protocol/src/fs";

type Origin = "local" | "relay";
type Answer = boolean | undefined;

/** Share probes across transcript rows, never between connections or accounts. */
export function fileChecks(send: (origin:Origin,machine:string,path:string) => string) {
  const waiting = new Map<string,(origin:Origin,raw:Record<string,unknown>)=>void>();
  const cache = new Map<string,{expires:number;result:Promise<Answer>}>();
  function check(origin:Origin,context:string,machine:string,path:string) {
    const key = JSON.stringify([origin,context,machine,path]);
    const saved = cache.get(key);
    if (saved && saved.expires > Date.now()) return saved.result;
    let id: string;
    try { id = send(origin,machine,path); }
    catch { return Promise.resolve(undefined); }
    const result = new Promise<Answer>(resolve => {
      function finish(value:Answer) {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(value);
      }
      const timer = setTimeout(() => finish(undefined), 8000);
      waiting.set(id,(from,raw) => {
        if (origin !== from || (from === "relay" && raw.sourceMachineId !== machine)) return;
        const parsed = FsStatResult.safeParse(raw);
        if (!parsed.success || parsed.data.machineId !== machine) return;
        // Windows fs.stat returns the resolved path with native separators.
        const returned = /^[A-Za-z]:\//.test(path) ? parsed.data.path.replace(/\\/g,"/") : parsed.data.path;
        if (returned !== path) return;
        const {stat,error,errorDetail} = parsed.data;
        finish(stat && !error && !errorDetail ? !stat.isDir : undefined);
      });
    });
    cache.delete(key);
    if (cache.size >= 512) cache.delete(cache.keys().next().value!);
    cache.set(key,{expires:Date.now()+15000,result});
    return result;
  }
  return {check,receive(origin:Origin,raw:Record<string,unknown>) {
    if (typeof raw.requestId === "string") waiting.get(raw.requestId)?.(origin,raw);
  }};
}
