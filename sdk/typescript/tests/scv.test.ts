import { describe, expect, it } from "vitest";
import { nativeToScVal, Address, xdr } from "@stellar/stellar-sdk";
import { scv } from "../src/scv.js";

const CONTRACT_ID = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const ACCOUNT_ID = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

describe("scv helpers produce the same base64 as @stellar/stellar-sdk directly", () => {
  it("u32", async () => {
    expect(await scv.u32(42)).toBe(nativeToScVal(42, { type: "u32" }).toXDR("base64"));
  });

  it("i128 from bigint", async () => {
    const value = 123456789012345678901n;
    expect(await scv.i128(value)).toBe(nativeToScVal(value, { type: "i128" }).toXDR("base64"));
  });

  it("i128 from number", async () => {
    expect(await scv.i128(42)).toBe(nativeToScVal(42, { type: "i128" }).toXDR("base64"));
  });

  it("i128 from string", async () => {
    expect(await scv.i128("9999999999999999999")).toBe(
      nativeToScVal("9999999999999999999", { type: "i128" }).toXDR("base64"),
    );
  });

  it("address (account)", async () => {
    expect(await scv.address(ACCOUNT_ID)).toBe(
      nativeToScVal(new Address(ACCOUNT_ID), { type: "address" }).toXDR("base64"),
    );
  });

  it("address (contract)", async () => {
    expect(await scv.address(CONTRACT_ID)).toBe(
      nativeToScVal(new Address(CONTRACT_ID), { type: "address" }).toXDR("base64"),
    );
  });

  it("symbol", async () => {
    expect(await scv.symbol("transfer")).toBe(
      nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
    );
  });

  it("string", async () => {
    expect(await scv.string("hello world")).toBe(
      nativeToScVal("hello world", { type: "string" }).toXDR("base64"),
    );
  });

  it("bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3, 255]);
    expect(await scv.bytes(bytes)).toBe(nativeToScVal(bytes, { type: "bytes" }).toXDR("base64"));
  });

  it("vec", async () => {
    const a = await scv.u32(1);
    const b = await scv.u32(2);
    const expected = xdr.ScVal.scvVec([
      xdr.ScVal.fromXDR(a, "base64"),
      xdr.ScVal.fromXDR(b, "base64"),
    ]).toXDR("base64");
    expect(await scv.vec([a, b])).toBe(expected);
  });

  it("map", async () => {
    const k = await scv.symbol("amount");
    const v = await scv.u32(100);
    const expected = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.fromXDR(k, "base64"), val: xdr.ScVal.fromXDR(v, "base64") }),
    ]).toXDR("base64");
    expect(await scv.map([[k, v]])).toBe(expected);
  });
});
