import { describe, expect, it } from "vitest";
import { hostKeyFingerprint } from "../server/ssh-connect.js";

describe("hostKeyFingerprint", () => {
  it("looks like an OpenSSH SHA256 fingerprint", () => {
    expect(hostKeyFingerprint(Buffer.from("a host key"))).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
  });

  it("is stable for one key and differs between keys", () => {
    const key = Buffer.from("a host key");
    expect(hostKeyFingerprint(key)).toBe(hostKeyFingerprint(Buffer.from(key)));
    expect(hostKeyFingerprint(key)).not.toBe(hostKeyFingerprint(Buffer.from("another key")));
  });
});
