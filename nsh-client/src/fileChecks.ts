import { signal } from "nsh";
import type { VcsStatusResult } from "../../packages/protocol/src/vcs";
import { FsRootsResult, FsStatResult } from "../../packages/protocol/src/fs";

type Origin = "local" | "relay";
type Answer = boolean | undefined;

// A scoped fs.roots "home" is just the first grant. Never use it for ~/.
export function machineHomes(read:(origin:Origin,machine:string)=>Promise<string>) {
  const saved=new Map<string,{expires:number;answer:Promise<string|undefined>}>();
  return (origin:Origin,context:string,machine:string)=>{
    const key=JSON.stringify([origin,context,machine]);
    const prior=saved.get(key);
    if(prior && prior.expires>Date.now()) return prior.answer;
    async function resolve() {
      try {
        const roots=FsRootsResult.parse(JSON.parse(await read(origin,machine)));
        if(roots.machineId!==machine || roots.error || roots.errorDetail) return;
        if(roots.scoped) {
          entry.expires=Date.now()+300000;
          return;
        }
        if(roots.separator==="/" ? /^\/(?![\\/])/.test(roots.home) :
          roots.separator==="\\" && /^[a-z]:[\\/](?![\\/])/i.test(roots.home)) return roots.home;
      } catch { /* Retry unanswered roots with the missing file probes. */ }
      return undefined;
    }
    const answer=resolve();
    const entry={answer,expires:Date.now()+15000};
    if(saved.size>=64) saved.delete(saved.keys().next().value!);
    saved.set(key,entry);
    void answer.then(home=>{if(home) entry.expires=Date.now()+300000;});
    return answer;
  };
}

/** Share probes across transcript rows, never between connections or accounts. */
export function fileChecks(send: (origin:Origin,machine:string,path:string) => string) {
  const waiting = new Map<string,(origin:Origin,raw:Record<string,unknown>)=>void>();
  const queued:(()=>void)[]=[];
  const limit=8;
  const cache = new Map<string,{expires:number;result:Promise<Answer>}>();
  function check(origin:Origin,context:string,machine:string,path:string,current:()=>boolean=()=>true):Promise<Answer> {
    const key = JSON.stringify([origin,context,machine,path]);
    const saved = cache.get(key);
    if (saved && saved.expires > Date.now()) return saved.result;
    if(!current()) return Promise.resolve(undefined);
    if(waiting.size>=limit) {
      return new Promise(resolve=>queued.push(()=>{
        resolve(check(origin,context,machine,path,current));
      }));
    }
    let id: string;
    try { id = send(origin,machine,path); }
    catch { return Promise.resolve(undefined); }
    const result = new Promise<Answer>(resolve => {
      function finish(value:Answer) {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(value);
        while(waiting.size<limit && queued.length) queued.shift()!();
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
        const unavailable=errorDetail?.denied || ["ENOENT","ENOTDIR","EACCES","EPERM"].includes(errorDetail?.code??"");
        finish(unavailable ? false : stat && !error && !errorDetail ? !stat.isDir : undefined);
      });
    });
    cache.delete(key);
    if (cache.size >= 512) cache.delete(cache.keys().next().value!);
    const entry={expires:Date.now()+15000,result};
    cache.set(key,entry);
    void result.then(found=>{if(found) entry.expires=Date.now()+300000;});
    return result;
  }
  return {check,receive(origin:Origin,raw:Record<string,unknown>) {
    if (typeof raw.requestId === "string") waiting.get(raw.requestId)?.(origin,raw);
  }};
}

/** One VCS status read per touched checkout, shared by all mounted turns.
 * Unknown paths stay visible. As in Tauri, refresh on the next render after 30s. */
export function ignoredPaths(read:(origin:Origin,machine:string,root:string)=>Promise<string>) {
  const cache=new Map<string,{expires:number;paths:ReturnType<typeof signal<string[]>>}>();
  return (origin:Origin,scope:string,machine:string,root:string)=>{
    const key=JSON.stringify([origin,scope,machine,root]);
    const prior=cache.get(key);
    if (prior && prior.expires>Date.now()) return prior.paths();
    const item={expires:Infinity,paths:prior?.paths ?? signal<string[]>([])};
    // Bound retained directory lists without evicting other mounted turns
    // mid-request. An expired entry will be read again on the next render.
    if (cache.size>=64) {
      const now=Date.now();
      for(const [id,held] of cache) if(held.expires<=now) cache.delete(id);
    }
    cache.set(key,item);
    async function refresh() {
      try {
        const result=JSON.parse(await read(origin,machine,root)) as VcsStatusResult;
        if (result.root===root && result.available && !result.error)
          return result.files.filter(f=>f.status==="ignored").map(f=>f.path.replaceAll("\\","/"));
      } catch { /* Unsupported checkouts cannot tell us what to fold. */ }
      return [];
    }
    void refresh().then(paths=>{
      item.expires=Date.now()+30000;
      item.paths.set(paths);
    });
    return item.paths();
  };
}
