import crypto from "node:crypto";
import type { Db } from "./db.js";
import type { ServerSettings } from "./server-settings.js";

const TOKEN_BYTES = 32;
const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;

/** Someone to tell when a sign-in is ended. */
interface Watcher {
  userId: number;
  tokenHash: string;
  ended: () => void;
}

/**
 * Sign-in sessions. Only a hash of each token is stored. Each gets its
 * expiry when created, from the sign-in lifetime in effect then.
 */
export class SessionStore {
  private readonly watchers = new Set<Watcher>();

  constructor(
    private readonly db: Db,
    private readonly serverSettings: ServerSettings,
  ) {}

  create(userId: number): { token: string; expiresAt: number } {
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    const token = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
    const expiresAt =
      now + this.serverSettings.value("auth.sessionLifetimeHours") * MS_PER_HOUR;
    this.db
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
      )
      .run(this.hash(token), userId, expiresAt);
    return { token, expiresAt };
  }

  /** The user a token signs in, or null when it is unknown or expired. */
  userId(token: string | undefined): number | null {
    if (!token) return null;
    const row = this.db
      .prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
      .get(this.hash(token)) as
      | { user_id: number; expires_at: number }
      | undefined;
    if (!row || row.expires_at <= Date.now()) return null;
    return row.user_id;
  }

  /**
   * Lets the sign-in holding token show saved secrets without the password,
   * for the confirm window in effect now. The window runs from this call:
   * using it doesn't make it longer.
   */
  confirm(token: string): void {
    const until =
      Date.now() + this.serverSettings.value("auth.secretConfirmMinutes") * MS_PER_MINUTE;
    this.db
      .prepare("UPDATE sessions SET confirmed_until = ? WHERE token_hash = ?")
      .run(until, this.hash(token));
  }

  /** Whether the sign-in holding token may show saved secrets without the password. */
  isConfirmed(token: string | undefined): boolean {
    if (!token) return false;
    const row = this.db
      .prepare("SELECT confirmed_until FROM sessions WHERE token_hash = ?")
      .get(this.hash(token)) as { confirmed_until: number | null } | undefined;
    return row?.confirmed_until != null && row.confirmed_until > Date.now();
  }

  /**
   * Calls ended when the sign-in is ended by signing out or a password
   * change, so what it opened can be cut off. Reaching its expiry doesn't
   * count. Returns a function that stops watching.
   */
  watch(userId: number, token: string, ended: () => void): () => void {
    const watcher: Watcher = { userId, tokenHash: this.hash(token), ended };
    this.watchers.add(watcher);
    return () => void this.watchers.delete(watcher);
  }

  delete(token: string): void {
    const tokenHash = this.hash(token);
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    this.tell((watcher) => watcher.tokenHash === tokenHash);
  }

  /** Signs a user out everywhere, except the session holding keepToken. */
  deleteForUser(userId: number, keepToken?: string): void {
    const kept = keepToken ? this.hash(keepToken) : null;
    if (kept !== null) {
      this.db
        .prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .run(userId, kept);
    } else {
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    }
    this.tell((watcher) => watcher.userId === userId && watcher.tokenHash !== kept);
  }

  /** Tells the watchers that match. Each may stop watching when told, so they are picked first. */
  private tell(matches: (watcher: Watcher) => boolean): void {
    for (const watcher of [...this.watchers].filter(matches)) watcher.ended();
  }

  private hash(token: string): string {
    return crypto.createHash("sha256").update(token).digest("hex");
  }
}
