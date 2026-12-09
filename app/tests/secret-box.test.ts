import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SecretBox } from "../server/secret-box.js";

function freshBox(): SecretBox {
  return new SecretBox(crypto.randomBytes(32));
}

describe("SecretBox", () => {
  it("opens what it sealed", () => {
    const box = freshBox();
    expect(box.open(box.seal("hunter2 ünïcode"))).toBe("hunter2 ünïcode");
  });

  it("never seals the same text the same way twice", () => {
    const box = freshBox();
    expect(box.seal("same")).not.toBe(box.seal("same"));
  });

  it("refuses tampered data", () => {
    const box = freshBox();
    const sealed = box.seal("secret");
    const prefix = sealed.slice(0, sealed.indexOf(":") + 1);
    const raw = Buffer.from(sealed.slice(prefix.length), "base64");
    raw[raw.length - 1] ^= 1;
    expect(() => box.open(prefix + raw.toString("base64"))).toThrow();
  });

  it("refuses another key's data", () => {
    expect(() => freshBox().open(freshBox().seal("secret"))).toThrow();
  });

  it("refuses a key of the wrong size", () => {
    expect(() => new SecretBox(crypto.randomBytes(16))).toThrow();
  });

  it("creates a key file once and reuses it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paneshell-key-"));
    const sealed = SecretBox.load(dir, undefined).seal("kept");
    expect(SecretBox.load(dir, undefined).open(sealed)).toBe("kept");
  });

  it("prefers a key from the environment", () => {
    const key = crypto.randomBytes(32);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paneshell-key-"));
    const sealed = new SecretBox(key).seal("from env");
    expect(SecretBox.load(dir, key.toString("base64")).open(sealed)).toBe("from env");
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
