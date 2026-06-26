import type { FastifyReply, FastifyRequest } from "fastify";
import type { Principal, RelayAuth } from "./auth.js";

const UNAUTHORIZED = { error: "unauthorized" } as const;

export function sendUnauthorized(reply: FastifyReply) {
  return reply.code(401).send(UNAUTHORIZED);
}

export async function readBearerPrincipal(request: FastifyRequest, auth: RelayAuth): Promise<Principal | null> {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return null;
  }

  const token = header.slice("Bearer ".length).trim();
  if (token.length === 0) {
    return null;
  }

  return auth.checkToken(token);
}

export async function readUserPrincipal(request: FastifyRequest, auth: RelayAuth): Promise<Principal | null> {
  const principal = await readBearerPrincipal(request, auth);
  return principal?.kind === "user" ? principal : null;
}
