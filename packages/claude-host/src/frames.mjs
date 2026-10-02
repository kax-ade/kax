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
 * Requests from `cadred`.
 *
 * Every op is a request — it carries an `id` the host echoes on its reply — so a caller can await
 * it and read the refusal. Nothing here is fire-and-forget, which is what lets `start` report a
 * missing `claude` as a refusal rather than as silence.
 */
export const OP = {
  /** Open the session. The only op that may arrive first, and it may arrive only once. */
  START: "host/start",
  /** A user turn. `text` is sent as-is; the host never rewrites a prompt. */
  INPUT: "host/input",
  /** Settle a pending `host/permission`. */
  ANSWER: "host/answer",
  /** `setModel` / `interrupt` / `setPermissionMode`, forwarded to the `Query` object. */
  CONTROL: "host/control",
  /** End the session and exit. */
  CLOSE: "host/close",
};

/** Events from the host. `host/event` is the only one that repeats. */
export const EVENT = {
  /** One SDK message, verbatim. See the header on why nothing is modelled here. */
  MESSAGE: "host/event",
  /** The CLI is blocked on an approval. Answered with `host/answer`. */
  PERMISSION: "host/permission",
  /** The session ended, for a reason worth reporting. Always last. */
  CLOSED: "host/closed",
};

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
