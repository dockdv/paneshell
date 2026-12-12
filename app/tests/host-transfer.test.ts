import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AUTH_METHODS, type AuthMethod } from "../server/auth-methods.js";
import { CredentialStore } from "../server/credentials.js";
import type { Db } from "../server/db.js";
import { HttpError } from "../server/errors.js";
import { HostTransfer, type ExportFile } from "../server/host-transfer.js";
import { HostStore, type HostView } from "../server/hosts.js";
import { SecretBox } from "../server/secret-box.js";
import { UserService } from "../server/users.js";
import { allowingKey, keyMethod, memoryDb, refusedKey, settings, usableSecret, validPassword } from "./helpers.js";

const SECRET_MARK = "-secret-value";
const PASSPHRASE = "a passphrase";

/** A sign-in method that can't sign in without a secret. */
const method: AuthMethod = (() => {
  const found = AUTH_METHODS.find((candidate) => candidate.fields.some((field) => field.required));
  if (!found) throw new Error("No sign-in method has a required field");
  return found;
})();

function secretOf(mark: string): Record<string, string> {
  return Object.fromEntries(method.fields.map((field) => [field.name, `${field.name}-${mark}${SECRET_MARK}`]));
}

function hostInput(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, address: `${name}.example`, username: "root", authType: method.type, secret: secretOf(name), ...overrides };
}

/** A host as another user would see it after an import: no ids. */
function portable(host: HostView): Omit<HostView, "id" | "credentialId"> {
  const { id: _id, credentialId: _credentialId, ...rest } = host;
  return rest;
}

