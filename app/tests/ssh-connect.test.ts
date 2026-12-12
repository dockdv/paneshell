import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
// ssh2 is CommonJS: its runtime value comes in as the default import.
import ssh2 from "ssh2";
import { describe, expect, it } from "vitest";
import { AUTH_METHODS, type AuthMethod } from "../server/auth-methods.js";
import { HttpError } from "../server/errors.js";
import type { HostConnection } from "../server/hosts.js";
import { connectSsh, hostKeyFingerprint } from "../server/ssh-connect.js";
import { keyTypeOf } from "../server/ssh-keys.js";
import { settings } from "./helpers.js";

/** Time for a test that makes keys and connects: a large key takes seconds. */
const SLOW_MS = 60_000;

/** What ssh2 reports both sides agreed on. */
interface Negotiated {
  kex: string;
  serverHostKey: string;
  cs: { cipher: string; mac: string };
  sc: { cipher: string; mac: string };
}

// The published types offer one overload per key type.
const keyMaker = ssh2.utils as unknown as {
  generateKeyPairSync(type: string, options?: Record<string, unknown>): { private: string };
};

/** A host with the given sign-in, at the given port on this machine. */
function hostAt(port: number, method: AuthMethod, secret: Record<string, string>): HostConnection {
  return { id: 1, address: "127.0.0.1", port, username: "tester", method, secret, hostKey: null };
}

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

describe("connectSsh", () => {
  it(
    "agrees only on the configured algorithms, with a server that offers every one ssh2 has",
    async () => {
      // A host key of each type ssh2 makes, so the server never limits the choice.
      const hostKeys = [
        keyMaker.generateKeyPairSync("ed25519").private,
        keyMaker.generateKeyPairSync("ecdsa", { bits: 256 }).private,
        keyMaker.generateKeyPairSync("rsa", { bits: 2048 }).private,
      ];
      const method = AUTH_METHODS.find((candidate) =>
        candidate.fields.some((field) => field.required && field.input === "password"),
      );
      if (!method) throw new Error("No sign-in method stores a password");
      const secret = Object.fromEntries(method.fields.map((field) => [field.name, "a password"]));

      let negotiated: Negotiated | null = null;
      const server = new ssh2.Server({ hostKeys }, (connection) => {
        connection.on("handshake", (agreed: Negotiated) => (negotiated = agreed));
        connection.on("authentication", (context) => context.accept());
        connection.on("error", () => {});
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const client = await connectSsh(hostAt(port, method, secret), settings, async () => true, async () => []);
        client.end();
      } finally {
        server.close();
      }

      const { algorithms } = settings.ssh;
      const agreed = negotiated as Negotiated | null;
      expect(agreed).not.toBeNull();
      expect(algorithms.kex).toContain(agreed?.kex);
      expect(algorithms.serverHostKey).toContain(agreed?.serverHostKey);
      for (const direction of [agreed?.cs, agreed?.sc]) {
        expect(algorithms.cipher).toContain(direction?.cipher);
        // A cipher that checks integrity itself uses no separate MAC.
        expect(["", ...algorithms.hmac]).toContain(direction?.mac);
      }
    },
    SLOW_MS,
  );

  it("refuses a key of a type that may not sign in, before connecting", async () => {
    const method = AUTH_METHODS.find((candidate) => candidate.fields.some((field) => field.keyPair));
    const keyField = method?.fields.find((field) => field.keyPair);
    if (!method || !keyField) throw new Error("No sign-in method has a key");
    const key = crypto
      .generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs1", format: "pem" })
      .toString();
    const others = { ...settings, keys: { ...settings.keys, signInTypes: [`not ${keyTypeOf(key)}`] } };
    // Port 1 refuses connections, so any error but HttpError means it tried to connect.
    const host = hostAt(1, method, { [keyField.name]: key });
    await expect(connectSsh(host, others, async () => true, async () => [])).rejects.toBeInstanceOf(HttpError);
  });
});
