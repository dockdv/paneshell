import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chooseTls, FileTls, SelfSignedTls, tlsHostnames } from "../server/tls.js";
import { settings } from "./helpers.js";

const MS_PER_DAY = 86_400_000;
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "paneshell-tls-"));
}

describe("chooseTls", () => {
  it("uses certificate files when both are given", () => {
    const tls = chooseTls({ TLS_CERT_FILE: "/c.pem", TLS_KEY_FILE: "/k.pem" }, tempDir(), settings);
    expect(tls).toBeInstanceOf(FileTls);
    expect(tls).not.toBeInstanceOf(SelfSignedTls);
  });

  it("refuses only one of the two certificate files", () => {
    expect(() => chooseTls({ TLS_CERT_FILE: "/c.pem" }, tempDir(), settings)).toThrow();
    expect(() => chooseTls({ TLS_KEY_FILE: "/k.pem" }, tempDir(), settings)).toThrow();
  });

  it("refuses certificate files together with TLS_DISABLED", () => {
    const env = { TLS_CERT_FILE: "/c.pem", TLS_KEY_FILE: "/k.pem", TLS_DISABLED: "true" };
    expect(() => chooseTls(env, tempDir(), settings)).toThrow();
  });

  it("serves plain HTTP only when TLS is disabled", () => {
    expect(chooseTls({ TLS_DISABLED: "true" }, tempDir(), settings)).toBeNull();
    expect(() => chooseTls({ TLS_DISABLED: "yes" }, tempDir(), settings)).toThrow();
  });

  it("falls back to a self-signed certificate", () => {
    expect(chooseTls({}, tempDir(), settings)).toBeInstanceOf(SelfSignedTls);
    expect(chooseTls({ TLS_DISABLED: "false" }, tempDir(), settings)).toBeInstanceOf(SelfSignedTls);
  });
});

describe("tlsHostnames", () => {
  it("always includes localhost, once", () => {
    expect(tlsHostnames(undefined)).toEqual(["localhost"]);
    expect(tlsHostnames("paneshell.lan, 10.0.4.30,,localhost")).toEqual([
      "paneshell.lan",
      "10.0.4.30",
      "localhost",
    ]);
  });

  it("refuses names that are not host names or addresses", () => {
    expect(() => tlsHostnames("bad name")).toThrow();
    expect(() => tlsHostnames("a/b")).toThrow();
  });
});

describe.skipIf(!hasOpenssl)("SelfSignedTls", () => {
  it("creates a certificate valid for the configured days, naming every host", () => {
    const names = tlsHostnames("paneshell.lan,10.0.4.30");
    const tls = new SelfSignedTls(tempDir(), names, settings.tls.selfSignedValidityDays);
    const cert = new crypto.X509Certificate(tls.load().cert);

    const days = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / MS_PER_DAY;
    expect(Math.round(days)).toBe(settings.tls.selfSignedValidityDays);
    for (const name of names) expect(cert.subjectAltName).toContain(name);
    expect(fs.statSync(tls.keyFile).mode & 0o777).toBe(0o600);
  });

  it("reuses its certificate, and makes a new one when the names change", () => {
    const dir = tempDir();
    const days = settings.tls.selfSignedValidityDays;
    const first = new SelfSignedTls(dir, tlsHostnames(undefined), days).load().cert;
    const again = new SelfSignedTls(dir, tlsHostnames(undefined), days).load().cert;
    const renamed = new SelfSignedTls(dir, tlsHostnames("paneshell.lan"), days).load().cert;
    expect(again.equals(first)).toBe(true);
    expect(renamed.equals(first)).toBe(false);
  });

  it("reuses a certificate that names an IPv6 address, however it is written", () => {
    const dir = tempDir();
    const days = settings.tls.selfSignedValidityDays;
    const first = new SelfSignedTls(dir, tlsHostnames("2001:db8::1"), days).load().cert;
    const again = new SelfSignedTls(dir, tlsHostnames("2001:DB8:0:0::1"), days).load().cert;
    const other = new SelfSignedTls(dir, tlsHostnames("2001:db8::2"), days).load().cert;
    expect(again.equals(first)).toBe(true);
    expect(other.equals(first)).toBe(false);
  });
});
