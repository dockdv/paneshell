import crypto from "node:crypto";
import type { Db } from "./db.js";
import { HttpError } from "./errors.js";
import type { Settings } from "./settings.js";

// scrypt output sizes for password hashes.
const SALT_BYTES = 16;
const HASH_BYTES = 64;

export interface User {
  id: number;
  username: string;
  isAdmin: boolean;
}

/** A user's terminal font, by its label in the settings, and font size. */
export interface TerminalChoice {
  font: string;
  fontSize: number;
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  is_admin: number;
  terminal_font: string | null;
  terminal_font_size: number | null;
  layout: string | null;
}

export class UserService {
  /** The hash an unknown username is checked against, made on first use. */
  private standInHash: Promise<string> | null = null;

  constructor(
    private readonly db: Db,
    private readonly terminal: Settings["terminal"],
  ) {}

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as {
      n: number;
    };
    return row.n;
  }

  list(): User[] {
    const rows = this.db
      .prepare("SELECT * FROM users ORDER BY username COLLATE NOCASE")
      .all() as UserRow[];
    return rows.map((row) => this.view(row));
  }

  get(id: number): User | null {
    const row = this.findRow(id);
    return row ? this.view(row) : null;
  }

  /** Creates the first account, an admin. Refused once any account exists. */
  async createFirstAdmin(username: string, password: string): Promise<User> {
    const name = this.checkUsername(username);
    this.checkPassword(password);
    const hash = await this.hash(password);
    const insertFirst = this.db.transaction(() => {
      if (this.count() > 0) throw new HttpError(409, "Setup is already done");
      return this.insert(name, hash, true);
    });
    return insertFirst();
  }

  async create(
    username: string,
    password: string,
    isAdmin: boolean,
  ): Promise<User> {
    const name = this.checkUsername(username);
    this.checkPassword(password);
    return this.insert(name, await this.hash(password), isAdmin);
  }

  /**
   * The user, when the password is theirs. An unknown username is checked
   * against a stand-in hash, so its answer takes as long as a wrong
   * password's, and the time can't tell which usernames exist.
   */
  async authenticate(username: string, password: string): Promise<User | null> {
    const row = this.db
      .prepare("SELECT * FROM users WHERE username = ?")
      .get(username.trim()) as UserRow | undefined;
    if (!row) {
      this.standInHash ??= this.hash(crypto.randomBytes(SALT_BYTES).toString("base64"));
      await this.verify(password, await this.standInHash);
      return null;
    }
    if (!(await this.verify(password, row.password_hash))) return null;
    return this.view(row);
  }

  /** Whether password is the user's own, as asked before showing a saved secret. */
  async confirmPassword(id: number, password: string): Promise<boolean> {
    return this.verify(password, this.requireRow(id).password_hash);
  }

  async setPassword(id: number, password: string): Promise<void> {
    this.checkPassword(password);
    this.requireRow(id);
    const hash = await this.hash(password);
    this.db
      .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
      .run(hash, id);
  }

  /**
   * Sets a new password when current is the user's own. Gives whether it
   * was, so the caller can count a wrong one against the sign-in limit.
   */
  async changeOwnPassword(
    id: number,
    current: string,
    next: string,
  ): Promise<boolean> {
    this.checkPassword(next);
    const row = this.requireRow(id);
    if (!(await this.verify(current, row.password_hash))) return false;
    await this.setPassword(id, next);
    return true;
  }

  /**
   * The user's terminal font and size. One never saved, or no longer
   * allowed by the settings, gives the settings' default.
   */
  terminalChoice(id: number): TerminalChoice {
    const row = this.requireRow(id);
    const font = this.terminal.fonts.find((offered) => offered.label === row.terminal_font) ?? this.terminal.fonts[0];
    const size = row.terminal_font_size;
    return {
      font: font.label,
      fontSize: this.allowedSize(size) ? size : this.terminal.fontSize,
    };
  }

  /** Saves the user's terminal font, which must be on offer, and a size within the limits. */
  setTerminalChoice(id: number, font: string, fontSize: unknown): TerminalChoice {
    this.requireRow(id);
    if (!this.terminal.fonts.some((offered) => offered.label === font)) {
      throw new HttpError(400, "That font isn't on offer");
    }
    if (!this.allowedSize(fontSize)) {
      throw new HttpError(
        400,
        `The font size must be a whole number from ${this.terminal.fontSizeMin} to ${this.terminal.fontSizeMax}`,
      );
    }
    this.db
      .prepare("UPDATE users SET terminal_font = ?, terminal_font_size = ? WHERE id = ?")
      .run(font, fontSize, id);
    return { font, fontSize };
  }

  /**
   * The user's saved tabs and panes, or null. The server keeps them as the
   * browser sent them; the browser checks them when it rebuilds the tabs.
   */
  layout(id: number): unknown {
    const saved = this.requireRow(id).layout;
    if (!saved) return null;
    try {
      return JSON.parse(saved) as unknown;
    } catch {
      return null;
    }
  }

  /** Saves the user's tabs and panes: an object, or null for none. */
  saveLayout(id: number, layout: unknown): void {
    this.requireRow(id);
    if (layout !== null && (typeof layout !== "object" || Array.isArray(layout))) {
      throw new HttpError(400, "The layout must be an object");
    }
    this.db
      .prepare("UPDATE users SET layout = ? WHERE id = ?")
      .run(layout === null ? null : JSON.stringify(layout), id);
  }

  /** Deletes an account with its hosts and sessions. The last admin stays. */
  delete(id: number): void {
    const row = this.requireRow(id);
    const admins = this.db
      .prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1")
      .get() as { n: number };
    if (row.is_admin && admins.n <= 1) {
      throw new HttpError(400, "The last admin can't be deleted");
    }
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
  }

  private insert(name: string, hash: string, isAdmin: boolean): User {
    try {
      const result = this.db
        .prepare(
          "INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(name, hash, isAdmin ? 1 : 0, Date.now());
      return { id: Number(result.lastInsertRowid), username: name, isAdmin };
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        throw new HttpError(409, "That username is taken");
      }
      throw error;
    }
  }

  private findRow(id: number): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as
      | UserRow
      | undefined;
  }

  private requireRow(id: number): UserRow {
    const row = this.findRow(id);
    if (!row) throw new HttpError(404, "User not found");
    return row;
  }

  private view(row: UserRow): User {
    return { id: row.id, username: row.username, isAdmin: row.is_admin === 1 };
  }

  private allowedSize(size: unknown): size is number {
    return (
      typeof size === "number" &&
      Number.isSafeInteger(size) &&
      size >= this.terminal.fontSizeMin &&
      size <= this.terminal.fontSizeMax
    );
  }

  private checkUsername(username: string): string {
    const name = username.trim();
    if (!name || /\s/.test(name)) {
      throw new HttpError(400, "A username can't be empty or contain spaces");
    }
    return name;
  }

  /** There is no password policy; only an empty password is refused. */
  private checkPassword(password: string): void {
    if (password === "") throw new HttpError(400, "A password can't be empty");
  }

  private async hash(password: string): Promise<string> {
    const salt = crypto.randomBytes(SALT_BYTES);
    const key = await this.scrypt(password, salt, HASH_BYTES);
    return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
  }

  private async verify(password: string, stored: string): Promise<boolean> {
    const [scheme, salt, key] = stored.split("$");
    if (scheme !== "scrypt" || !salt || !key) return false;
    const expected = Buffer.from(key, "base64");
    const actual = await this.scrypt(
      password,
      Buffer.from(salt, "base64"),
      expected.length,
    );
    return crypto.timingSafeEqual(actual, expected);
  }

  private scrypt(password: string, salt: Buffer, length: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      crypto.scrypt(password, salt, length, (error, key) =>
        error ? reject(error) : resolve(key),
      );
    });
  }
}
