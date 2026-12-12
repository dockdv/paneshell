import {
  authMethod,
  storedSecret,
  type AuthMethod,
  type AuthSecret,
  type SignIn,
} from "./auth-methods.js";
import type { CredentialStore } from "./credentials.js";
import type { Db } from "./db.js";
import { HttpError } from "./errors.js";
import type { SecretBox } from "./secret-box.js";
import type { Settings } from "./settings.js";
import { checkNewKey } from "./ssh-keys.js";
import { parseMac } from "./wake-on-lan.js";

// The TCP port range.
const MAX_PORT = 65535;

/** A host as the browser sees it: never with its secret. */
export interface HostView {
  id: number;
  name: string;
  address: string;
  port: number;
  username: string;
  /** The host's own sign-in method; empty when it uses a credential. */
  authType: string;
  credentialId: number | null;
  hostKey: string | null;
  /** The sidebar group; empty for none. */
  group: string;
  /** The MAC address that wakes the host, as aa:bb:cc:dd:ee:ff; null for none. */
  mac: string | null;
}

/** What a connection needs, secret included. Stays on the server. */
export interface HostConnection {
  id: number;
  address: string;
  port: number;
  username: string;
  method: AuthMethod;
  secret: AuthSecret;
  hostKey: string | null;
}

interface HostRow {
  id: number;
  user_id: number;
  name: string;
  address: string;
  port: number;
  username: string;
  auth_type: string;
  secret: string;
  host_key: string | null;
  group_name: string;
  position: number;
  credential_id: number | null;
  mac: string | null;
}

interface HostFields {
  name: string;
  address: string;
  port: number;
  username: string;
  group: string;
  mac: string | null;
}

/** How a host signs in, as stored: a credential, or its own method and sealed secret. */
interface StoredSignIn {
  credentialId: number | null;
  authType: string;
  secret: string;
}

/**
 * Each user's saved hosts. Every call is scoped to the user who owns them.
 *
 * Hosts sit in groups, the empty group meaning none, in the user's own
 * order. Positions within a group always run 0, 1, 2… without gaps: every
 * change that adds, moves or removes a host renumbers the groups it touches.
 */
