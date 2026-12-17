import { signal } from "nsh";
import type { RelayFleetClient } from "kax-native";
import type { RedeemableRole, WorkspaceInvitationInfo, WorkspaceInviteLinkInfo,
  WorkspaceInviteResponse, WorkspaceJoinRequestInfo } from "../../packages/protocol/src/relay";

type Write = {kind:"single";role:RedeemableRole}
  | {kind:"email";role:RedeemableRole;email:string}
  | {kind:"reusable";role:RedeemableRole;uses:number;days:number}
  | {kind:"revoke";link:string}
  | {kind:"approve"|"deny";user:string};

export function workspaceInvites(client:Pick<RelayFleetClient,"workspaceInvite"|"relayUserId"|"relayUrl">,
  id:string, allowed:()=>boolean) {
  const user = client.relayUserId;
  const url = client.relayUrl;
  const invite = signal<WorkspaceInviteResponse | null>(null);
  const links = signal<WorkspaceInviteLinkInfo[]>([]);
  const pending = signal<WorkspaceInvitationInfo[]>([]);
  const requests = signal<WorkspaceJoinRequestInfo[]>([]);
  const error = signal("");
  const failing = signal<Write["kind"] | null>(null);
  const loadError = signal("");
  let generation = 0;
  const busy = signal(false);
  let closed = false;
  const live = () => !closed && allowed() && !!user && !!url && client.relayUserId===user && client.relayUrl===url;
  const call = (action: Write | {kind:"links"|"pending"|"requests"}) =>
    client.workspaceInvite(id,JSON.stringify(action),url!,user!);

  // Older servers may lack any one of the three lists. A late read must not
  // erase a newer local change (including revocation and request decisions).
  async function read<T extends {workspaceId:string;id:string}>(kind:"links"|"pending"|"requests",
    rows:{():T[];set:(next:T[])=>void}) {
    if (!live()) return;
    const before = rows();
    const ticket = generation;
    try {
      const list:T[] = JSON.parse(await call({kind}));
      if (!live() || generation!==ticket) return;
      if (!Array.isArray(list)) throw new Error("Invalid invitation list.");
      const incoming = list.filter(item=>item?.workspaceId===id);
      if (rows()===before) rows.set(incoming);
      else {
        // A mutation landed during the read. Preserve changed rows, omit
        // locally decided requests, and still show previously unseen items.
        const seen = new Set([...before,...rows()].map(item=>item.id));
        rows.set([...rows(),...incoming.filter(item=>!seen.has(item.id))]);
      }
    } catch (err) {
      if (live() && generation===ticket && !/\(HTTP (404|405|501)\)/.test(String(err))) {
        loadError.set("Some invitations or join requests could not be loaded.");
      }
    }
  }
  function load() {
    generation++;
    loadError.set("");
    void read("links",links);
    void read("pending",pending);
    void read("requests",requests);
  }
  async function write(action:Write) {
    if (!live() || busy()) return false;
    busy.set(true);
    error.set("");
    failing.set(action.kind);
    try {
      const raw = await call(action);
      if (!live()) return false;
      if (action.kind==="revoke") {
        links.update(prev=>prev.map(item=>item.id===action.link ? {...item,revokedAt:new Date().toISOString()} : item));
      } else if ("user" in action) {
        requests.update(prev=>prev.filter(row=>row.userId!==action.user));
      } else {
        const result = JSON.parse(raw);
        if (result.workspaceId!==id || result.role!==action.role ||
            (action.kind==="email" ? !result.id : !result.code)) throw new Error("Invalid workspace invitation.");
        if (action.kind==="single") invite.set(result);
        if (action.kind==="email") {
          pending.update(prev=>[result,...prev.filter(i=>i.id!==result.id)]);
          return result as WorkspaceInvitationInfo;
        }
        if (action.kind==="reusable") links.update(prev=>[result,...prev.filter(i=>i.id!==result.id)]);
      }
      return true;
    } catch (err) {
      if (live()) error.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      busy.set(false);
    }
  }
  function close() {
    closed=true;
    invite.set(null);
    links.set([]);
    pending.set([]);
    requests.set([]);
  }
  return {invite,links,pending,requests,url,load,write,busy,error,failing,loadError,close,live};
}
