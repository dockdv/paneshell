import crypto from "node:crypto";
import type { AuthSecret } from "./auth-methods.js";
import type { CredentialStore } from "./credentials.js";
import type { Db } from "./db.js";
import { HttpError } from "./errors.js";
import type { HostStore, HostView } from "./hosts.js";
import { SecretBox } from "./secret-box.js";
import type { Settings } from "./settings.js";

// What the file says it is, so another kind of JSON file is refused clearly.
const FORMAT = "paneshell-hosts";
const VERSION = 1;
// An AES-256 key, and a random salt per file.
const KEY_BYTES = 32;
const SALT_BYTES = 16;

type ScryptCost = Settings["transfer"]["scrypt"];

/** An export file. Everything but the key-making parameters is encrypted. */
export interface ExportFile {
  format: string;
  version: number;
  scrypt: ScryptCost & { salt: string };
  data: string;
}

/** What an import did. */
export interface ImportResult {
  added: number;
  skipped: number;
  credentialsAdded: number;
}

/** The encrypted contents. A host names its credential by index. */
interface Contents {
  credentials: { name: string; authType: string; secret: AuthSecret }[];
  hosts: {
    name: string;
    address: string;
    port: number;
    username: string;
    group: string;
    authType: string;
    secret: AuthSecret;
    credential: number | null;
    hostKey: string | null;
    /** Missing in files from before hosts had one. */
    mac?: string | null;
  }[];
}

const NOT_AN_EXPORT = "This isn't a Paneshell host export";
const CANT_OPEN = "Wrong passphrase or damaged file";

/**
 * Exports a user's hosts and credentials, secrets included, to one file
 * encrypted with a passphrase; and imports such a file. Imports only add:
 * hosts go through the same checks as the host form, at the end of their
 * groups in the file's order. An import adds everything or nothing.
 */
export class HostTransfer {
  constructor(
    private readonly db: Db,
    private readonly hosts: HostStore,
    private readonly credentials: CredentialStore,
    private readonly settings: Settings,
  ) {}

  async export(userId: number, passphraseInput: unknown): Promise<ExportFile> {
    const passphrase = this.passphrase(passphraseInput);
    const saved = this.credentials.list(userId);
    const indexOf = new Map(saved.map((credential, index) => [credential.id, index]));
    const contents: Contents = {
      credentials: saved.map((credential) => ({
        name: credential.name,
        authType: credential.authType,
        secret: this.credentials.signIn(userId, credential.id).secret,
      })),
      hosts: this.hosts.list(userId).map((host) => ({
        name: host.name,
        address: host.address,
        port: host.port,
        username: host.username,
        group: host.group,
        authType: host.authType,
        secret: host.credentialId === null ? this.hosts.connection(userId, host.id).secret : {},
        credential: host.credentialId === null ? null : (indexOf.get(host.credentialId) ?? null),
        hostKey: host.hostKey,
        mac: host.mac,
      })),
    };
    const cost = this.settings.transfer.scrypt;
    const salt = crypto.randomBytes(SALT_BYTES);
    const box = new SecretBox(await deriveKey(passphrase, salt, cost));
    return {
      format: FORMAT,
      version: VERSION,
      scrypt: { ...cost, salt: salt.toString("base64") },
      data: box.seal(JSON.stringify(contents)),
    };
  }

  /** The body carries the passphrase and the file's text. */
  async import(userId: number, input: unknown): Promise<ImportResult> {
    const body = asObject(input);
    const passphrase = this.passphrase(body.passphrase);
    const file = this.parseFile(body.file);
    const contents = await this.open(file, passphrase);
    return this.db.transaction(() => this.add(userId, contents))();
  }

