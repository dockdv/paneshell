import Database from "better-sqlite3";

export type Db = Database.Database;

export const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hosts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  port INTEGER NOT NULL,
  username TEXT NOT NULL,
  auth_type TEXT NOT NULL,
  secret TEXT NOT NULL,
  host_key TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS hosts_by_user ON hosts(user_id);
`;

type Upgrade = (db: Db) => void;

/**
 * Changes to the base schema, in order. SQLite's user_version holds how
 * many a database has had. A new database gets them all, so it takes the
 * same path as an old one. A shipped upgrade is never edited or reordered:
 * a change is always one more entry.
 */
export const UPGRADES: readonly Upgrade[] = [
  // Host groups and the user's own order. Hosts start ungrouped, in name order.
  (db) => {
    db.exec(`
      ALTER TABLE hosts ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE hosts ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
    `);
    const rows = db
      .prepare("SELECT id, user_id FROM hosts ORDER BY user_id, name COLLATE NOCASE, id")
      .all() as { id: number; user_id: number }[];
    const setPosition = db.prepare("UPDATE hosts SET position = ? WHERE id = ?");
    const next = new Map<number, number>();
    for (const row of rows) {
      const position = next.get(row.user_id) ?? 0;
      setPosition.run(position, row.id);
      next.set(row.user_id, position + 1);
    }
  },
  // Saved credentials, which hosts may sign in with instead of their own secret.
  (db) => {
    db.exec(`
      CREATE TABLE credentials (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        secret TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX credentials_by_user ON credentials(user_id);
      ALTER TABLE hosts ADD COLUMN credential_id INTEGER REFERENCES credentials(id);
    `);
  },
  // A saved layout of tabs and panes. Nothing reads it: upgrade 4 drops it.
  (db) => {
    db.exec("ALTER TABLE users ADD COLUMN layout TEXT");
  },
  (db) => {
    db.exec("ALTER TABLE users DROP COLUMN layout");
  },
  // Each user's terminal font and size. Empty means the defaults from the settings.
  (db) => {
    db.exec(`
      ALTER TABLE users ADD COLUMN terminal_font TEXT;
      ALTER TABLE users ADD COLUMN terminal_font_size INTEGER;
    `);
  },
  // Each user's tabs and panes, as the browser saved them. Empty means none.
  (db) => {
    db.exec("ALTER TABLE users ADD COLUMN layout TEXT");
  },
  // Settings an admin changed in the app, by their path in the settings file.
  (db) => {
    db.exec("CREATE TABLE server_settings (path TEXT PRIMARY KEY, value INTEGER NOT NULL)");
  },
  // Until when a sign-in may show saved secrets without asking for the password. Empty means it must ask.
  (db) => {
    db.exec("ALTER TABLE sessions ADD COLUMN confirmed_until INTEGER");
  },
  // The MAC address that wakes a host. Empty means none was given.
  (db) => {
    db.exec("ALTER TABLE hosts ADD COLUMN mac TEXT");
  },
];

/** Opens (and if needed creates) the database. ":memory:" gives a throwaway one. */
export function openDatabase(file: string): Db {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(BASE_SCHEMA);
  upgrade(db);
  return db;
}

/** Applies the upgrades the database hasn't had, each in its own transaction. */
export function upgrade(db: Db): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version > UPGRADES.length) {
    throw new Error(
      `The database has ${version} upgrades, but this version of the app knows only ${UPGRADES.length}. ` +
        "Run the newer version, or restore a backup.",
    );
  }
  UPGRADES.slice(version).forEach((step, offset) => {
    db.transaction(() => {
      step(db);
      db.pragma(`user_version = ${version + offset + 1}`);
    })();
  });
}
