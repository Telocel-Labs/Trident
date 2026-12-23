import { TridentError } from "./errors.js";

// Issue #1021: thin helpers that build base64-encoded XDR ScVal arguments
// for callContract, using @stellar/stellar-sdk's own ScVal encoder rather
// than reimplementing XDR. @stellar/stellar-sdk is an optional peer
// dependency — only the callers of these helpers need it installed, so
// it's lazily imported, matching subscribeToContract's existing
// require("graphql-ws") pattern for its own optional dependency.
async function loadStellarSdk(): Promise<typeof import("@stellar/stellar-sdk")> {
  try {
    return await import("@stellar/stellar-sdk");
  } catch (cause) {
    throw new TridentError(
      "INTERNAL",
      'The "scv" helpers require @stellar/stellar-sdk. Install it with: npm install @stellar/stellar-sdk',
      cause,
    );
  }
}

/** A native JS value representable as an i128/i256/u128/u256, matching @stellar/stellar-sdk's own accepted inputs. */
export type LargeIntInput = bigint | number | string;

export const scv = {
  async u32(value: number): Promise<string> {
    const { nativeToScVal } = await loadStellarSdk();
    return nativeToScVal(value, { type: "u32" }).toXDR("base64");
  },

  async i128(value: LargeIntInput): Promise<string> {
    const { nativeToScVal } = await loadStellarSdk();
    return nativeToScVal(value, { type: "i128" }).toXDR("base64");
  },

  /** Accepts a G... (account) or C... (contract) strkey address. */
  async address(value: string): Promise<string> {
    const { nativeToScVal, Address } = await loadStellarSdk();
    return nativeToScVal(new Address(value), { type: "address" }).toXDR("base64");
  },

  async symbol(value: string): Promise<string> {
    const { nativeToScVal } = await loadStellarSdk();
    return nativeToScVal(value, { type: "symbol" }).toXDR("base64");
  },

  async string(value: string): Promise<string> {
    const { nativeToScVal } = await loadStellarSdk();
    return nativeToScVal(value, { type: "string" }).toXDR("base64");
  },

  async bytes(value: Uint8Array): Promise<string> {
    const { nativeToScVal } = await loadStellarSdk();
    return nativeToScVal(value, { type: "bytes" }).toXDR("base64");
  },

  /** `items` are base64-encoded ScVal strings, e.g. from other `scv.*` helpers. */
  async vec(items: string[]): Promise<string> {
    const { xdr } = await loadStellarSdk();
    const decoded = items.map((b64) => xdr.ScVal.fromXDR(b64, "base64"));
    return xdr.ScVal.scvVec(decoded).toXDR("base64");
  },

  /** `entries` are `[key, value]` pairs of base64-encoded ScVal strings. */
  async map(entries: Array<[string, string]>): Promise<string> {
    const { xdr } = await loadStellarSdk();
    const decoded = entries.map(
      ([k, v]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.fromXDR(k, "base64"),
          val: xdr.ScVal.fromXDR(v, "base64"),
        }),
    );
    return xdr.ScVal.scvMap(decoded).toXDR("base64");
  },
};
