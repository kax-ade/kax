import { PLUGIN_ASSET_CHUNK, PLUGIN_ASSET_MAX_BYTES } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import type { PluginAssetSource } from "../workbench/pluginAssets.js";
import { randomPluginToken } from "../workbench/pluginBridge.js";

/**
 * The engine-backed {@link PluginAssetSource}: one `machine.plugins.asset.read` per read, answered
 * by the daemon's `plugin.asset.chunk` frames (`crates/cadred/src/plugins/mod.rs`,
 * `answer_asset_read`) and reassembled here.
 *
 * The wire contract this leans on: every chunk carries the command's `requestId`, the machine it
 * came from, a 0-based `seq`, and `final` on the last one; an empty file is exactly one `seq 0 /
 * final` frame with no payload; a refusal -- an unknown plugin, a path the manifest does not name,
 * a transport with no binary path -- is the out-of-band `session.event` error on the `vcs` sentinel,
 * echoing the same `requestId`. Chunks may cross a relay out of order, so they are held by `seq` and
 * joined only once `final` has arrived and every index below it is present; a gap still open at the
 * deadline is reported as a torn stream rather than a slow one.
 */

/** The default deadline: generous, since a frame document is small and the link may not be. */
export const PLUGIN_ASSET_READ_TIMEOUT_MS = 60_000;

/** `engine.canReceiveBinary()` said no: chunks could never arrive, so the read is refused up front. */
export const PLUGIN_ASSET_NO_BINARY_MESSAGE = "this transport cannot carry plugin assets";

/** `engine.send` returned false: the command never left this page. */
export const PLUGIN_ASSET_NOT_SENT_MESSAGE = "the plugin asset request was not sent";

/**
 * The frames did not describe one whole file: a repeated `seq`, one past the index `final` named,
 * or a deadline reached with `final` seen and an index below it still missing.
 */
export const PLUGIN_ASSET_INCOMPLETE_MESSAGE = "incomplete asset";

/** The chunks ran past {@link PLUGIN_ASSET_MAX_BYTES}: refused at the frame that would overrun. */
export const PLUGIN_ASSET_TOO_LARGE_MESSAGE = "the plugin asset is larger than the daemon may stream";

export interface EnginePluginAssetSourceOptions {
  /** How long one read may take, end to end. Defaults to {@link PLUGIN_ASSET_READ_TIMEOUT_MS}. */
  timeoutMs?: number;
}

export function createEnginePluginAssetSource(
  engine: Engine,
  { timeoutMs = PLUGIN_ASSET_READ_TIMEOUT_MS }: EnginePluginAssetSourceOptions = {},
): PluginAssetSource {
  return {
    read(machineId, pluginId, path) {
      // Before the send, as the daemon itself refuses `no-binary-channel` before it opens the file:
      // a read whose answer cannot reach this page fails now, not at its deadline.
      if (!engine.canReceiveBinary()) return Promise.reject(new Error(PLUGIN_ASSET_NO_BINARY_MESSAGE));

      return new Promise<Uint8Array>((resolve, reject) => {
        const requestId = randomPluginToken();
        const chunks = new Map<number, Uint8Array>();
        let received = 0;
        /** The `seq` the `final` frame carried, once it has: the index the stream must reach. */
        let last: number | undefined;
        let settled = false;

        const finish = (outcome: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          offBinary();
          offEvent();
          chunks.clear();
          outcome();
        };
        const fail = (message: string): void => finish(() => reject(new Error(message)));

        const offBinary = engine.onBinary(({ header, payload }) => {
          if (header.type !== PLUGIN_ASSET_CHUNK || header.requestId !== requestId) return;
          // The daemon stamps the machine it answered for; a frame naming another machine reached
          // this page across a boundary it should not have crossed, and is not this read's.
          if (header.machineId !== machineId) return;
          const seq = header.seq ?? 0;
          // A repeat, or an index past the one `final` named: whatever this is, it is not a frame
          // of the stream the daemon described, and the bytes cannot be trusted.
          if (chunks.has(seq) || (last !== undefined && seq > last)) return fail(PLUGIN_ASSET_INCOMPLETE_MESSAGE);
          // Refused at the frame that would overrun, not after all of it sits in this page's heap.
          if (received + payload.byteLength > PLUGIN_ASSET_MAX_BYTES) return fail(PLUGIN_ASSET_TOO_LARGE_MESSAGE);
          chunks.set(seq, payload);
          received += payload.byteLength;
          if (header.final === true) last = seq;
          // Complete once `final` has named the last index and every index below it is here. A gap
          // at this instant is not yet a tear -- the missing frame may still be in flight behind the
          // one that overtook it -- so the read keeps waiting, and the deadline is what decides.
          if (last === undefined || chunks.size !== last + 1) return;
          const ordered: Uint8Array[] = [];
          for (let index = 0; index <= last; index += 1) ordered.push(chunks.get(index)!);
          finish(() => resolve(join(ordered, received)));
        });
        const offEvent = engine.onEvent((event) => {
          if (event.type !== "session.event" || event.requestId !== requestId || event.event.kind !== "error") return;
          const message = String((event.event.data as { message?: unknown } | undefined)?.message ?? "").trim();
          fail(message || `${pluginId}/${path} could not be read`);
        });
        // Past the deadline, a stream that saw `final` but never filled in below it is torn, not
        // slow -- the daemon sent nothing after `final` -- and is named as such.
        const timer = setTimeout(
          () => fail(last === undefined ? `reading ${pluginId}/${path} timed out` : PLUGIN_ASSET_INCOMPLETE_MESSAGE),
          timeoutMs,
        );

        if (!engine.send({ type: "machine.plugins.asset.read", machineId, pluginId, path, requestId })) {
          fail(PLUGIN_ASSET_NOT_SENT_MESSAGE);
        }
      });
    },
  };
}

/** One allocation, one pass; `total` is what the frames were already counted to add up to. */
function join(parts: readonly Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}
