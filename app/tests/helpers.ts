import { fileURLToPath } from "node:url";
import { openDatabase, type Db } from "../server/db.js";
import { loadSettings } from "../server/settings.js";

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
