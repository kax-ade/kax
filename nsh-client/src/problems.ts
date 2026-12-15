import { signal, untracked } from "nsh";
import { redactDiagnostics } from "../../packages/client/src/diagnostics/bundle";

export function createProblems() {
  type Problem={what:string;detail:string;retry?:()=>void};
  const items=signal<Problem[]>([]);
  const without=(what:string)=>untracked(items).filter(p=>p.what!==what);
  function clear(what:string) {
    if (untracked(items).some(p=>p.what===what)) items.set(without(what));
  }
  function report(what:string,error:unknown,retry?:()=>void) {
    const detail=redactDiagnostics(error instanceof Error?error.message||error.name:String(error));
    items.set([...without(what),{what,detail,retry}]);
  }
  return {items,report,clear};
}