describe("HostTransfer", () => {
  let db: Db;
  let users: UserService;
  let credentials: CredentialStore;
  let hosts: HostStore;
  let transfer: HostTransfer;
  let box: SecretBox;
  let alice: number;
  let bob: number;

  beforeEach(async () => {
    db = memoryDb();
    users = new UserService(db, settings.terminal);
    alice = (await users.create("alice", validPassword(), true)).id;
    bob = (await users.create("bob", validPassword(), false)).id;
    box = new SecretBox(crypto.randomBytes(32));
    credentials = new CredentialStore(db, box, settings);
    hosts = new HostStore(db, box, settings, credentials);
    transfer = new HostTransfer(db, hosts, credentials, settings);
  });

  /** Alice's hosts: two groups, one with a MAC address, one on a credential, one with a trusted host key. */
  function aliceHosts(): void {
    const shared = credentials.create(alice, { name: "deploy", authType: method.type, secret: secretOf("deploy") });
    hosts.create(alice, hostInput("web", { mac: "0a:1b:2c:3d:4e:5f" }));
    hosts.create(alice, hostInput("db", { group: "prod" }));
    hosts.create(alice, hostInput("cache", { group: "prod", credentialId: shared.id, secret: {} }));
    const keyed = hosts.create(alice, hostInput("build", { group: "ci" }));
    hosts.trustHostKey(alice, keyed.id, "SHA256:test");
  }

  function count(table: string): unknown {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
  }

  it("brings back the same hosts, order, secrets and host keys in another account", async () => {
    aliceHosts();
    const file = await transfer.export(alice, PASSPHRASE);
    const result = await transfer.import(bob, { passphrase: PASSPHRASE, file: JSON.stringify(file) });

    const theirs = hosts.list(alice);
    const mine = hosts.list(bob);
    expect(result).toEqual({ added: theirs.length, skipped: 0, credentialsAdded: credentials.list(alice).length });
    expect(mine.map(portable)).toEqual(theirs.map(portable));
    theirs.forEach((host, index) => {
      expect(hosts.connection(bob, mine[index].id).secret).toEqual(hosts.connection(alice, host.id).secret);
      expect(mine[index].credentialId === null).toBe(host.credentialId === null);
    });
    expect(credentials.list(bob).map((credential) => credential.name)).toEqual(
      credentials.list(alice).map((credential) => credential.name),
    );
  });

  it("keeps every secret out of the file's plain text", async () => {
    aliceHosts();
    const file = await transfer.export(alice, PASSPHRASE);
    expect(JSON.stringify(file)).not.toContain(SECRET_MARK);
  });

  it("refuses a wrong passphrase, a damaged file and other files, adding nothing", async () => {
    aliceHosts();
    const file = await transfer.export(alice, PASSPHRASE);
    const damaged: ExportFile = { ...file, data: `${file.data.slice(0, -4)}AAAA` };
    const attempts = [
      { passphrase: "wrong", file: JSON.stringify(file) },
      { passphrase: PASSPHRASE, file: JSON.stringify(damaged) },
      { passphrase: PASSPHRASE, file: "not json" },
      { passphrase: PASSPHRASE, file: JSON.stringify({ hosts: [] }) },
      { passphrase: "", file: JSON.stringify(file) },
    ];
    for (const attempt of attempts) {
      await expect(transfer.import(bob, attempt)).rejects.toThrow(HttpError);
    }
    expect(hosts.list(bob)).toEqual([]);
    expect(credentials.list(bob)).toEqual([]);
  });

  it("refuses a file that asks for a stronger passphrase setting than the server allows", async () => {
    aliceHosts();
    const file = await transfer.export(alice, PASSPHRASE);
    const costly = { ...file, scrypt: { ...file.scrypt, cost: settings.transfer.scrypt.cost * 2 } };
    await expect(transfer.import(bob, { passphrase: PASSPHRASE, file: JSON.stringify(costly) })).rejects.toThrow(
      HttpError,
    );
  });

  it("skips hosts the user already has", async () => {
    aliceHosts();
    const before = hosts.list(alice).length;
    const file = await transfer.export(alice, PASSPHRASE);
    const result = await transfer.import(alice, { passphrase: PASSPHRASE, file: JSON.stringify(file) });
    expect(result).toEqual({ added: 0, skipped: before, credentialsAdded: 0 });
    expect(hosts.list(alice)).toHaveLength(before);
  });

  it("uses the user's own credential when the names match, keeping its secret", async () => {
    aliceHosts();
    const own = credentials.create(bob, { name: "deploy", authType: method.type, secret: secretOf("bob") });
    const file = await transfer.export(alice, PASSPHRASE);
    const result = await transfer.import(bob, { passphrase: PASSPHRASE, file: JSON.stringify(file) });

    expect(result.credentialsAdded).toBe(0);
    const onCredential = hosts.list(bob).filter((host) => host.credentialId !== null);
    expect(onCredential.length).toBeGreaterThan(0);
    for (const host of onCredential) {
      expect(host.credentialId).toBe(own.id);
      expect(hosts.connection(bob, host.id).secret).toEqual(secretOf("bob"));
    }
  });

  it("imports a file from before hosts had MAC addresses, giving its hosts none", async () => {
    aliceHosts();
    const file = await transfer.export(alice, PASSPHRASE);
    // Opens the file the way an import does, to take the MAC addresses out.
    const { cost: N, blockSize: r, parallelization: p, salt } = file.scrypt;
    const key = crypto.scryptSync(PASSPHRASE, Buffer.from(salt, "base64"), 32, { N, r, p, maxmem: 2 * 128 * N * r });
    const sealer = new SecretBox(key);
    const contents = JSON.parse(sealer.open(file.data)) as { hosts: Record<string, unknown>[] };
    for (const host of contents.hosts) delete host.mac;
    const old: ExportFile = { ...file, data: sealer.seal(JSON.stringify(contents)) };

    const result = await transfer.import(bob, { passphrase: PASSPHRASE, file: JSON.stringify(old) });
    expect(result.added).toBe(hosts.list(alice).length);
    expect(hosts.list(bob).map((host) => host.mac)).toEqual(hosts.list(bob).map(() => null));
  });

  it("adds nothing when one host in the file is refused, and names it", async () => {
    aliceHosts();
    const last = hosts.list(alice).at(-1) as HostView;
    db.prepare("UPDATE hosts SET name = '' WHERE id = ?").run(last.id);
    const file = await transfer.export(alice, PASSPHRASE);

    await expect(transfer.import(bob, { passphrase: PASSPHRASE, file: JSON.stringify(file) })).rejects.toThrow(
      /Host \d+ in the file/,
    );
    expect(count("hosts")).toEqual({ n: hosts.list(alice).length });
    expect(credentials.list(bob)).toEqual([]);
  });

  it("adds nothing when a key in the file may not sign in, and names its host", async () => {
    const keyed = keyMethod();
    const refused = refusedKey();
    if (!keyed || refused === null) return;
    const { method: withKey, keyName } = keyed;
    // Saved before the key type was refused.
    const lenient = new HostStore(db, box, allowingKey(refused), credentials);
    hosts.create(alice, hostInput("web"));
    const old = { ...(await usableSecret(withKey, "old")), [keyName]: refused };
    lenient.create(alice, hostInput("old", { authType: withKey.type, secret: old }));
    const file = await transfer.export(alice, PASSPHRASE);

    await expect(transfer.import(bob, { passphrase: PASSPHRASE, file: JSON.stringify(file) })).rejects.toThrow(
      /Host \d+ in the file/,
    );
    expect(hosts.list(bob)).toEqual([]);
  });
});
