import { createServer } from "node:net";
import { fixtureArgs } from "./args.mjs";

/** Binds the port and says nothing: P1 succeeds, P2 fails, so the answer is `port-in-use` (§7.7). */
const { port } = fixtureArgs();
const server = createServer(() => {});
server.listen(port, "127.0.0.1");
// Nothing else: no handshake, no reply, no exit.
