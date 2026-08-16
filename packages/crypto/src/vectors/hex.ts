/**
 * Hex codecs used only by the golden-vector suite.
 *
 * Raw byte *inputs* in the vectors are recorded as hex on purpose: the base64
 * codecs are themselves under test (§4.3.1 category 7), so encoding the inputs
 * with them would make those vectors circular.
 */

/**
 * Parsed strictly, because `Number.parseInt(pair, 16)` reads a *prefix*: `"2g"` is 2, not `NaN`,
 * and `" 1"`, `"+1"` and `"0x…"` are all accepted too. A mistyped nibble in a vector input would
 * therefore be read as a different byte string and the suite would pin the wrong bytes, green —
 * which is precisely the failure the frozen vectors exist to prevent.
 */
const HEX_PAIR = /^[0-9a-fA-F]{2}$/;

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error(`odd-length hex string: ${hex.length}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const pair = hex.slice(i * 2, i * 2 + 2);
    if (!HEX_PAIR.test(pair)) throw new Error(`invalid hex at byte ${i}: ${JSON.stringify(pair)}`);
    out[i] = Number.parseInt(pair, 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}
