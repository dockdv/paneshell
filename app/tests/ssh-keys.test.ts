import crypto from "node:crypto";
import type { ParsedKey } from "ssh2";
import ssh2 from "ssh2";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AUTH_METHODS, type AuthMethod } from "../server/auth-methods.js";
import { HttpError } from "../server/errors.js";
import {
  checkKeyType,
  checkSignInKey,
  generateKey,
  keyTypeOf,
  publicKeyOf,
  readKey,
  savedPublicKey,
  type KeyPair,
} from "../server/ssh-keys.js";
import { settings } from "./helpers.js";

const PASSPHRASE = "key passphrase";
const COMMENT = "a comment";

/** Time for a hook that makes keys: a large RSA key takes seconds. */
const SLOW_MS = 60_000;

/** The OpenSSH public key line of a parsed key, with a comment if given. */
function lineOf(key: ParsedKey | Error, comment = ""): string {
  if (key instanceof Error) throw key;
  return [key.type, key.getPublicSSH().toString("base64"), comment].filter(Boolean).join(" ");
}

describe("generated keys", () => {
  describe.each(settings.keys.types.map((kind) => [kind.label] as const))("%s", (label) => {
    // Made once for the tests below: a large key takes seconds.
    let plain: KeyPair;
    let encrypted: KeyPair;
    beforeAll(async () => {
      [plain, encrypted] = await Promise.all([
        generateKey(settings.keys, { type: label, comment: COMMENT }),
        generateKey(settings.keys, { type: label, passphrase: PASSPHRASE }),
      ]);
    }, SLOW_MS);

    it("makes a plain key that parses, with its public key and comment", () => {
      const parsed = readKey(plain.privateKey);
      expect(parsed).not.toBeInstanceOf(Error);
      expect(plain.publicKey).toBe(lineOf(parsed, COMMENT));
    });

    it("encrypts a key with a passphrase so only that passphrase opens it", () => {
      expect(readKey(encrypted.privateKey)).toBeInstanceOf(Error);
      expect(readKey(encrypted.privateKey, `not ${PASSPHRASE}`)).toBeInstanceOf(Error);
      expect(encrypted.publicKey).toBe(lineOf(readKey(encrypted.privateKey, PASSPHRASE)));
    });

    it("shows an encrypted key's public key without its passphrase", () => {
      expect(publicKeyOf(encrypted.privateKey, "")).toBe(encrypted.publicKey);
    });

    it("makes keys that may sign in, and reads their type without the passphrase", () => {
      for (const { privateKey } of [plain, encrypted]) {
        expect(() => checkKeyType(privateKey, settings.keys.signInTypes)).not.toThrow();
      }
      const type = lineOf(readKey(encrypted.privateKey, PASSPHRASE)).split(" ")[0];
      expect(keyTypeOf(encrypted.privateKey)).toBe(type);
    });

    it("refuses a wrong passphrase", () => {
      expect(() => publicKeyOf(encrypted.privateKey, `not ${PASSPHRASE}`)).toThrow(HttpError);
    });
  });

  it("refuses a type the settings don't offer", async () => {
    // Longer than every label, so it is none of them, even when there is only one.
    const unknown = `${settings.keys.types.map((kind) => kind.label).join("|")}|`;
    await expect(generateKey(settings.keys, { type: unknown })).rejects.toThrow(HttpError);
  });

  describe("when ssh2 makes a key that can't be read back", () => {
    // An OpenSSH key file with nothing readable in it, as a broken key made by ssh2 is to the reader.
    const UNREADABLE = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n";
    type Made = (error: Error | null, keys: { private: string; public: string }) => void;
    const maker = ssh2.utils as unknown as { generateKeyPair: (...args: unknown[]) => void };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** Makes ssh2 hand out an unreadable key the given number of times, and real ones after. */
    function breakKeys(times: number) {
      const real = maker.generateKeyPair.bind(maker);
      let broken = 0;
      return vi.spyOn(maker, "generateKeyPair").mockImplementation((...args: unknown[]) => {
        if (broken < times) {
          broken += 1;
          (args[args.length - 1] as Made)(null, { private: UNREADABLE, public: "" });
        } else {
          real(...args);
        }
      });
    }

    it("makes another, and hands out a key that reads back", async () => {
      expect(keyTypeOf(UNREADABLE)).toBeNull();
      const made = breakKeys(settings.keys.generateAttempts - 1);
      const pair = await generateKey(settings.keys, { type: settings.keys.types[0].label });
      expect(settings.keys.signInTypes).toContain(keyTypeOf(pair.privateKey));
      expect(made).toHaveBeenCalledTimes(settings.keys.generateAttempts);
    });

    it("gives up after the attempts in the settings", async () => {
      const made = breakKeys(settings.keys.generateAttempts);
      await expect(generateKey(settings.keys, { type: settings.keys.types[0].label })).rejects.toThrow(HttpError);
      expect(made).toHaveBeenCalledTimes(settings.keys.generateAttempts);
    });
  });
});

