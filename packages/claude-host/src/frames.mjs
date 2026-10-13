/**
 * The frame vocabulary the Claude host and `cadred` exchange.
 *
 * # Why this is `cadre_plugin_ipc`'s framing and not JSON lines
 *
 * The Rust side already owns a bounded, length-prefixed frame with a tested reader
 * (`crates/cadre-plugin-ipc/`), and a second framing for a second child process would be a second
 * set of bounds to get right. So the bytes on the wire are the same:
 *
 * ```text
 * u32 BE json_len | u32 BE blob_len | json bytes | blob bytes
 * ```
 *
 * The head is JSON; the blob is unused by this protocol today and is always empty. It is kept in
 * the frame rather than dropped because the *reader* on the other side is shared, and a head-only
 * frame would be a different frame.
 *
 * # One session per host process
 *
 * The host drives exactly one SDK `query()`. That is not a limitation of the SDK — it is what the
 * Rust side needs: `AgentAdapter::start` hands back one `AgentSession` and one `Events` stream, and
 * a process that *is* the session is the shape that cannot leak one session's frames into
 * another's. The supervisor kills and respawns per session, which it already does for plugin
 * services.
 *
 * # Every message is relayed verbatim
 *
 * `host/event` carries the SDK's own message object **unmodified**. The SDK's output is the
 * `claude` CLI's stream-json — the same vocabulary `normalize_claude(&Value)` in
 * `crates/cadre-adapter/src/claude/normalize.rs` already parses — so the host does not model it,
 * does not rename a field, and does not drop one it does not recognise. A shape the Rust side has
 * never seen passes through and is ignored there, which is what keeps a vendor change from becoming
 * a host crash.
 */

/** The largest head this side will send or accept, matching `cadre_plugin_ipc::MAX_JSON_BYTES`. */
export const MAX_JSON_BYTES = 8 * 1024 * 1024;

/** The largest blob, matching `cadre_plugin_ipc::MAX_BLOB_BYTES`. Unused today; see the header. */
export const MAX_BLOB_BYTES = 24 * 1024 * 1024;

/**
 * The methods `cadred` calls. Each is a JSON-RPC request, so a caller can await it and read the
 * refusal.
 *
 * # Why JSON-RPC, when this is a private protocol between two of our own processes
 *
 * Because the Rust side already owns a **tested** request/response correlation layer
 * (`crates/cadre-adapter/src/jsonrpc/`, which the Codex driver uses) and the plan's whole
 * "this is one day" argument rests on reusing it: pending-request lifetime, cancellation on drop,
 * and what happens to waiters when a transport ends are the parts that are easy to get wrong and
 * they are already written. A bespoke `{id, op}` shape would have meant writing a second one — the
 * exact bug class this design is meant to avoid.
 *
 * The mapping is direct and is why the shapes below are what they are:
 *
 * | here | Rust |
 * |---|---|
 * | a request (`start`, `input`, `control`, `close`) | `JsonRpcClient::request` |
 * | a notification (`event`, `closed`) | `ClientHandlers::on_notification` |
 * | a server request (`permission`) | `ClientHandlers::on_server_request` → `respond` |
 */
export const METHOD = {
  /** Open the session. The only method that may arrive first, and it may arrive only once. */
  START: "start",
  /** A user turn. `text` is sent as-is; the host never rewrites a prompt. */
  INPUT: "input",
  /** `setModel` / `interrupt` / `setPermissionMode` / `setEffort`, forwarded to the `Query` object. */
  CONTROL: "control",
  /** End the session and exit. */
  CLOSE: "close",
  /**
   * A notification: one SDK message, verbatim. See the header on why nothing is modelled here.
   *
   * A notification rather than a request because there is nothing to answer — the daemon's reply
   * would be a round trip per token of assistant output.
   */
  EVENT: "event",
  /** A notification: the session ended, for a reason worth reporting. Always last. */
  CLOSED: "closed",
  /**
   * A **server request**: the CLI is blocked on an approval, and the daemon answers it.
   *
   * This is the one inbound shape the host suspends on. It is a JSON-RPC request (not a
   * notification) precisely so the answer travels back on its own id, which is what lets the
   * decision arrive minutes later from another machine without the host holding a timer.
   */
  PERMISSION: "permission",
};

/** A JSON-RPC request head. `id` correlates the reply. */
export function request(id, method, params) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

/** A JSON-RPC notification: no `id`, so nothing is awaited. */
export function notification(method, params) {
  return { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
}

/** A successful reply to an inbound request. */
export function result(id, value) {
  return { jsonrpc: "2.0", id, result: value ?? {} };
}

/** A refused reply. `message` is the sentence a person reads; never a stack trace. */
export function error(id, message) {
  return { jsonrpc: "2.0", id, error: { code: -32000, message } };
}

/** Encode one frame. `blob` is always empty here; the parameter exists for the shared reader. */
export function encodeFrame(head, blob = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(head), "utf8");
  if (json.length > MAX_JSON_BYTES) {
    throw new Error(`frame head is ${json.length} bytes, over the ${MAX_JSON_BYTES} ceiling`);
  }
  if (blob.length > MAX_BLOB_BYTES) {
    throw new Error(`frame payload is ${blob.length} bytes, over the ${MAX_BLOB_BYTES} ceiling`);
  }
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(json.length, 0);
  header.writeUInt32BE(blob.length, 4);
  return Buffer.concat([header, json, blob]);
}

/** Write one frame to a stream, in one `write` so two sends cannot interleave. */
export function writeFrame(stream, head, blob = Buffer.alloc(0)) {
  stream.write(encodeFrame(head, blob));
}

/**
 * A reader that turns a byte stream into frames.
 *
 * **Bounds before allocation**, which is the whole reason the shared Rust reader checks its prefix
 * rather than trusting it: a length read from a pipe is a number another process chose, so a frame
 * that exceeds a ceiling is a hard error that ends the connection, never a large allocation. A peer
 * that sent one is not a peer to keep talking to.
 */
export class FrameReader {
  #buffer = Buffer.alloc(0);

  /**
   * Feed bytes and take whole frames.
   *
   * @returns `{ head, blob }` per complete frame. Throws on a frame that breaks a ceiling — the
   *   caller ends the connection rather than skipping it.
   */
  push(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const frames = [];
    for (;;) {
      if (this.#buffer.length < 8) break;
      const jsonLen = this.#buffer.readUInt32BE(0);
      const blobLen = this.#buffer.readUInt32BE(4);
      if (jsonLen > MAX_JSON_BYTES) {
        throw new Error(`frame head is ${jsonLen} bytes, over the ${MAX_JSON_BYTES} ceiling`);
      }
      if (blobLen > MAX_BLOB_BYTES) {
        throw new Error(`frame payload is ${blobLen} bytes, over the ${MAX_BLOB_BYTES} ceiling`);
      }
      const total = 8 + jsonLen + blobLen;
      if (this.#buffer.length < total) break;
      const head = JSON.parse(this.#buffer.subarray(8, 8 + jsonLen).toString("utf8"));
      const blob = this.#buffer.subarray(8 + jsonLen, total);
      this.#buffer = this.#buffer.subarray(total);
      frames.push({ head, blob });
    }
    return frames;
  }
}
