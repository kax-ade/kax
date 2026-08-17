/**
 * GOLDEN VECTORS — FROZEN. Generated once by `./regenerate.ts`; do not hand-edit.
 *
 * These vectors pin the exact on-disk / on-the-wire byte format produced by
 * `@cadre/crypto`. Encrypted transcript archives, `ArchiveKeyWrap` rows,
 * `User.recoveryCodeWrap`, and guardian/org Shamir shares are already
 * persisted in that format (see
 * `docs/superpowers/specs/2026-06-26-transcript-archival-design.md`), so a
 * change to these bytes is a change to data other people already hold.
 *
 * IF A VECTOR TEST FAILS, REGENERATING IS NOT THE FIX. Exactly one of these is
 * true, and you have to decide which before touching this file:
 *
 *   1. The implementation (or a dependency bump) changed behaviour by accident.
 *      That is a bug — every archive written before the change is now
 *      unreadable and every recovery code is now invalid. Fix the code, not the
 *      vectors.
 *   2. The format was revised on purpose. Then this file changes *as part of*
 *      that revision, together with a format version discriminator, a
 *      dual-read path, and a migration for data already on disk
 *      (`2026-08-06-rust-engine-port-evaluation.md` §4.3.2). Regenerate
 *      deliberately with `pnpm --filter @cadre/crypto vectors:regenerate` and
 *      justify the diff in the commit message.
 *
 * A second implementation of this format (e.g. the Rust engine evaluated in
 * `2026-08-06-rust-engine-port-evaluation.md` §4.3) must reproduce every value
 * below, in both directions.
 */
import type { GoldenVectors } from "./types.js";

