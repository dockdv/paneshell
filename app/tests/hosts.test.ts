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

/** A valid host body, using the first sign-in method with every field filled. */
function hostInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const method = AUTH_METHODS[0];
  return {
    name: "web",
    address: "10.0.0.5",
    username: "root",
    authType: method.type,
    secret: Object.fromEntries(method.fields.map((field) => [field.name, `${field.name}${SECRET_MARK}`])),
    ...overrides,
  };
}

/** A secret for every field of a method, marked so tests can tell secrets apart. */
function secretOf(method: AuthMethod, mark: string): Record<string, string> {
  return Object.fromEntries(method.fields.map((field) => [field.name, `${field.name}-${mark}`]));
}

/** A sign-in method that can't sign in without a secret. */
function methodWithRequiredField(): AuthMethod {
  const method = AUTH_METHODS.find((candidate) => candidate.fields.some((field) => field.required));
  if (!method) throw new Error("No sign-in method has a required field");
  return method;
}

describe("HostStore", () => {
  let db: Db;
  let box: SecretBox;
  let credentials: CredentialStore;
  let store: HostStore;
  let alice: number;
  let bob: number;

  beforeEach(async () => {
    db = memoryDb();
    const users = new UserService(db, settings.terminal);
    alice = (await users.create("alice", validPassword(), true)).id;
    bob = (await users.create("bob", validPassword(), false)).id;
    box = new SecretBox(crypto.randomBytes(32));
    credentials = new CredentialStore(db, box, settings);
    store = new HostStore(db, box, settings, credentials);
  });

  it("uses the configured default port when none is given", () => {
    expect(store.create(alice, hostInput()).port).toBe(settings.ssh.defaultPort);
  });

  it("never returns secrets in host views", () => {
    const view = store.create(alice, hostInput());
    expect(JSON.stringify(view)).not.toContain(SECRET_MARK);
    expect(JSON.stringify(store.list(alice))).not.toContain(SECRET_MARK);
  });

  it("stores secrets encrypted", () => {
    store.create(alice, hostInput());
    expect(JSON.stringify(db.prepare("SELECT * FROM hosts").all())).not.toContain(SECRET_MARK);
  });

  it("keeps hosts private to their owner", () => {
    const host = store.create(alice, hostInput());
    expect(store.list(bob)).toEqual([]);
    expect(() => store.connection(bob, host.id)).toThrow(HttpError);
    expect(() => store.get(bob, host.id)).toThrow(HttpError);
    expect(() => store.update(bob, host.id, hostInput())).toThrow(HttpError);
    expect(() => store.delete(bob, host.id)).toThrow(HttpError);
  });

  it("keeps the saved secret when an update leaves it empty", () => {
    const host = store.create(alice, hostInput());
    store.update(alice, host.id, hostInput({ name: "renamed", secret: {} }));
    expect(store.connection(alice, host.id).secret).toEqual(hostInput().secret);
  });

  it("forgets the host key when the address or port changes", () => {
    const host = store.create(alice, hostInput());
    store.trustHostKey(alice, host.id, "SHA256:test");
    expect(store.update(alice, host.id, hostInput({ name: "renamed" })).hostKey).toBe("SHA256:test");
    expect(store.update(alice, host.id, hostInput({ address: "10.0.0.6" })).hostKey).toBeNull();

    store.trustHostKey(alice, host.id, "SHA256:test");
    const otherPort = settings.ssh.defaultPort + 1;
    expect(store.update(alice, host.id, hostInput({ address: "10.0.0.6", port: otherPort })).hostKey).toBeNull();
  });

  it("copies the saved secret when a copy leaves it empty, and replaces it when filled", () => {
    const source = store.create(alice, hostInput());
    const kept = store.create(alice, hostInput({ name: "copy", secret: {}, copyFrom: source.id }));
    expect(store.connection(alice, kept.id).secret).toEqual(hostInput().secret);

    const method = AUTH_METHODS[0];
    const fresh = Object.fromEntries(method.fields.map((field) => [field.name, `${field.name}-other`]));
    const replaced = store.create(alice, hostInput({ name: "copy", secret: fresh, copyFrom: source.id }));
    expect(store.connection(alice, replaced.id).secret).toEqual(fresh);
    expect(store.connection(alice, source.id).secret).toEqual(hostInput().secret);
  });

  it("copies the host key only for the same address and port", () => {
    const source = store.create(alice, hostInput());
    store.trustHostKey(alice, source.id, "SHA256:test");
    expect(store.create(alice, hostInput({ name: "same", copyFrom: source.id })).hostKey).toBe("SHA256:test");
    expect(store.create(alice, hostInput({ address: "10.0.0.6", copyFrom: source.id })).hostKey).toBeNull();
    const otherPort = settings.ssh.defaultPort + 1;
    expect(store.create(alice, hostInput({ port: otherPort, copyFrom: source.id })).hostKey).toBeNull();
  });

  describe("MAC addresses", () => {
    const MAC = "0a:1b:2c:3d:4e:5f";

    it("keeps one in one form, and none for a blank one", () => {
      expect(store.create(alice, hostInput({ mac: "0A-1B-2C-3D-4E-5F" })).mac).toBe(MAC);
      expect(store.create(alice, hostInput({ mac: " " })).mac).toBeNull();
      expect(store.create(alice, hostInput()).mac).toBeNull();
    });

    it("refuses one that isn't a MAC address, saving nothing", () => {
      expect(() => store.create(alice, hostInput({ mac: "0a:1b:2c" }))).toThrow(HttpError);
      expect(store.list(alice)).toEqual([]);
    });

    it("keeps it through an update that leaves it out, and drops it when it is blank", () => {
      const host = store.create(alice, hostInput({ mac: MAC }));
      expect(store.update(alice, host.id, hostInput({ name: "renamed" })).mac).toBe(MAC);
      expect(store.update(alice, host.id, hostInput({ mac: "" })).mac).toBeNull();
    });

    it("copies it to a copy that leaves it out", () => {
      const source = store.create(alice, hostInput({ mac: MAC }));
      expect(store.create(alice, hostInput({ name: "copy", copyFrom: source.id })).mac).toBe(MAC);
    });

    it("saves one on its own, in one form, keeping the rest of the host", () => {
      const host = store.create(alice, hostInput());
      expect(store.setMac(alice, host.id, "0A-1B-2C-3D-4E-5F")).toEqual({ ...host, mac: MAC });
      expect(store.setMac(alice, host.id, "").mac).toBeNull();
    });

    it("saves none that isn't a MAC address, and none on another user's host", () => {
      const host = store.create(alice, hostInput({ mac: MAC }));
      expect(() => store.setMac(alice, host.id, "0a:1b")).toThrow(HttpError);
      expect(() => store.setMac(bob, host.id, "0a:1b:2c:3d:4e:60")).toThrow(HttpError);
      expect(store.get(alice, host.id).mac).toBe(MAC);
    });
  });

  it("refuses to copy another user's host", () => {
    const source = store.create(alice, hostInput());
    expect(() => store.create(bob, hostInput({ secret: {}, copyFrom: source.id }))).toThrow(HttpError);
    expect(store.list(bob)).toEqual([]);
  });

  /** The names in one group, in list order, after checking its positions run 0, 1, 2… */
  function groupOrder(userId: number, group: string): string[] {
    const rows = db
      .prepare("SELECT position FROM hosts WHERE user_id = ? AND group_name = ? ORDER BY position")
      .all(userId, group) as { position: number }[];
    expect(rows.map((row) => row.position)).toEqual(rows.map((_row, index) => index));
    return store.list(userId).filter((host) => host.group === group).map((host) => host.name);
  }

  function addHosts(group: string, names: string[]): number[] {
    return names.map((name) => store.create(alice, hostInput({ name, group })).id);
  }

  it("lists ungrouped hosts first, then the groups by name, adding each host at the end", () => {
    addHosts("second", ["c"]);
    addHosts("", ["z", "y"]);
    addHosts("first", ["b"]);
    expect(store.list(alice).map((host) => [host.group, host.name])).toEqual([
      ["", "z"],
      ["", "y"],
      ["first", "b"],
      ["second", "c"],
    ]);
  });

  it("trims group names, and treats a blank one as no group", () => {
    expect(store.create(alice, hostInput({ group: "  team  " })).group).toBe("team");
    expect(store.create(alice, hostInput({ group: "   " })).group).toBe("");
  });

  it("moves a host within its group, to the first and the last place", () => {
    const [a, , c] = addHosts("", ["a", "b", "c"]);
    store.move(alice, c, { group: "", index: 0 });
    expect(groupOrder(alice, "")).toEqual(["c", "a", "b"]);
    store.move(alice, a, { group: "", index: Number.MAX_SAFE_INTEGER });
    expect(groupOrder(alice, "")).toEqual(["c", "b", "a"]);
  });

  it("moves a host to another group, closing the gap it leaves", () => {
    const [a] = addHosts("", ["a", "b", "c"]);
    addHosts("team", ["x", "y"]);
    expect(store.move(alice, a, { group: "team", index: 1 }).group).toBe("team");
    expect(groupOrder(alice, "")).toEqual(["b", "c"]);
    expect(groupOrder(alice, "team")).toEqual(["x", "a", "y"]);
  });

  it("puts a host whose group changes in an update at the end of the new group", () => {
    const [a] = addHosts("", ["a", "b"]);
    addHosts("team", ["x"]);
    store.update(alice, a, hostInput({ name: "a", group: "team" }));
    expect(groupOrder(alice, "")).toEqual(["b"]);
    expect(groupOrder(alice, "team")).toEqual(["x", "a"]);
  });

  it("closes the gap a deleted host leaves", () => {
    const [, b] = addHosts("", ["a", "b", "c"]);
    store.delete(alice, b);
    expect(groupOrder(alice, "")).toEqual(["a", "c"]);
  });

  it("puts a copy right after its original when they share a group", () => {
    const [a] = addHosts("", ["a", "b"]);
    store.create(alice, hostInput({ name: "a copy", secret: {}, copyFrom: a }));
    expect(groupOrder(alice, "")).toEqual(["a", "a copy", "b"]);
  });

  it("refuses to move another user's host, or to a bad index", () => {
    const [a] = addHosts("", ["a"]);
    expect(() => store.move(bob, a, { group: "", index: 0 })).toThrow(HttpError);
    expect(() => store.move(alice, a, { group: "", index: -1 })).toThrow(HttpError);
    expect(() => store.move(alice, a, { group: "", index: "first" })).toThrow(HttpError);
  });

  it("refuses unknown sign-in methods, bad ports and missing fields", () => {
    expect(() => store.create(alice, hostInput({ authType: "no-such-method" }))).toThrow(HttpError);
    expect(() => store.create(alice, hostInput({ port: 0 }))).toThrow(HttpError);
    expect(() => store.create(alice, hostInput({ port: "abc" }))).toThrow(HttpError);
    expect(() => store.create(alice, hostInput({ name: " " }))).toThrow(HttpError);
    expect(() => store.create(alice, hostInput({ address: "a b" }))).toThrow(HttpError);
  });

  describe("its own key", () => {
    it("of a type that may not sign in is refused, on add and on edit", async () => {
      const keyed = keyMethod();
      const refused = refusedKey();
      if (!keyed || refused === null) return;
      const { method: withKey, keyName } = keyed;
      const good = await usableSecret(withKey, "good");
      const bad = { ...good, [keyName]: refused };
      expect(() => store.create(alice, hostInput({ authType: withKey.type, secret: bad }))).toThrow(HttpError);
      const host = store.create(alice, hostInput({ authType: withKey.type, secret: good }));
      expect(() => store.update(alice, host.id, hostInput({ authType: withKey.type, secret: bad }))).toThrow(HttpError);
      expect(store.connection(alice, host.id).secret).toEqual(good);
      expect(store.list(alice)).toHaveLength(1);
    });

    it("saved earlier, of another type, is kept while the form leaves it empty", async () => {
      const keyed = keyMethod();
      const refused = refusedKey();
      if (!keyed || refused === null) return;
      const { method: withKey, keyName } = keyed;
      const lenient = new HostStore(db, box, allowingKey(refused), credentials);
      const old = { ...(await usableSecret(withKey, "old")), [keyName]: refused };
      const host = lenient.create(alice, hostInput({ authType: withKey.type, secret: old }));
      const empty = Object.fromEntries(withKey.fields.map((field) => [field.name, ""]));
      store.update(alice, host.id, hostInput({ name: "renamed", authType: withKey.type, secret: empty }));
      expect(store.connection(alice, host.id).secret).toEqual(old);
    });
  });

  describe("with a credential", () => {
    const method = methodWithRequiredField();

    function credentialInput(mark: string): Record<string, unknown> {
      return { name: "deploy", authType: method.type, secret: secretOf(method, mark) };
    }

    it("signs in with the credential as it is when connecting", () => {
      const saved = credentials.create(alice, credentialInput("first"));
      const host = store.create(alice, hostInput({ credentialId: saved.id, secret: {} }));
      expect(host.credentialId).toBe(saved.id);
      expect(host.authType).toBe("");
      expect(store.connection(alice, host.id).method.type).toBe(method.type);
      expect(store.connection(alice, host.id).secret).toEqual(secretOf(method, "first"));

      credentials.update(alice, saved.id, credentialInput("second"));
      expect(store.connection(alice, host.id).secret).toEqual(secretOf(method, "second"));
    });

    it("drops the host's own secret, so signing in on its own again needs a new one", () => {
      const host = store.create(alice, hostInput({ authType: method.type, secret: secretOf(method, "own") }));
      const saved = credentials.create(alice, credentialInput("shared"));
      store.update(alice, host.id, hostInput({ credentialId: saved.id, secret: {} }));
      const row = db.prepare("SELECT secret FROM hosts WHERE id = ?").get(host.id) as { secret: string };
      expect(JSON.parse(box.open(row.secret))).toEqual({});

      const back = hostInput({ authType: method.type, secret: {} });
      expect(() => store.update(alice, host.id, back)).toThrow(HttpError);
      const view = store.update(alice, host.id, { ...back, secret: secretOf(method, "new") });
      expect(view.credentialId).toBeNull();
      expect(store.connection(alice, host.id).secret).toEqual(secretOf(method, "new"));
    });

    it("gives a copy no secret of its own to carry over", () => {
      const saved = credentials.create(alice, credentialInput("shared"));
      const source = store.create(alice, hostInput({ credentialId: saved.id }));
      const copy = store.create(alice, hostInput({ name: "copy", credentialId: saved.id, copyFrom: source.id }));
      expect(copy.credentialId).toBe(saved.id);
      const own = hostInput({ name: "own", authType: method.type, secret: {}, copyFrom: source.id });
      expect(() => store.create(alice, own)).toThrow(HttpError);
    });

    it("refuses another user's credential, or one that doesn't exist", () => {
      const bobs = credentials.create(bob, credentialInput("bob"));
      expect(() => store.create(alice, hostInput({ credentialId: bobs.id }))).toThrow(HttpError);
      expect(() => store.create(alice, hostInput({ credentialId: "abc" }))).toThrow(HttpError);
      expect(store.list(alice)).toEqual([]);
    });
  });
});
