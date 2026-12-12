import { authMethod, storedSecret, type AuthMethod, type AuthSecret, type SignIn } from "./auth-methods.js";
import type { Db } from "./db.js";
import { HttpError } from "./errors.js";
import type { SecretBox } from "./secret-box.js";
import type { Settings } from "./settings.js";
import { checkNewKey } from "./ssh-keys.js";

/** A credential as the browser sees it: never with its secret. */
export interface CredentialView {
  id: number;
  name: string;
  authType: string;
  /** The names of the hosts that sign in with it. */
  hosts: string[];
}

interface CredentialRow {
  id: number;
  user_id: number;
  name: string;
  auth_type: string;
  secret: string;
}

/**
 * Each user's saved credentials: a sign-in method and its secret, which
 * any of the user's hosts may use instead of their own. Every call is
 * scoped to the user who owns them.
 */
export class CredentialStore {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly settings: Settings,
  ) {}

  /** In name order. */
  list(userId: number): CredentialView[] {
    const rows = this.db
      .prepare("SELECT * FROM credentials WHERE user_id = ? ORDER BY name COLLATE NOCASE, id")
      .all(userId) as CredentialRow[];
    return rows.map((row) => this.view(row));
  }

  create(userId: number, input: unknown): CredentialView {
    const body = asObject(input);
    const name = this.name(body);
    const method = this.method(body.authType);
    checkNewKey(method, body.secret, this.settings.keys.signInTypes);
    const secret = storedSecret(this.box, method, body.secret, null);
    const result = this.db
      .prepare(
        "INSERT INTO credentials (user_id, name, auth_type, secret, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(userId, name, method.type, secret, Date.now());
    return this.view(this.row(userId, Number(result.lastInsertRowid)));
  }

  /** Empty secret inputs keep the saved secret, unless the method changes. */
  update(userId: number, id: number, input: unknown): CredentialView {
    const row = this.row(userId, id);
    const body = asObject(input);
    const name = this.name(body);
    const method = this.method(body.authType);
    checkNewKey(method, body.secret, this.settings.keys.signInTypes);
    const secret = storedSecret(this.box, method, body.secret, {
      authType: row.auth_type,
      secret: row.secret,
    });
    this.db
      .prepare("UPDATE credentials SET name = ?, auth_type = ?, secret = ? WHERE id = ? AND user_id = ?")
      .run(name, method.type, secret, id, userId);
    return this.view(this.row(userId, id));
  }

  /** Refused while hosts use it, since they would have no way to sign in. */
  delete(userId: number, id: number): void {
    this.row(userId, id);
    const users = this.hostNames(userId, id);
    if (users.length > 0) {
      throw new HttpError(
        409,
        `Used by ${users.join(", ")}. Choose another sign-in for those hosts first.`,
      );
    }
    this.db.prepare("DELETE FROM credentials WHERE id = ? AND user_id = ?").run(id, userId);
  }

  /** Throws unless the credential belongs to the user. */
  check(userId: number, id: number): void {
    this.row(userId, id);
  }

  signIn(userId: number, id: number): SignIn {
    const row = this.row(userId, id);
    return {
      method: authMethod(row.auth_type),
      secret: JSON.parse(this.box.open(row.secret)) as AuthSecret,
    };
  }

  private row(userId: number, id: number): CredentialRow {
    const row = this.db
      .prepare("SELECT * FROM credentials WHERE id = ? AND user_id = ?")
      .get(id, userId) as CredentialRow | undefined;
    if (!row) throw new HttpError(404, "Credential not found");
    return row;
  }

  private hostNames(userId: number, id: number): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM hosts WHERE user_id = ? AND credential_id = ? ORDER BY name COLLATE NOCASE, id",
      )
      .all(userId, id) as { name: string }[];
    return rows.map((row) => row.name);
  }

  /** A credential is a saved secret, so a method that stores none doesn't make one. */
  private method(type: unknown): AuthMethod {
    const method = authMethod(type);
    if (method.fields.length === 0) throw new HttpError(400, "A credential needs a password or key");
    return method;
  }

  private name(body: Record<string, unknown>): string {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new HttpError(400, "Name is required");
    return name;
  }

  private view(row: CredentialRow): CredentialView {
    return {
      id: row.id,
      name: row.name,
      authType: row.auth_type,
      hosts: this.hostNames(row.user_id, row.id),
    };
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