export const GOLDEN_VECTORS: GoldenVectors = {
  "meta": {
    "fixtureVersion": 2,
    "generator": "packages/crypto/src/vectors/regenerate.ts",
    "recordedAgainst": {
      "tweetnacl": "1.0.3",
      "ed2curve": "0.3.0",
      "hash-wasm": "4.12.0",
      "shamir-secret-sharing": "0.0.4"
    },
    "freezePolicy": "Frozen. A failing vector means the implementation changed behaviour (a bug: existing archives become unreadable and recovery codes invalid) or the format was revised on purpose (which requires a version discriminator, dual-read, and a migration for data already on disk). Regenerating is not the fix."
  },
  "base64": [
    {
      "label": "empty",
      "inputHex": "",
      "b64": ""
    },
    {
      "label": "single 0x00",
      "inputHex": "00",
      "b64": "AA=="
    },
    {
      "label": "single 0xff",
      "inputHex": "ff",
      "b64": "/w=="
    },
    {
      "label": "two bytes (one '=' of padding)",
      "inputHex": "00ff",
      "b64": "AP8="
    },
    {
      "label": "three bytes (no padding)",
      "inputHex": "007fff",
      "b64": "AH//"
    },
    {
      "label": "four bytes (two '=' of padding)",
      "inputHex": "deadbeef",
      "b64": "3q2+7w=="
    },
    {
      "label": "latin1 boundary 0x7f/0x80",
      "inputHex": "7f8081ff",
      "b64": "f4CB/w=="
    },
    {
      "label": "base64url-hostile bytes (produce '+' and '/')",
      "inputHex": "fbffbf00",
      "b64": "+/+/AA=="
    },
    {
      "label": "utf8 of a multibyte string",
      "inputHex": "68c3a96c6c6f20e29ca800",
      "b64": "aMOpbGxvIOKcqAA="
    },
    {
      "label": "full byte range 0x00..0xff",
      "inputHex": "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fafbfcfdfeff",
      "b64": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+P0BBQkNERUZHSElKS0xNTk9QUVJTVFVWV1hZWltcXV5fYGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn+AgYKDhIWGh4iJiouMjY6PkJGSk5SVlpeYmZqbnJ2en6ChoqOkpaanqKmqq6ytrq+wsbKztLW2t7i5uru8vb6/wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dbX2Nna29zd3t/g4eLj5OXm5+jp6uvs7e7v8PHy8/T19vf4+fr7/P3+/w=="
    }
  ],
  "ed25519": {
    "seedHex": "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    "publicKeyB64": "ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=",
    "secretKeyB64": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZA==",
    "messageUtf8": "{\"type\":\"machine.hello\",\"nonce\":\"cadre-golden-vector\"}",
    "messageB64": "eyJ0eXBlIjoibWFjaGluZS5oZWxsbyIsIm5vbmNlIjoiY2FkcmUtZ29sZGVuLXZlY3RvciJ9",
    "signatureB64": "HOukxghfUg2fWrDgJIHBkvF2gOoM4q3rnZe9RgownIruHEg3a70qKkWzF51MGhz0TQOpWqNrfaf/frhWnKH1Dg=="
  },
  "symmetricKey": {
    "prngHex": "909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
    "keyB64": "kJGSk5SVlpeYmZqbnJ2en6ChoqOkpaanqKmqq6ytrq8="
  },
  "convert": {
    "edPublicKeyB64": "ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=",
    "curvePublicKeyB64": "SjgH0GTQdxgcwHCYnnaJHSDcpVWVSNwsd8GlAnOIKzg=",
    "edSecretKeyB64": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZA==",
    "curveSecretKeyB64": "cHiPGgzqABomMdrl0F29BiAI1bMPULnim+sqeCIokEQ=",
    "seedOnlyB64": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=",
    "seedOnlyCurveSecretKeyB64": "cHiPGgzqABomMdrl0F29BiAI1bMPULnim+sqeCIokEQ=",
    "publicKeyCases": [
      {
        "label": "valid: the fixture ed25519 public key",
        "inputHex": "79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664",
        "outputB64": "SjgH0GTQdxgcwHCYnnaJHSDcpVWVSNwsd8GlAnOIKzg="
      },
      {
        "label": "valid: same key with the x sign bit flipped (u depends only on y)",
        "inputHex": "79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad0496e4",
        "outputB64": "SjgH0GTQdxgcwHCYnnaJHSDcpVWVSNwsd8GlAnOIKzg="
      },
      {
        "label": "all zero bytes (y = 0) — on the curve, but small order, so refused",
        "inputHex": "0000000000000000000000000000000000000000000000000000000000000000",
        "outputB64": null
      },
      {
        "label": "y = 2 — not on the curve",
        "inputHex": "0200000000000000000000000000000000000000000000000000000000000000",
        "outputB64": null
      },
      {
        "label": "all 0xff",
        "inputHex": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "outputB64": "P0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0s="
      },
      {
        "label": "y = 1 (identity) — small order: mapped to the all-zero key before it was refused",
        "inputHex": "0100000000000000000000000000000000000000000000000000000000000000",
        "outputB64": null
      },
      {
        "label": "31 bytes — short input is NOT length-checked by ed2curve",
        "inputHex": "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
        "outputB64": null
      }
    ]
  },
  "secretbox": {
    "keyB64": "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8=",
    "nonceB64": "sLGys7S1tre4ubq7vL2+v8DBwsPExcbH",
    "plaintextUtf8": "{\"type\":\"session.list\",\"note\":\"héllo ✨\"}",
    "ciphertextB64": "Q/XO0LtNcDUk4T/aDcech/AALxRAucCpAJe+ru/6iokkHf3rV1iHZdjhvsVhJ0vB/4WioimG5534LWs=",
    "tamper": {
      "flippedCiphertextB64": "QvXO0LtNcDUk4T/aDcech/AALxRAucCpAJe+ru/6iokkHf3rV1iHZdjhvsVhJ0vB/4WioimG5534LWs=",
      "truncatedCiphertextB64": "Q/XO0LtNcDU=",
      "wrongKeyB64": "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVpbXF1eX2A="
    }
  },
  "box": {
    "senderSeedHex": "2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40",
    "recipientSeedHex": "6162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f80",
    "senderEdPublicKeyB64": "5/FioQvsVZr+oZXk3OhLaVaNXSywlj60RsBoXisX8vA=",
    "senderCurvePublicKeyB64": "V3+u8AYN/QDAOScrxv58Qmic4W20e2/CqkHRmBn/qTY=",
    "senderCurveSecretKeyB64": "MBTPgNtexEk7lv6tTa8s3wfo70vgeBIXZrMYvy/Ux2M=",
    "recipientEdPublicKeyB64": "iC0Oo7KGTnpYfz5pjOpEWZmDEuZV4F+l6LURnYuqyM0=",
    "recipientCurvePublicKeyB64": "kjdZZ00a9DxSLojIyhEb6L0CmMwXB0KKjN49XVtODFo=",
    "recipientCurveSecretKeyB64": "OK78W9+e3uDVqcXBRBPsFEYWKwx+pC0lvjTmXaeZKmI=",
    "nonceB64": "0NHS09TV1tfY2drb3N3e3+Dh4uPk5ebn",
    "messageB64": "ERITFBUWFxgZGhscHR4fICEiIyQlJicoKSorLC0uLzA=",
    "ciphertextB64": "uoev6tPflEia1Y5NO/CGUMQ6+cjozUb83DrZFgdABgRVsfIzEQ/ZHefETtdRH2eG"
  },
  "argon2id": {
    "params": {
      "parallelism": 1,
      "iterations": 3,
      "memorySize": 65536,
      "hashLength": 32,
      "algorithm": "argon2id"
    },
    "code": "ABCD-EFGH-JKLM-NPQR",
    "passwordActuallyHashed": "ABCDEFGHJKLMNPQR",
    "saltB64": "MDEyMzQ1Njc4OTo7PD0+Pw==",
    "keyB64": "t7k/b/dTO2RXgOjyss/EHKchMvZ400fq/vvEjOEtUWE="
  },
  "recoveryCode": {
    "alphabet": "ABCDEFGHJKLMNPQRSTUVWXYZ23456789",
    "groups": 4,
    "groupLength": 4,
    "codeCases": [
      {
        "label": "PRNG bytes 0x00..0x0f (alphabet indices 0..15)",
        "prngHex": "000102030405060708090a0b0c0d0e0f",
        "code": "ABCD-EFGH-JKLM-NPQR"
      },
      {
        "label": "PRNG bytes 0xf0..0xff (alphabet indices 16..31 via the modulo)",
        "prngHex": "f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff",
        "code": "STUV-WXYZ-2345-6789"
      },
      {
        "label": "all 0xff (single repeated character)",
        "prngHex": "ffffffffffffffffffffffffffffffff",
        "code": "9999-9999-9999-9999"
      }
    ],
    "wrap": {
      "secretB64": "UFFSU1RVVldYWVpbXF1eX2BhYmNkZWZnaGlqa2xtbm8=",
      "code": "CADR-E234-GLDN-VECT",
      "prngHex": "707172737475767778797a7b7c7d7e7fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7",
      "salt": "cHFyc3R1dnd4eXp7fH1+fw==",
      "nonce": "oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3",
      "ciphertext": "hORNYJ7iqMyA2GGTKEaJ1RWCR5pFmkjpIpngWsIS3UlalsG9I34NI6t0vOta8ih2jjo1C74HfqnCNMYp"
    }
  },
  "shamir": {
    "note": "split() is randomised, so these shares are RECORDED, not re-derived: they stand in for guardian/org shares already sealed to devices. The assertion is that combine() still reconstructs the secret from them.",
    "secretB64": "wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dbX2Nna29zd3t8=",
    "shareLength": 33,
    "set2of3": {
      "threshold": 2,
      "total": 3,
      "sharesB64": [
        "wOB+YSBcxOCODJ3VeC2af8shqepBgbXGx4ntYmf/MIhN",
        "wBD2FSmih9Xz9WIp56KKZh2AmyMukb5Elx/2wIbgbXfI",
        "wB7/zWUtwxdnt8L45WZM7GZSlDAiV6xwZFEiY2GIbtcx"
      ]
    },
    "set3of5": {
      "threshold": 3,
      "total": 5,
      "sharesB64": [
        "QehMfD0B0uKWSUyg45UkihVYbb7bn48N+ECDy474F4TY",
        "jhfT2x2d2z4GYLJ7jXro+29d+qzby5TcoRXy5jjKQUwR",
        "PAsTv2XW21e+3XhhYdVlIyuvCN4IWoO+s/ku+otE8tSB",
        "LzGzsWRfhh/O9s/ffeZFrpqqSfFqT9Dxb7AR+/BpusQS",
        "CBJTjWe9rUHJnGKcthxibDVGQIHy7FUv92xb6VUiEpn4"
      ]
    }
  },
  "archive": {
    "note": "One session archive across two key epochs, laid out as the daemon writes it: chunk objects hold secretbox(b64(delta)) under the epoch's session key, and each epoch's ArchiveKeyWrap holds box(sessionKey -> owner UPK) from an ephemeral daemon key.",
    "owner": {
      "seedHex": "8182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0",
      "publicKeyB64": "AgvUJ0RrcjQk2A0srTUro982SdDvj6rgyn6yVEOUGyk=",
      "secretKeyB64": "gYKDhIWGh4iJiouMjY6PkJGSk5SVlpeYmZqbnJ2en6ACC9QnRGtyNCTYDSytNSuj3zZJ0O+PquDKfrJUQ5QbKQ=="
    },
    "epochs": [
      {
        "keyId": 0,
        "sessionKeyB64": "4OHi4+Tl5ufo6err7O3u7/Dx8vP09fb3+Pn6+/z9/v8=",
        "wrap": {
          "recipient": "owner",
          "senderSeedHex": "101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f",
          "senderPublicKey": "d3bocLkzVPKgskwj8qNsxOgOIjIYwbl5Jv3QGDlqK5s=",
          "nonce": "EhMUFRYXGBkaGxwdHh8gISIjJCUmJygp",
          "boxed": "tMnNNZKAFCPh/k0qjnU1CJvGu6ErWXBson1QennPXBVN9jJrN6bdT4767fQ7ymnv"
        },
        "chunks": [
          {
            "index": 0,
            "deltaUtf8": "{\"type\":\"user\",\"uuid\":\"11111111-1111-4111-8111-111111111111\",\"text\":\"hello\"}\n{\"type\":\"assistant\",\"uuid\":\"22222222-2222-4222-8222-222222222222\",\"text\":\"hi ✨\"}\n",
            "nonce": "FBUWFxgZGhscHR4fICEiIyQlJicoKSor",
            "ciphertext": "1N0f9RGaDLE6YiMOI6NmLVoC9yS63w6T/5upe6p6uYzT4xoEChIu14IqgpbK2MSN0UBUI54mhBLT2O75uAuiWDm7PdCkmbINsFMVzDif8zPzTI1WABqs2ixe+cO9Q8rnv9hXpSa2Q0jN4DJZttn1oL+DQnARIqnN+eq7H8l+RTauGbgjpxeTku1x7m0DcP2+p2JlpktSubuEzBSbB/vikiH1E2zekWmWS8vfVx8bCXFM7khwkEbdX8zhqfjb6adpz69sBsh9BuAUJrAOEgGOySbg9sO96vIz+Q+Y9mA1PZlGScOz8ThDuQ=="
          },
          {
            "index": 1,
            "deltaUtf8": "{\"type\":\"user\",\"uuid\":\"33333333-3333-4333-8333-333333333333\",\"text\":\"rotate now\"}\n",
            "nonce": "FRYXGBkaGxwdHh8gISIjJCUmJygpKiss",
            "ciphertext": "z/fcv7w9koz2UgjEqEagHQ8uVWcf2Pw2M0zp/ajlhgVPXNdKfGrj43SgqXFjQHKVfEtE0zXl26SGJWYOErlcAsSIZJOUA1c0biy/8qwNmFuwEW25wFYDgh3nE6Kl7add7kJxT7pmKnRYbhNc10NEy6eR5M/X5rifRBSCoB0or2Q="
          }
        ]
      },
      {
        "keyId": 1,
        "sessionKeyB64": "8PHy8/T19vf4+fr7/P3+/wABAgMEBQYHCAkKCwwNDg8=",
        "wrap": {
          "recipient": "owner",
          "senderSeedHex": "1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30",
          "senderPublicKey": "7VSln7GsOlEjk1E2KUG4aOhaYOPXskhdgogh3Hppwnk=",
          "nonce": "ExQVFhcYGRobHB0eHyAhIiMkJSYnKCkq",
          "boxed": "dPDcKSjp3ScCvEJfsCLZeeELn/8K++yyeBJAvpPFacib/fYVS2FLgC26vZk4b3vd"
        },
        "chunks": [
          {
            "index": 0,
            "deltaUtf8": "{\"type\":\"assistant\",\"uuid\":\"44444444-4444-4444-8444-444444444444\",\"text\":\"post-rotation\"}\n",
            "nonce": "FhcYGRobHB0eHyAhIiMkJSYnKCkqKywt",
            "ciphertext": "gbaMP/ADgW3wESNemq+q4e6rEY0hrgWSLp9aXwLxVonrz1rAeNmQgfI3jeEVpArHMkGr5ab/PjhtMUa6oE7fLSN6G/vfon+zxeIBvrh9fg0e+H0hWjmx5Q0M0R9RnlrY64jcIQWw493CaWjxgEnZ3RLpbsrHN23f1SIcgVP+tQuprnVOYx3r5A=="
          }
        ]
      }
    ],
    "expectedJsonl": "{\"type\":\"user\",\"uuid\":\"11111111-1111-4111-8111-111111111111\",\"text\":\"hello\"}\n{\"type\":\"assistant\",\"uuid\":\"22222222-2222-4222-8222-222222222222\",\"text\":\"hi ✨\"}\n{\"type\":\"user\",\"uuid\":\"33333333-3333-4333-8333-333333333333\",\"text\":\"rotate now\"}\n{\"type\":\"assistant\",\"uuid\":\"44444444-4444-4444-8444-444444444444\",\"text\":\"post-rotation\"}\n",
    "recoveryCodeWrap": {
      "code": "GLDN-VECT-CADR-E234",
      "salt": "BQYHCAkKCwwNDg8QERITFA==",
      "nonce": "RUZHSElKS0xNTk9QUVJTVFVWV1hZWltc",
      "ciphertext": "qFT5Eep3cCz4CySr76UBURSIK/SyXCdKFGp3ofF9wSnWDkRzlHrn1xMFxpYZ5XL82QE8XkqM0vIPmq8F5AIyv0srgISdV708NmTZoPw4S1AWl10+MB7ilhmqYLZ/Gbyyfm0m8HkegX8="
    }
  },
  "refusals": {
    "note": "Inputs both implementations must REFUSE (issue #144). Unlike every other section, these are not bytes that must keep decoding — they are bytes that must never be accepted, recorded here so the two implementations are pinned to one shared corpus instead of two suites that happen to assert the same thing.",
    "mismatchedSecretKey": {
      "label": "the ed25519 fixture's seed with the box recipient's public key spliced into sk[32..64]",
      "secretKeyB64": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyCILQ6jsoZOelh/PmmM6kRZmYMS5lXgX6XotRGdi6rIzQ==",
      "expectedPublicKeyB64": "ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=",
      "actualPublicKeyB64": "iC0Oo7KGTnpYfz5pjOpEWZmDEuZV4F+l6LURnYuqyM0="
    },
    "lowOrderCurvePublicKeys": [
      {
        "label": "u = 0 — order 2; the point ed2curve maps the ed25519 identity (y = 1) to",
        "keyB64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
      },
      {
        "label": "u = 1 — order 4; the point ed2curve maps y = 0 to",
        "keyB64": "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
      },
      {
        "label": "order 8, first of the pair",
        "keyB64": "4Ot6fDtBuK4WVuP68Z/EatoJjeucMrH9hmIFFl9JuAA="
      },
      {
        "label": "order 8, second of the pair",
        "keyB64": "X5yVvKNQjCSx0LFVnIPvWwREXMRYHI6G2CJO3dCfEVc="
      },
      {
        "label": "p - 1 — order 4, and not on the curve (it is a twist point)",
        "keyB64": "7P///////////////////////////////////////38="
      },
      {
        "label": "p — a non-canonical encoding of 0, so order 2",
        "keyB64": "7f///////////////////////////////////////38="
      },
      {
        "label": "p + 1 — a non-canonical encoding of 1, so order 4",
        "keyB64": "7v///////////////////////////////////////38="
      },
      {
        "label": "u = 0 — order 2; the point ed2curve maps the ed25519 identity (y = 1) to — with bit 255 set (masked on decode, same point)",
        "keyB64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA="
      },
      {
        "label": "u = 1 — order 4; the point ed2curve maps y = 0 to — with bit 255 set (masked on decode, same point)",
        "keyB64": "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA="
      },
      {
        "label": "order 8, first of the pair — with bit 255 set (masked on decode, same point)",
        "keyB64": "4Ot6fDtBuK4WVuP68Z/EatoJjeucMrH9hmIFFl9JuIA="
      },
      {
        "label": "order 8, second of the pair — with bit 255 set (masked on decode, same point)",
        "keyB64": "X5yVvKNQjCSx0LFVnIPvWwREXMRYHI6G2CJO3dCfEdc="
      },
      {
        "label": "p - 1 — order 4, and not on the curve (it is a twist point) — with bit 255 set (masked on decode, same point)",
        "keyB64": "7P////////////////////////////////////////8="
      },
      {
        "label": "p — a non-canonical encoding of 0, so order 2 — with bit 255 set (masked on decode, same point)",
        "keyB64": "7f////////////////////////////////////////8="
      },
      {
        "label": "p + 1 — a non-canonical encoding of 1, so order 4 — with bit 255 set (masked on decode, same point)",
        "keyB64": "7v////////////////////////////////////////8="
      }
    ]
  }
};