export class HostStore {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly settings: Settings,
    private readonly credentials: CredentialStore,
  ) {}

  /** Ungrouped hosts first, then the groups by name, each in the user's order. */
  list(userId: number): HostView[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM hosts WHERE user_id = ?
         ORDER BY group_name <> '', group_name COLLATE NOCASE, group_name, position, id`,
      )
      .all(userId) as HostRow[];
    return rows.map((row) => this.view(row));
  }

  /**
   * Adds a host at the end of its group. With copyFrom, the id of another
   * host of the same user, the new host is a copy: it takes over that
   * host's secret and host key the way an update would, its MAC address
   * unless the body gives one, and sits right after it when they share a
   * group.
   */
  create(userId: number, input: unknown): HostView {
    const body = asObject(input);
    const source = body.copyFrom == null ? null : this.row(userId, Number(body.copyFrom));
    const fields = this.fields(body, source);
    const signIn = this.storedSignIn(userId, source, body);
    const hostKey = source ? this.keptHostKey(source, fields) : null;
    const index =
      source && source.group_name === fields.group ? source.position + 1 : Number.MAX_SAFE_INTEGER;
    const id = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO hosts (user_id, name, address, port, username, auth_type, secret,
           credential_id, host_key, group_name, mac, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          fields.name,
          fields.address,
          fields.port,
          fields.username,
          signIn.authType,
          signIn.secret,
          signIn.credentialId,
          hostKey,
          fields.group,
          fields.mac,
          Date.now(),
        );
      const newId = Number(result.lastInsertRowid);
      this.place(userId, newId, fields.group, index);
      return newId;
    })();
    return this.view(this.row(userId, id));
  }

  /** Updates a host. A new group puts it at the end of that group. */
  update(userId: number, id: number, input: unknown): HostView {
    const row = this.row(userId, id);
    const body = asObject(input);
    const fields = this.fields(body, row);
    const signIn = this.storedSignIn(userId, row, body);
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE hosts SET name = ?, address = ?, port = ?, username = ?, auth_type = ?,
           secret = ?, credential_id = ?, host_key = ?, mac = ? WHERE id = ? AND user_id = ?`,
        )
        .run(
          fields.name,
          fields.address,
          fields.port,
          fields.username,
          signIn.authType,
          signIn.secret,
          signIn.credentialId,
          this.keptHostKey(row, fields),
          fields.mac,
          id,
          userId,
        );
      if (fields.group !== row.group_name) this.regroup(row, fields.group, Number.MAX_SAFE_INTEGER);
    })();
    return this.view(this.row(userId, id));
  }

  /**
   * Puts a host at index within a group, which may be another group or a
   * new one. An index past the end means the end.
   */
  move(userId: number, id: number, input: unknown): HostView {
    const row = this.row(userId, id);
    const body = asObject(input);
    const group = groupName(body.group);
    const index = Number(body.index);
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new HttpError(400, "Index must be a whole number from 0");
    }
    this.db.transaction(() => this.regroup(row, group, index))();
    return this.view(this.row(userId, id));
  }

  delete(userId: number, id: number): void {
    const row = this.row(userId, id);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM hosts WHERE id = ? AND user_id = ?").run(id, userId);
      this.renumber(userId, row.group_name);
    })();
  }

  trustHostKey(userId: number, id: number, fingerprint: string): void {
    this.row(userId, id);
    this.db
      .prepare("UPDATE hosts SET host_key = ? WHERE id = ? AND user_id = ?")
      .run(fingerprint, id, userId);
  }

  forgetHostKey(userId: number, id: number): void {
    this.row(userId, id);
    this.db
      .prepare("UPDATE hosts SET host_key = NULL WHERE id = ? AND user_id = ?")
      .run(id, userId);
  }

  /** Saves only the host's MAC address. Blank means none. */
  setMac(userId: number, id: number, value: unknown): HostView {
    this.row(userId, id);
    const mac = parseMac(value);
    this.db.prepare("UPDATE hosts SET mac = ? WHERE id = ? AND user_id = ?").run(mac, id, userId);
    return this.get(userId, id);
  }

  /** One host, as the browser sees it. */
  get(userId: number, id: number): HostView {
    return this.view(this.row(userId, id));
  }

  /** A host with a credential signs in with the credential as it is at connect time. */
  connection(userId: number, id: number): HostConnection {
    const row = this.row(userId, id);
    const { method, secret } =
      row.credential_id === null
        ? this.ownSignIn(row)
        : this.credentials.signIn(userId, row.credential_id);
    return {
      id: row.id,
      address: row.address,
      port: row.port,
      username: row.username,
      method,
      secret,
      hostKey: row.host_key,
    };
  }

  private row(userId: number, id: number): HostRow {
    const row = this.db
      .prepare("SELECT * FROM hosts WHERE id = ? AND user_id = ?")
      .get(id, userId) as HostRow | undefined;
    if (!row) throw new HttpError(404, "Host not found");
    return row;
  }

  /**
   * How a host signs in: with one of the user's credentials, or with its
   * own method and secret. previous is the saved host it follows, itself
   * on an update or the host it copies: empty secret inputs keep that
   * host's own secret while the method stays the same. A host with a
   * credential keeps no secret of its own, and its own method is empty.
   */
  private storedSignIn(
    userId: number,
    previous: HostRow | null,
    body: Record<string, unknown>,
  ): StoredSignIn {
    if (body.credentialId != null && body.credentialId !== "") {
      const credentialId = Number(body.credentialId);
      if (!Number.isSafeInteger(credentialId)) throw new HttpError(404, "Credential not found");
      this.credentials.check(userId, credentialId);
      return { credentialId, authType: "", secret: this.box.seal(JSON.stringify({})) };
    }
    const method = authMethod(body.authType);
    checkNewKey(method, body.secret, this.settings.keys.signInTypes);
    const saved = previous && { authType: previous.auth_type, secret: previous.secret };
    return {
      credentialId: null,
      authType: method.type,
      secret: storedSecret(this.box, method, body.secret, saved),
    };
  }

  private ownSignIn(row: HostRow): SignIn {
    return {
      method: authMethod(row.auth_type),
      secret: JSON.parse(this.box.open(row.secret)) as AuthSecret,
    };
  }

  /**
   * The host key a host keeps from the saved host it follows. A new
   * address or port drops it, since that key belongs to the other server.
   */
  private keptHostKey(previous: HostRow, fields: HostFields): string | null {
    const moved = fields.address !== previous.address || fields.port !== previous.port;
    return moved ? null : previous.host_key;
  }

  /** Places a host in a group, and closes the gap it leaves in its old group. */
  private regroup(row: HostRow, group: string, index: number): void {
    this.place(row.user_id, row.id, group, index);
    if (group !== row.group_name) this.renumber(row.user_id, row.group_name);
  }

  /** Puts one host at index in the group's order, and renumbers that group. */
  private place(userId: number, id: number, group: string, index: number): void {
    const ids = this.groupIds(userId, group).filter((other) => other !== id);
    ids.splice(Math.min(index, ids.length), 0, id);
    this.writeOrder(userId, group, ids);
  }

  private renumber(userId: number, group: string): void {
    this.writeOrder(userId, group, this.groupIds(userId, group));
  }

  private groupIds(userId: number, group: string): number[] {
    const rows = this.db
      .prepare("SELECT id FROM hosts WHERE user_id = ? AND group_name = ? ORDER BY position, id")
      .all(userId, group) as { id: number }[];
    return rows.map((row) => row.id);
  }

  private writeOrder(userId: number, group: string, ids: number[]): void {
    const statement = this.db.prepare(
      "UPDATE hosts SET group_name = ?, position = ? WHERE id = ? AND user_id = ?",
    );
    ids.forEach((id, position) => statement.run(group, position, id, userId));
  }

  /**
   * The plain fields of a host form. Without a MAC address it takes that
   * of previous, the saved host it follows; an empty one means none.
   */
  private fields(body: Record<string, unknown>, previous: HostRow | null = null): HostFields {
    const name = text(body.name).trim();
    const address = text(body.address).trim();
    const username = text(body.username).trim();
    if (!name) throw new HttpError(400, "Name is required");
    if (!address || /\s/.test(address)) {
      throw new HttpError(400, "Address must be a host name or IP address");
    }
    if (!username) throw new HttpError(400, "Username is required");
    return {
      name,
      address,
      username,
      port: this.port(body.port),
      group: groupName(body.group),
      mac: body.mac === undefined ? (previous?.mac ?? null) : parseMac(body.mac),
    };
  }

  private port(value: unknown): number {
    if (value === undefined || value === null || value === "") {
      return this.settings.ssh.defaultPort;
    }
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
      throw new HttpError(400, `Port must be a whole number from 1 to ${MAX_PORT}`);
    }
    return port;
  }

  private view(row: HostRow): HostView {
    return {
      id: row.id,
      name: row.name,
      address: row.address,
      port: row.port,
      username: row.username,
      authType: row.auth_type,
      credentialId: row.credential_id,
      hostKey: row.host_key,
      group: row.group_name,
      mac: row.mac,
    };
  }
}

/** A group name, trimmed. Missing or blank means no group. */
function groupName(value: unknown): string {
  return text(value).trim();
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