  private add(userId: number, contents: Contents): ImportResult {
    // Credentials match the user's own by name; the rest are added.
    const existing = this.credentials.list(userId);
    let credentialsAdded = 0;
    const credentialIds = contents.credentials.map((credential, index) => {
      const match = existing.find((own) => own.name === text(credential.name).trim());
      if (match) return match.id;
      credentialsAdded += 1;
      return labelled(`Credential ${index + 1} in the file`, () =>
        this.credentials.create(userId, credential),
      ).id;
    });

    // Exact duplicates of hosts the user already has are skipped.
    const known = new Set(this.hosts.list(userId).map(duplicateKey));
    let added = 0;
    let skipped = 0;
    contents.hosts.forEach((host, index) => {
      if (known.has(duplicateKey(host))) {
        skipped += 1;
        return;
      }
      const credentialId = host.credential == null ? null : credentialIds[host.credential];
      if (credentialId === undefined) throw new HttpError(400, CANT_OPEN);
      const view = labelled(`Host ${index + 1} in the file`, () =>
        this.hosts.create(userId, {
          name: host.name,
          address: host.address,
          port: host.port,
          username: host.username,
          group: host.group,
          authType: host.authType,
          secret: host.secret,
          credentialId,
          mac: host.mac ?? null,
        }),
      );
      if (typeof host.hostKey === "string" && host.hostKey) {
        this.hosts.trustHostKey(userId, view.id, host.hostKey);
      }
      added += 1;
    });
    return { added, skipped, credentialsAdded };
  }

  /**
   * Reads the file's outer layer. Its scrypt cost may not exceed this
   * instance's, since a file could otherwise ask the server for any amount
   * of memory and time.
   */
  private parseFile(value: unknown): ExportFile {
    let file: Record<string, unknown>;
    try {
      file = asObject(JSON.parse(text(value)));
    } catch {
      throw new HttpError(400, NOT_AN_EXPORT);
    }
    const scrypt = asObject(file.scrypt);
    if (file.format !== FORMAT || typeof file.data !== "string" || typeof scrypt.salt !== "string") {
      throw new HttpError(400, NOT_AN_EXPORT);
    }
    if (file.version !== VERSION) {
      throw new HttpError(400, "This export comes from a newer or older version of Paneshell");
    }
    const allowed = this.settings.transfer.scrypt;
    const cost: ScryptCost = {
      cost: Number(scrypt.cost),
      blockSize: Number(scrypt.blockSize),
      parallelization: Number(scrypt.parallelization),
    };
    const fits = (Object.keys(allowed) as (keyof ScryptCost)[]).every(
      (key) => Number.isSafeInteger(cost[key]) && cost[key] > 0 && cost[key] <= allowed[key],
    );
    if (!fits) {
      throw new HttpError(400, "This file's passphrase setting is stronger than this server allows");
    }
    return { format: FORMAT, version: VERSION, scrypt: { ...cost, salt: scrypt.salt }, data: file.data };
  }

  private async open(file: ExportFile, passphrase: string): Promise<Contents> {
    const salt = Buffer.from(file.scrypt.salt, "base64");
    let contents: Record<string, unknown>;
    try {
      const box = new SecretBox(await deriveKey(passphrase, salt, file.scrypt));
      contents = asObject(JSON.parse(box.open(file.data)));
    } catch {
      throw new HttpError(400, CANT_OPEN);
    }
    const lists = [contents.credentials, contents.hosts];
    if (!lists.every((list) => Array.isArray(list) && list.every(isObject))) {
      throw new HttpError(400, CANT_OPEN);
    }
    return contents as unknown as Contents;
  }

  private passphrase(value: unknown): string {
    const passphrase = text(value);
    if (!passphrase) throw new HttpError(400, "Passphrase is required");
    return passphrase;
  }
}

/** scrypt runs off the main thread, so other users don't wait. */
function deriveKey(passphrase: string, salt: Buffer, cost: ScryptCost): Promise<Buffer> {
  const { cost: N, blockSize: r, parallelization: p } = cost;
  return new Promise((resolve, reject) => {
    // scrypt needs about 128·N·r bytes; twice that clears Node's own limit check.
    crypto.scrypt(passphrase, salt, KEY_BYTES, { N, r, p, maxmem: 2 * 128 * N * r }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/** Runs one step of an import, naming the item when it is refused. */
function labelled<T>(label: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof HttpError) throw new HttpError(error.status, `${label}: ${error.message}`);
    throw error;
  }
}

/** Hosts with the same name, address, port and username are duplicates. */
function duplicateKey(host: Pick<HostView, "name" | "address" | "port" | "username">): string {
  return [text(host.name).trim(), text(host.address).trim(), Number(host.port), text(host.username).trim()].join(
    "\n",
  );
}

function asObject(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
