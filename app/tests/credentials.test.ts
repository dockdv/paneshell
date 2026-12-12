import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AUTH_METHODS, type AuthMethod } from "../server/auth-methods.js";
import { CredentialStore } from "../server/credentials.js";
import type { Db } from "../server/db.js";
import { HttpError } from "../server/errors.js";
import { HostStore } from "../server/hosts.js";
import { SecretBox } from "../server/secret-box.js";
import { UserService } from "../server/users.js";
import { allowingKey, keyMethod, memoryDb, refusedKey, settings, usableSecret, validPassword } from "./helpers.js";

const SECRET_MARK = "-secret-value";

/** A sign-in method that can't sign in without a secret. */
const method: AuthMethod = (() => {
  const found = AUTH_METHODS.find((candidate) => candidate.fields.some((field) => field.required));
  if (!found) throw new Error("No sign-in method has a required field");
  return found;
})();

function secretOf(of: AuthMethod, mark: string): Record<string, string> {
  return Object.fromEntries(of.fields.map((field) => [field.name, `${field.name}-${mark}${SECRET_MARK}`]));
}

function credentialInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "deploy", authType: method.type, secret: secretOf(method, "first"), ...overrides };
}

describe("CredentialStore", () => {
  let db: Db;
  let users: UserService;
  let credentials: CredentialStore;
  let hosts: HostStore;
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
  });

  function hostWith(userId: number, credentialId: number, name: string): void {
    hosts.create(userId, { name, address: "10.0.0.5", username: "root", credentialId });
  }

  it("never returns secrets, and stores them encrypted", () => {
    const saved = credentials.create(alice, credentialInput());
    expect(JSON.stringify(saved)).not.toContain(SECRET_MARK);
    expect(JSON.stringify(credentials.list(alice))).not.toContain(SECRET_MARK);
    expect(JSON.stringify(db.prepare("SELECT * FROM credentials").all())).not.toContain(SECRET_MARK);
  });

  it("trims the name, and refuses a blank name or an unknown method", () => {
    expect(credentials.create(alice, credentialInput({ name: "  deploy  " })).name).toBe("deploy");
    expect(() => credentials.create(alice, credentialInput({ name: " " }))).toThrow(HttpError);
    expect(() => credentials.create(alice, credentialInput({ authType: "no-such-method" }))).toThrow(HttpError);
  });

  it("refuses a method that stores no secret, on add and on edit", () => {
    const saved = credentials.create(alice, credentialInput());
    for (const storesNothing of AUTH_METHODS.filter((candidate) => candidate.fields.length === 0)) {
      const input = credentialInput({ authType: storesNothing.type, secret: {} });
      expect(() => credentials.create(alice, input)).toThrow(HttpError);
      expect(() => credentials.update(alice, saved.id, input)).toThrow(HttpError);
    }
    expect(credentials.list(alice).map((credential) => credential.authType)).toEqual([method.type]);
  });

  it("keeps the saved secret when an update leaves it empty", () => {
    const saved = credentials.create(alice, credentialInput());
    credentials.update(alice, saved.id, credentialInput({ name: "renamed", secret: {} }));
    expect(credentials.signIn(alice, saved.id).secret).toEqual(secretOf(method, "first"));
  });

  it("needs a new secret when the method changes", async () => {
    const other = AUTH_METHODS.find((candidate) => candidate !== method && candidate.fields.length > 0);
    if (!other) return;
    const saved = credentials.create(alice, credentialInput());
    credentials.update(alice, saved.id, { name: "deploy", authType: other.type, secret: await usableSecret(other, "other") });
    expect(credentials.signIn(alice, saved.id).method.type).toBe(other.type);
    expect(() => credentials.update(alice, saved.id, credentialInput({ secret: {} }))).toThrow(HttpError);
  });

  describe("a key", () => {
    it("of a type that may not sign in is refused, on add and on edit", async () => {
      const keyed = keyMethod();
      const refused = refusedKey();
      if (!keyed || refused === null) return;
      const { method: withKey, keyName } = keyed;
      const good = await usableSecret(withKey, "good");
      const bad = { ...good, [keyName]: refused };
      expect(() => credentials.create(alice, { name: "bad", authType: withKey.type, secret: bad })).toThrow(HttpError);
      const saved = credentials.create(alice, { name: "good", authType: withKey.type, secret: good });
      expect(() =>
        credentials.update(alice, saved.id, { name: "good", authType: withKey.type, secret: bad }),
      ).toThrow(HttpError);
      expect(credentials.signIn(alice, saved.id).secret).toEqual(good);
      expect(credentials.list(alice).map((credential) => credential.name)).toEqual(["good"]);
    });

    it("saved earlier, of another type, is kept while the form leaves it empty", async () => {
      const keyed = keyMethod();
      const refused = refusedKey();
      if (!keyed || refused === null) return;
      const { method: withKey, keyName } = keyed;
      const lenient = new CredentialStore(db, box, allowingKey(refused));
      const old = { ...(await usableSecret(withKey, "old")), [keyName]: refused };
      const saved = lenient.create(alice, { name: "old", authType: withKey.type, secret: old });
      const empty = Object.fromEntries(withKey.fields.map((field) => [field.name, ""]));
      credentials.update(alice, saved.id, { name: "renamed", authType: withKey.type, secret: empty });
      expect(credentials.signIn(alice, saved.id).secret).toEqual(old);
    });
  });

  it("keeps credentials private to their owner", () => {
    const saved = credentials.create(alice, credentialInput());
    expect(credentials.list(bob)).toEqual([]);
    expect(() => credentials.signIn(bob, saved.id)).toThrow(HttpError);
    expect(() => credentials.update(bob, saved.id, credentialInput())).toThrow(HttpError);
    expect(() => credentials.delete(bob, saved.id)).toThrow(HttpError);
  });

  it("lists the hosts that use a credential", () => {
    const saved = credentials.create(alice, credentialInput());
    const names = ["web", "db"];
    for (const name of names) hostWith(alice, saved.id, name);
    expect([...credentials.list(alice)[0].hosts].sort()).toEqual([...names].sort());
  });

  it("refuses to delete a credential in use, naming the hosts, and deletes it once free", () => {
    const saved = credentials.create(alice, credentialInput());
    hostWith(alice, saved.id, "web");
    expect(() => credentials.delete(alice, saved.id)).toThrow(/web/);

    hosts.delete(alice, hosts.list(alice)[0].id);
    credentials.delete(alice, saved.id);
    expect(credentials.list(alice)).toEqual([]);
  });

  it("goes with its owner when the user is deleted", () => {
    const saved = credentials.create(bob, credentialInput());
    hostWith(bob, saved.id, "web");
    users.delete(bob);
    expect(db.prepare("SELECT COUNT(*) AS n FROM credentials").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM hosts").get()).toEqual({ n: 0 });
  });
});
