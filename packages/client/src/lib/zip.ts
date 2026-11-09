/**
 * A zip archive of files stored as they are — no compression — which is all an export of
 * already-compressed images and one JSON document needs, and small enough to carry rather than take
 * a dependency for. The format is APPNOTE 6.3.x: a local header and the bytes for each file, then a
 * central directory, then its end record. No zip64, so a file or the whole archive is held under
 * 4 GiB and 65,535 entries, far past anything an archive's 32 MB portable transcript can produce.
 */

export interface ZipEntry {
  /** Forward slashes, no leading slash: `images/<sha>.png`. */
  path: string;
  bytes: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3), as zip records it. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The most entries a zip without zip64 can count: its directory counts are 16-bit. */
export const ZIP_MAX_ENTRIES = 0xffff;
/** The most bytes it can address: its sizes and offsets are 32-bit. */
export const ZIP_MAX_BYTES = 0xffffffff;

/**
 * Store `entries` in one zip, in the order given.
 *
 * @throws {RangeError} past {@link ZIP_MAX_ENTRIES} entries or {@link ZIP_MAX_BYTES} bytes, rather
 * than write counts or offsets that have silently wrapped.
 */
export function storeZip(entries: readonly ZipEntry[]): Uint8Array {
  if (entries.length > ZIP_MAX_ENTRIES) {
    throw new RangeError(`a zip holds at most ${ZIP_MAX_ENTRIES} files without zip64; this one has ${entries.length}`);
  }
  const total = entries.reduce((n, entry) => n + 76 + 2 * entry.path.length * 3 + entry.bytes.byteLength, 22);
  if (total > ZIP_MAX_BYTES) {
    throw new RangeError("a zip of this size needs zip64, which this writer does not produce");
  }
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const crc = crc32(entry.bytes);
    const size = entry.bytes.byteLength;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header signature
    local.setUint16(4, 20, true); // version needed: 2.0
    local.setUint16(6, 0x0800, true); // flags: names are UTF-8
    local.setUint16(8, 0, true); // method: stored
    local.setUint16(10, 0, true); // time
    local.setUint16(12, 0x21, true); // date: 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true); // compressed size
    local.setUint32(22, size, true); // uncompressed size
    local.setUint16(26, name.byteLength, true);
    local.setUint16(28, 0, true); // extra field length
    locals.push(new Uint8Array(local.buffer), name, entry.bytes);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true); // central directory signature
    central.setUint16(4, 20, true); // version made by
    central.setUint16(6, 20, true); // version needed
    central.setUint16(8, 0x0800, true);
    central.setUint16(10, 0, true);
    central.setUint16(12, 0, true);
    central.setUint16(14, 0x21, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, size, true);
    central.setUint32(24, size, true);
    central.setUint16(28, name.byteLength, true);
    // extra, comment, disk number, internal attributes, external attributes: all zero.
    central.setUint32(42, offset, true); // where the local header is
    centrals.push(new Uint8Array(central.buffer), name);

    offset += 30 + name.byteLength + size;
  }
  const directorySize = centrals.reduce((n, part) => n + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); // end of central directory signature
  end.setUint16(8, entries.length, true); // entries on this disk
  end.setUint16(10, entries.length, true); // entries in total
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true); // where the directory starts

  const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
