// ssh2 is CommonJS: its runtime value comes in as the default import.
import ssh2 from "ssh2";
import type { ParsedKey } from "ssh2";
import type { AuthMethod, SignIn } from "./auth-methods.js";
import { HttpError } from "./errors.js";
import type { Settings } from "./settings.js";

/** A new key, in the OpenSSH formats: the private key file and the public key line. */
export interface KeyPair {
  privateKey: string;
  publicKey: string;
}

/** ssh2's key maker, called with a key type read from the settings. */
type GenerateKeyPair = (
  type: string,
  options: Record<string, unknown>,
  done: (error: Error | null, keys: { private: string; public: string }) => void,
) => void;

// The published types offer one overload per key type, so a type read from the settings fits none.
const keyMaker = ssh2.utils as unknown as { generateKeyPair: GenerateKeyPair };

// The armour and magic of an OpenSSH private key file.
const OPENSSH_KEY = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/;
const OPENSSH_MAGIC = "openssh-key-v1\0";
// A PuTTY key file names its key type, unencrypted, on its first line.
const PPK_TYPE = /^PuTTY-User-Key-File-\d+:\s*(\S+)/m;

/**
 * Makes a new key pair. The body names the key type by its label, and
 * may carry a comment and a passphrase. A key with a passphrase is
 * encrypted with the cipher the settings name.
 *
 * ssh2 now and then makes a key that can't be read back: it cuts the
 * first byte off an Ed25519 public key that starts with a zero byte. Such
 * a key is made again, up to keys.generateAttempts keys in all.
 */
export async function generateKey(keys: Settings["keys"], input: unknown): Promise<KeyPair> {
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const kind = keys.types.find((candidate) => candidate.label === body.type);
  if (!kind) throw new HttpError(400, "Unknown key type");
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  const options: Record<string, unknown> = {};
  if (kind.bits !== undefined) options.bits = kind.bits;
  if (comment !== "") options.comment = comment;
  if (passphrase !== "") {
    options.passphrase = passphrase;
    options.cipher = keys.cipher;
  }
  for (let attempt = 1; ; attempt += 1) {
    const privateKey = await new Promise<string>((resolve, reject) =>
      keyMaker.generateKeyPair(kind.type, options, (error, made) => (error ? reject(error) : resolve(made.private))),
    );
    if (keyTypeOf(privateKey) === null && attempt < keys.generateAttempts) continue;
    // Read back the way a connection reads it, so a key Paneshell can't use is never handed out.
    checkKeyType(privateKey, keys.signInTypes);
    return { privateKey, publicKey: publicKeyOf(privateKey, passphrase) };
  }
}

/**
 * The OpenSSH public key line of a private key. An encrypted key needs
 * its passphrase, except an OpenSSH key file, which carries its public
 * key unencrypted.
 */
export function publicKeyOf(privateKey: string, passphrase: string): string {
  const key = privateKey.replace(/\r\n/g, "\n");
  const parsed = readKey(key, passphrase === "" ? undefined : passphrase);
  if (!(parsed instanceof Error)) {
    if (!parsed.isPrivateKey()) throw new HttpError(400, "This is a public key, not a private one");
    return publicLine(parsed.type, parsed.getPublicSSH(), parsed.comment);
  }
  if (passphrase !== "") throw new HttpError(400, "Wrong passphrase, or not a valid private key");
  const unencrypted = openSshPublicKey(key);
  if (unencrypted === null) {
    throw new HttpError(400, "Not a valid private key, or an encrypted one that needs its passphrase");
  }
  return unencrypted;
}

/**
 * Parses a key as ssh2 does, with an error returned, never thrown: a
 * wrong passphrase may fail inside the cipher, which throws.
 */
