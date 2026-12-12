import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BASE_SCHEMA, openDatabase, upgrade, UPGRADES, type Db } from "../server/db.js";

function version(db: Db): number {
  return db.pragma("user_version", { simple: true }) as number;
}

/** A database in the layout from before any upgrade. */
function baseDb(): Db {
  const db = new Database(":memory:");
  db.exec(BASE_SCHEMA);
  return db;
}

function addUser(db: Db, username: string): number {
  return Number(
    db
      .prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, 'x', 0)")
      .run(username).lastInsertRowid,
  );
}

function addHost(db: Db, userId: number, name: string): void {
  db.prepare(
    `INSERT INTO hosts (user_id, name, address, port, username, auth_type, secret, created_at)
     VALUES (?, ?, 'h', 22, 'u', 'password', 's', 0)`,
  ).run(userId, name);
}

describe("database upgrades", () => {
  it("gives a new database every upgrade", () => {
    expect(version(openDatabase(":memory:"))).toBe(UPGRADES.length);
  });

  it("upgrades an old database, keeping its hosts ungrouped in name order per user", () => {
    const db = baseDb();
    const alice = addUser(db, "alice");
    const bob = addUser(db, "bob");
    for (const name of ["b", "C", "a"]) addHost(db, alice, name);
    addHost(db, bob, "z");

    upgrade(db);

    expect(version(db)).toBe(UPGRADES.length);
    const rows = db
      .prepare("SELECT user_id, name, group_name, position FROM hosts ORDER BY user_id, position")
      .all() as { user_id: number; name: string; group_name: string; position: number }[];
    expect(rows.filter((row) => row.user_id === alice).map((row) => [row.name, row.position])).toEqual([
      ["a", 0],
      ["b", 1],
      ["C", 2],
    ]);
    expect(rows.filter((row) => row.user_id === bob).map((row) => row.position)).toEqual([0]);
    expect(rows.every((row) => row.group_name === "")).toBe(true);
  });

  it("gives an old database an empty credential list, and its hosts no credential", () => {
    const db = baseDb();
    addHost(db, addUser(db, "alice"), "a");

    upgrade(db);

    expect(db.prepare("SELECT COUNT(*) AS n FROM credentials").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT credential_id FROM hosts").all()).toEqual([{ credential_id: null }]);
  });

  it("gives old users no saved layout, keeping the users", () => {
    const db = baseDb();
    addUser(db, "alice");

    upgrade(db);

    expect(db.prepare("SELECT username, layout FROM users").all()).toEqual([
      { username: "alice", layout: null },
    ]);
  });

  it("gives old users no terminal font or size, keeping the users", () => {
    const db = baseDb();
    addUser(db, "alice");

    upgrade(db);

    expect(db.prepare("SELECT username, terminal_font, terminal_font_size FROM users").all()).toEqual([
      { username: "alice", terminal_font: null, terminal_font_size: null },
    ]);
  });

  it("gives an old database no changed server settings", () => {
    const db = baseDb();
    addUser(db, "alice");

    upgrade(db);

    expect(db.prepare("SELECT COUNT(*) AS n FROM server_settings").get()).toEqual({ n: 0 });
  });

  it("leaves existing sign-ins needing the password to show secrets", () => {
    const db = baseDb();
    const userId = addUser(db, "alice");
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('t', ?, 0)").run(userId);

    upgrade(db);

    expect(db.prepare("SELECT confirmed_until FROM sessions").all()).toEqual([{ confirmed_until: null }]);
  });

  it("gives an old database's hosts no MAC address, keeping the hosts", () => {
    const db = baseDb();
    addHost(db, addUser(db, "alice"), "web");

    upgrade(db);

    expect(db.prepare("SELECT name, mac FROM hosts").all()).toEqual([{ name: "web", mac: null }]);
  });

  it("does nothing the second time", () => {
    const db = openDatabase(":memory:");
    upgrade(db);
    expect(version(db)).toBe(UPGRADES.length);
  });

  it("refuses a database from a newer version of the app", () => {
    const db = baseDb();
    db.pragma(`user_version = ${UPGRADES.length + 1}`);
    expect(() => upgrade(db)).toThrow();
  });
});
