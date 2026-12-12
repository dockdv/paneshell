import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { AUTH_METHODS, type AuthMethod } from "../server/auth-methods.js";
import { openDatabase, type Db } from "../server/db.js";
import { loadSettings, type Settings } from "../server/settings.js";
import { generateKey, keyTypeOf } from "../server/ssh-keys.js";

export const SETTINGS_FILE = fileURLToPath(new URL("../config/settings.json", import.meta.url));

/** The shipped settings. Tests derive their expectations from these. */
export const settings = loadSettings(SETTINGS_FILE);

export function memoryDb(): Db {
  return openDatabase(":memory:");
}

/** Any non-empty password is valid: there is no password policy. */
export function validPassword(): string {
  return "a password";
}

/**
 * A secret for method with each value marked, except a key field, which
 * holds a new key of the first type on offer, so it may sign in.
 */
export async function usableSecret(method: AuthMethod, mark: string): Promise<Record<string, string>> {
  const secret = Object.fromEntries(method.fields.map((field) => [field.name, `${field.name}-${mark}`]));
  const keyField = method.fields.find((field) => field.keyPair !== undefined);
  if (keyField) {
    secret[keyField.name] = (await generateKey(settings.keys, { type: settings.keys.types[0].label })).privateKey;
  }
  return secret;
}

/**
 * A plain PEM key of a type the settings don't let sign in. Null when
 * they allow every type made here, and there is nothing to refuse.
 */
export function refusedKey(): string | null {
  const keys = [
    crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }),
    crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" }),
  ].map(String);
  return (
    keys.find((key) => {
      const type = keyTypeOf(key);
      return type !== null && !settings.keys.signInTypes.includes(type);
    }) ?? null
  );
}

/** The shipped settings, with one more key type allowed to sign in. */
export function allowingKey(key: string): Settings {
  const type = keyTypeOf(key);
  if (type === null) throw new Error("The key's type can't be read");
  return { ...settings, keys: { ...settings.keys, signInTypes: [...settings.keys.signInTypes, type] } };
}

/** The first sign-in method with a key field, and that field's name. */
export function keyMethod(): { method: AuthMethod; keyName: string } | null {
  for (const method of AUTH_METHODS) {
    const keyField = method.fields.find((field) => field.keyPair !== undefined);
    if (keyField) return { method, keyName: keyField.name };
  }
  return null;
}
