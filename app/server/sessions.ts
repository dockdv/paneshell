import crypto from "node:crypto";
import type { Db } from "./db.js";
import type { ServerSettings } from "./server-settings.js";

const TOKEN_BYTES = 32;
const MS_PER_HOUR = 3_600_000;

/**
 * Sign-in sessions. Only a hash of each token is stored. Each gets its
 * expiry when created, from the sign-in lifetime in effect then.
 */
export class SessionStore {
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

  delete(token: string): void {
    this.db
      .prepare("DELETE FROM sessions WHERE token_hash = ?")
      .run(this.hash(token));
  }

  /** Signs a user out everywhere, except the session holding keepToken. */
  deleteForUser(userId: number, keepToken?: string): void {
    if (keepToken) {
      this.db
        .prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .run(userId, this.hash(keepToken));
    } else {
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    }
  }

  private hash(token: string): string {
    return crypto.createHash("sha256").update(token).digest("hex");
  }
}