describe("public key of a private key", () => {
  // The traditional PEM format, which carries no public key of its own.
  const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const plainPem = rsa.export({ type: "pkcs1", format: "pem" }).toString();
  const encryptedPem = rsa
    .export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: PASSPHRASE })
    .toString();

  it("reads a plain PEM key, with Windows line ends too", () => {
    expect(publicKeyOf(plainPem, "")).toBe(lineOf(readKey(plainPem)));
    expect(publicKeyOf(plainPem.replace(/\n/g, "\r\n"), "")).toBe(lineOf(readKey(plainPem)));
  });

  it("reads an encrypted PEM key only with its passphrase", () => {
    expect(publicKeyOf(encryptedPem, PASSPHRASE)).toBe(lineOf(readKey(plainPem)));
    expect(() => publicKeyOf(encryptedPem, "")).toThrow(HttpError);
  });

  it("reads a key's type, and allows only the types given", () => {
    const type = keyTypeOf(plainPem);
    expect(type).toBe(lineOf(readKey(plainPem)).split(" ")[0]);
    expect(() => checkKeyType(plainPem, [type ?? ""])).not.toThrow();
    expect(() => checkKeyType(plainPem, [`not ${type}`])).toThrow(HttpError);
    expect(keyTypeOf("not a key")).toBeNull();
    expect(() => checkKeyType("not a key", [type ?? ""])).toThrow(HttpError);
  });

  it("refuses a public key and text that is no key", async () => {
    const { publicKey } = await generateKey(settings.keys, { type: settings.keys.types[0].label });
    expect(() => publicKeyOf(publicKey, "")).toThrow(HttpError);
    expect(() => publicKeyOf("not a key", "")).toThrow(HttpError);
  }, SLOW_MS);
});

describe("public key of a saved sign-in", () => {
  const withKey = AUTH_METHODS.filter((method) => method.fields.some((field) => field.keyPair));
  const withoutKey = AUTH_METHODS.filter((method) => !method.fields.some((field) => field.keyPair));

  /** The method's key field, which each method in withKey has. */
  const keyField = (method: AuthMethod) => method.fields.find((field) => field.keyPair !== undefined)!;

  it.each(withKey.map((method) => [method.type, method] as const))(
    "%s: uses the saved passphrase, and works without one",
    async (_type, method) => {
      const field = keyField(method);
      const passphraseName = field.keyPair!.passphrase;
      const { privateKey, publicKey } = await generateKey(settings.keys, {
        type: settings.keys.types[0].label,
        passphrase: PASSPHRASE,
      });
      const secret = { [field.name]: privateKey, [passphraseName]: PASSPHRASE };
      expect(savedPublicKey({ method, secret })).toBe(publicKey);
      expect(savedPublicKey({ method, secret: { [field.name]: privateKey } })).toBe(publicKey);
      expect(() => checkSignInKey({ method, secret }, settings.keys.signInTypes)).not.toThrow();
      expect(() => checkSignInKey({ method, secret }, [`not ${keyTypeOf(privateKey)}`])).toThrow(HttpError);
    },
    SLOW_MS,
  );

  it.each(withoutKey.map((method) => [method.type, method] as const))(
    "%s: has no public key, and no key type to check",
    (_type, method) => {
      expect(() => savedPublicKey({ method, secret: {} })).toThrow(HttpError);
      expect(() => checkSignInKey({ method, secret: {} }, [])).not.toThrow();
    },
  );
});
