/**
 * Lightweight CryptoJS-compatible shim for Postman pre-request / post-response
 * scripts, backed by NSH/LLRT's native `crypto` module (`createHash`,
 * `createHmac`, `randomBytes`) with a pure-JS RFC 1321 MD5 fallback in case
 * the runtime omits `"md5"` from `createHash`.
 */

import * as nodeCrypto from "crypto";

// ---------------------------------------------------------------------------
// UTF-8 / Hex / Base64 / Latin1 Byte Helpers
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `0${clean}` : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) {
    const parsed = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    out[i] = Number.isNaN(parsed) ? 0 : parsed;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i) & 0xff;
  }
  return out;
}

function latin1ToBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function bytesToLatin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure-JS RFC 1321 MD5 & RFC 2104 HMAC-MD5 (Fallback if native MD5 unavailable)
// ---------------------------------------------------------------------------

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

function md5Bytes(input: Uint8Array): Uint8Array {
  const len = input.length;
  const bitLen = len * 8;
  const paddedLen = (((len + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(input, 0);
  buf[len] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const m = new Uint32Array(16);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      m[j] = view.getUint32(offset + j * 4, true);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f = 0;
      let g = 0;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + MD5_K[i] + m[g]) >>> 0;
      const s = MD5_SHIFTS[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      b = (b + rot) >>> 0;
      a = temp;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

function hmacMd5Bytes(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const k = new Uint8Array(blockSize);
  if (key.length > blockSize) {
    k.set(md5Bytes(key), 0);
  } else {
    k.set(key, 0);
  }
  const oPad = new Uint8Array(blockSize + 16);
  const iPad = new Uint8Array(blockSize + message.length);
  for (let i = 0; i < blockSize; i++) {
    oPad[i] = k[i] ^ 0x5c;
    iPad[i] = k[i] ^ 0x36;
  }
  iPad.set(message, blockSize);
  const inner = md5Bytes(iPad);
  oPad.set(inner, blockSize);
  return md5Bytes(oPad);
}

// ---------------------------------------------------------------------------
// CryptoJS WordArray & Encoders
// ---------------------------------------------------------------------------

export interface CryptoEncoder {
  parse(str: string): WordArray;
  stringify(wordArray: WordArray): string;
}

export class WordArray {
  public readonly bytes: Uint8Array;
  public readonly sigBytes: number;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.sigBytes = bytes.byteLength;
  }

  toString(encoder: CryptoEncoder = enc.Hex): string {
    return encoder.stringify(this);
  }

  concat(other: WordArray): WordArray {
    const combined = new Uint8Array(this.bytes.length + other.bytes.length);
    combined.set(this.bytes, 0);
    combined.set(other.bytes, this.bytes.length);
    return new WordArray(combined);
  }

  static random(nBytes: number): WordArray {
    const size = Math.max(0, Math.floor(nBytes));
    try {
      const buf = nodeCrypto.randomBytes(size);
      return new WordArray(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice());
    } catch {
      const arr = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        arr[i] = Math.floor(Math.random() * 256);
      }
      return new WordArray(arr);
    }
  }
}

export const enc = {
  Utf8: {
    parse: (str: string) => new WordArray(textEncoder.encode(String(str))),
    stringify: (wa: WordArray) => textDecoder.decode(wa.bytes),
  } satisfies CryptoEncoder,
  Hex: {
    parse: (str: string) => new WordArray(hexToBytes(String(str))),
    stringify: (wa: WordArray) => bytesToHex(wa.bytes),
  } satisfies CryptoEncoder,
  Base64: {
    parse: (str: string) => new WordArray(base64ToBytes(String(str))),
    stringify: (wa: WordArray) => bytesToBase64(wa.bytes),
  } satisfies CryptoEncoder,
  Latin1: {
    parse: (str: string) => new WordArray(latin1ToBytes(String(str))),
    stringify: (wa: WordArray) => bytesToLatin1(wa.bytes),
  } satisfies CryptoEncoder,
};

function toBytes(input: unknown): Uint8Array {
  if (input instanceof WordArray) return input.bytes;
  if (input instanceof Uint8Array) return input;
  return textEncoder.encode(String(input ?? ""));
}

function digestWithFallback(alg: "md5" | "sha1" | "sha256" | "sha384" | "sha512", data: unknown): WordArray {
  const bytes = toBytes(data);
  if (alg === "md5") {
    return new WordArray(md5Bytes(bytes));
  }
  const hash = nodeCrypto.createHash(alg);
  hash.update(bytes);
  const hex = hash.digest("hex");
  return new WordArray(hexToBytes(hex));
}

function hmacWithFallback(
  alg: "md5" | "sha1" | "sha256" | "sha384" | "sha512",
  message: unknown,
  key: unknown,
): WordArray {
  const msgBytes = toBytes(message);
  const keyBytes = toBytes(key);
  if (alg === "md5") {
    return new WordArray(hmacMd5Bytes(keyBytes, msgBytes));
  }
  const h = nodeCrypto.createHmac(alg, keyBytes);
  h.update(msgBytes);
  const hex = h.digest("hex");
  return new WordArray(hexToBytes(hex));
}

export const CryptoJS = {
  enc,
  lib: {
    WordArray,
  },
  MD5: (message: unknown) => digestWithFallback("md5", message),
  SHA1: (message: unknown) => digestWithFallback("sha1", message),
  SHA256: (message: unknown) => digestWithFallback("sha256", message),
  SHA384: (message: unknown) => digestWithFallback("sha384", message),
  SHA512: (message: unknown) => digestWithFallback("sha512", message),
  HmacMD5: (message: unknown, key: unknown) => hmacWithFallback("md5", message, key),
  HmacSHA1: (message: unknown, key: unknown) => hmacWithFallback("sha1", message, key),
  HmacSHA256: (message: unknown, key: unknown) => hmacWithFallback("sha256", message, key),
  HmacSHA384: (message: unknown, key: unknown) => hmacWithFallback("sha384", message, key),
  HmacSHA512: (message: unknown, key: unknown) => hmacWithFallback("sha512", message, key),
};