export function readKey(key: string, passphrase?: string): ParsedKey | Error {
  try {
    return ssh2.utils.parseKey(key, passphrase);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** The public key of a saved sign-in's key, with its saved passphrase, if any. */
export function savedPublicKey(signIn: SignIn): string {
  const saved = savedKey(signIn);
  if (saved === null) throw new HttpError(404, "No key is saved here");
  return publicKeyOf(saved.privateKey, saved.passphrase);
}

/**
 * The OpenSSH type of a private key, such as ssh-ed25519, read without
 * its passphrase: OpenSSH and PuTTY key files name it unencrypted. Null
 * when it can't be read.
 */
export function keyTypeOf(privateKey: string): string | null {
  const key = privateKey.replace(/\r\n/g, "\n");
  const parsed = readKey(key);
  if (!(parsed instanceof Error)) return parsed.type;
  const openSsh = openSshPublicKey(key);
  if (openSsh !== null) return openSsh.split(" ")[0];
  return PPK_TYPE.exec(key)?.[1] ?? null;
}

/** Throws unless the key's type is one of allowed. */
export function checkKeyType(privateKey: string, allowed: readonly string[]): void {
  const type = keyTypeOf(privateKey);
  if (type !== null && allowed.includes(type)) return;
  const only = `Only ${allowed.join(" or ")} keys may sign in.`;
  throw new HttpError(400, type === null ? `This key's type can't be read. ${only}` : `This is a ${type} key. ${only}`);
}

/**
 * Throws when a save brings a new key whose type isn't one of allowed.
 * An empty key input keeps the saved key, which isn't checked again.
 */
export function checkNewKey(method: AuthMethod, input: unknown, allowed: readonly string[]): void {
  const keyField = method.fields.find((field) => field.keyPair !== undefined);
  if (!keyField || !input || typeof input !== "object") return;
  const value = (input as Record<string, unknown>)[keyField.name];
  if (typeof value === "string" && value !== "") checkKeyType(value, allowed);
}

/** Throws when the sign-in has a key whose type isn't one of allowed. */
export function checkSignInKey(signIn: SignIn, allowed: readonly string[]): void {
  const saved = savedKey(signIn);
  if (saved !== null) checkKeyType(saved.privateKey, allowed);
}

/** The sign-in's saved key and its saved passphrase, or null when it has no key. */
function savedKey({ method, secret }: SignIn): { privateKey: string; passphrase: string } | null {
  const keyField = method.fields.find((field) => field.keyPair !== undefined);
  if (!keyField?.keyPair || !Object.hasOwn(secret, keyField.name)) return null;
  const passphraseName = keyField.keyPair.passphrase;
  const passphrase = Object.hasOwn(secret, passphraseName) ? secret[passphraseName] : "";
  return { privateKey: secret[keyField.name], passphrase };
}

/**
 * The public key at the head of an OpenSSH private key file, which is
 * there unencrypted, without its comment, which is not. Null for any
 * other key.
 */
function openSshPublicKey(key: string): string | null {
  const armoured = OPENSSH_KEY.exec(key);
  if (!armoured) return null;
  const data = Buffer.from(armoured[1].replace(/\s+/g, ""), "base64");
  if (data.subarray(0, OPENSSH_MAGIC.length).toString("latin1") !== OPENSSH_MAGIC) return null;
  let at = OPENSSH_MAGIC.length;
  const next = (): Buffer | null => {
    if (at + 4 > data.length) return null;
    const length = data.readUInt32BE(at);
    if (at + 4 + length > data.length) return null;
    const value = data.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    return value;
  };
  // The cipher name, the key derivation's name and its options, then the key count.
  if (next() === null || next() === null || next() === null) return null;
  if (at + 4 > data.length) return null;
  at += 4;
  const blob = next();
  if (blob === null) return null;
  const type = readType(blob);
  if (type === null) return null;
  const parsed = readKey(`${type} ${blob.toString("base64")}`);
  return parsed instanceof Error ? null : publicLine(parsed.type, parsed.getPublicSSH(), "");
}

/** The key type a public key blob starts with, or null. */
function readType(blob: Buffer): string | null {
  if (blob.length < 4) return null;
  const length = blob.readUInt32BE(0);
  return 4 + length <= blob.length ? blob.subarray(4, 4 + length).toString("latin1") : null;
}

function publicLine(type: string, blob: Buffer, comment: string): string {
  return [type, blob.toString("base64"), comment].filter((part) => part !== "").join(" ");
}
