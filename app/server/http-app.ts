import express, { type NextFunction, type Request, type Response } from "express";
import { AUTH_METHODS, savedValue, type SignIn } from "./auth-methods.js";
import { readCookie, SESSION_COOKIE } from "./cookies.js";
import type { CredentialStore } from "./credentials.js";
import { HttpError, messageOf } from "./errors.js";
import type { HostTransfer } from "./host-transfer.js";
import type { HostStore } from "./hosts.js";
import type { LoginLimiter } from "./login-limiter.js";
import type { PaneRegistry, PaneSession } from "./pane-sessions.js";
import type { ServerSettings } from "./server-settings.js";
import type { SessionStore } from "./sessions.js";
import type { Settings } from "./settings.js";
import { checkKeyType, checkSignInKey, generateKey, publicKeyOf, savedPublicKey } from "./ssh-keys.js";
import type { User, UserService } from "./users.js";
import { parseMac, ping, wake } from "./wake-on-lan.js";

export interface AppDeps {
  settings: Settings;
  serverSettings: ServerSettings;
  users: UserService;
  sessions: SessionStore;
  hosts: HostStore;
  credentials: CredentialStore;
  hostTransfer: HostTransfer;
  limiter: LoginLimiter;
  panes: PaneRegistry;
  webDir: string;
  trustProxy: string | number | undefined;
  /** The release version; empty when the build has none. */
  version: string;
  /** The name the UI shows: APP_TITLE when set, else app.title from the settings. */
  title: string;
}

/** Content types a write may use. A cross-site form can send neither. */
const WRITE_TYPES = ["application/json", "application/octet-stream"];

/** The one request that carries a whole export file, with its own size limit. */
const IMPORT_PATH = "/hosts/import";

const MS_PER_SECOND = 1000;

/** Each request's deadline for arriving whole, so the upload route can lift it. */
const arrivalDeadlines = new WeakMap<Request, ReturnType<typeof setTimeout>>();

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");
  if (deps.trustProxy !== undefined) app.set("trust proxy", deps.trustProxy);
  app.use(requestDeadline(deps.settings.server.requestTimeoutSeconds));
  app.use(securityHeaders);
  app.use("/api", apiRoutes(deps));
  app.use(express.static(deps.webDir));
  app.use(handleError);
  return app;
}

function apiRoutes(deps: AppDeps): express.Router {
  const { settings, serverSettings, users, sessions, hosts, credentials, hostTransfer, limiter, panes } = deps;
  const api = express.Router();
  api.use(sameSiteWrites);
  const json = express.json({ limit: "1mb" });
  const importJson = express.json({ limit: settings.transfer.maxImportBytes });
  const uploadIdle = uploadIdleDeadline(settings.sftp.uploadIdleSeconds);
  api.use((req, res, next) => (req.path === IMPORT_PATH ? importJson : json)(req, res, next));

  // Open to everyone: first-run setup and signing in.

  api.get("/setup", (_req, res) => {
    res.json({ needsSetup: users.count() === 0, title: deps.title });
  });

  api.post("/setup", async (req, res) => {
    const user = await users.createFirstAdmin(field(req, "username"), field(req, "password"));
    startSession(req, res, sessions, user.id);
    res.json(user);
  });

  api.post("/login", async (req, res) => {
    const username = field(req, "username");
    const user = await limitedCheck(limiter, limitKey(req, username), () =>
      users.authenticate(username, field(req, "password")),
    );
    if (!user) throw new HttpError(401, "Wrong username or password");
    startSession(req, res, sessions, user.id);
    res.json(user);
  });

  // Signing out leaves the user's panes running, to attach to on signing in again.
  api.post("/logout", (req, res) => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token) sessions.delete(token);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  // Everything below needs a signed-in user.

  api.use((req, res, next) => {
    const userId = sessions.userId(readCookie(req.headers.cookie, SESSION_COOKIE));
    const user = userId === null ? null : users.get(userId);
    if (!user) throw new HttpError(401, "Please sign in");
    res.locals.user = user;
    next();
  });

  api.get("/me", (_req, res) => {
    res.json({
      user: me(res),
      version: deps.version,
      title: deps.title,
      ui: settings.ui,
      layout: users.layout(me(res).id),
      terminal: {
        ...settings.terminal,
        scrollback: serverSettings.value("terminal.scrollback"),
        ...users.terminalChoice(me(res).id),
      },
      defaultPort: settings.ssh.defaultPort,
      maxUploadBytes: settings.sftp.maxUploadBytes,
      authMethods: AUTH_METHODS.map(({ type, label, fields }) => ({ type, label, fields })),
      keyTypes: settings.keys.types.map(({ label }) => label),
      wakePingIntervalSeconds: settings.wakeOnLan.pingIntervalSeconds,
    });
  });

  api.put("/me/terminal", (req, res) => {
    const fontSize = (req.body as Record<string, unknown> | undefined)?.fontSize;
    res.json(users.setTerminalChoice(me(res).id, field(req, "font"), fontSize));
  });

  api.put("/me/layout", (req, res) => {
    users.saveLayout(me(res).id, (req.body as Record<string, unknown> | undefined)?.layout);
    res.json({ ok: true });
  });

  // A wrong current password counts against the same limit as signing in,
  // so a sign-in cookie alone can't be used to guess the password.
  api.put("/me/password", async (req, res) => {
    const user = me(res);
    const changed = await limitedCheck(limiter, limitKey(req, user.username), () =>
      users.changeOwnPassword(user.id, field(req, "current"), field(req, "password")),
    );
    if (!changed) throw new HttpError(400, "Your current password is wrong");
    sessions.deleteForUser(user.id, readCookie(req.headers.cookie, SESSION_COOKIE));
    res.json({ ok: true });
  });

  api.get("/hosts", (_req, res) => {
    res.json(hosts.list(me(res).id));
  });

  api.post("/hosts", (req, res) => {
    res.json(hosts.create(me(res).id, req.body));
  });

  api.put("/hosts/:id", (req, res) => {
    res.json(hosts.update(me(res).id, idParam(req), req.body));
  });

  // The file carries every saved secret, so it needs the password as showing one does.
  api.post("/hosts/export", async (req, res) => {
    await confirmPassword(req, res);
    res.setHeader("Cache-Control", "no-store");
    res.json(await hostTransfer.export(me(res).id, field(req, "passphrase")));
  });

  api.post(IMPORT_PATH, async (req, res) => {
    res.json(await hostTransfer.import(me(res).id, req.body));
  });

  api.put("/hosts/:id/mac", (req, res) => {
    res.json(hosts.setMac(me(res).id, idParam(req), (req.body as Record<string, unknown> | undefined)?.mac));
  });

  api.put("/hosts/:id/move", (req, res) => {
    res.json(hosts.move(me(res).id, idParam(req), req.body));
  });

  api.delete("/hosts/:id", (req, res) => {
    hosts.delete(me(res).id, idParam(req));
    res.json({ ok: true });
  });

  /**
   * The signed-in user's own password, checked before a saved secret is
   * shown, unless this sign-in gave it within the confirm window. A right
   * one opens that window. A wrong one counts against the same limit as
   * signing in. None at all is only refused, so the page can ask for it.
   */
  const confirmPassword = async (req: Request, res: Response): Promise<void> => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (sessions.isConfirmed(token)) return;
    const password = field(req, "password");
    if (password === "") throw new HttpError(403, "Your password is needed");
    const user = me(res);
    const confirmed = await limitedCheck(limiter, limitKey(req, user.username), () =>
      users.confirmPassword(user.id, password),
    );
    if (!confirmed) throw new HttpError(403, "Wrong password");
    if (token) sessions.confirm(token);
  };

  // A saved secret, for its owner's own eyes: one value, when they ask to
  // see it, within a short window after giving their password. A sign-in
  // cookie alone is not enough.
  api.post("/hosts/:id/secret/:field", async (req, res) => {
    await confirmPassword(req, res);
    sendSecret(req, res, hosts.connection(me(res).id, idParam(req)));
  });

  // A public key isn't secret, so a saved key's needs no password.
  api.get("/hosts/:id/public-key", (req, res) => {
    sendPublicKey(res, signInPublicKey(hosts.connection(me(res).id, idParam(req)), settings));
  });

  api.delete("/hosts/:id/hostkey", (req, res) => {
    hosts.forgetHostKey(me(res).id, idParam(req));
    res.json({ ok: true });
  });

  // Wake-on-LAN, from this server. The MAC address comes with each wake,
  // and nothing saves it: the saved one changes only in the host form.
  api.post("/hosts/:id/wake", async (req, res) => {
    const host = hosts.get(me(res).id, idParam(req));
    const mac = parseMac((req.body as Record<string, unknown> | undefined)?.mac);
    if (mac === null) throw new HttpError(400, "Enter the MAC address of the host's network card");
    await wake(host.address, mac, settings.wakeOnLan);
    res.json({ mac });
  });

  api.get("/hosts/:id/ping", async (req, res) => {
    const host = hosts.get(me(res).id, idParam(req));
    res.json(await ping(host.address, settings.wakeOnLan));
  });

  api.get("/credentials", (_req, res) => {
    res.json(credentials.list(me(res).id));
  });

  api.post("/credentials", (req, res) => {
    res.json(credentials.create(me(res).id, req.body));
  });

  api.put("/credentials/:id", (req, res) => {
    res.json(credentials.update(me(res).id, idParam(req), req.body));
  });

  api.post("/credentials/:id/secret/:field", async (req, res) => {
    await confirmPassword(req, res);
    sendSecret(req, res, credentials.signIn(me(res).id, idParam(req)));
  });

  api.get("/credentials/:id/public-key", (req, res) => {
    sendPublicKey(res, signInPublicKey(credentials.signIn(me(res).id, idParam(req)), settings));
  });

  api.delete("/credentials/:id", (req, res) => {
    credentials.delete(me(res).id, idParam(req));
    res.json({ ok: true });
  });

  // A new key pair, for the user to save in a host or credential.
  api.post("/keys/generate", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await generateKey(settings.keys, req.body));
  });

  // The public key of a key typed into a form, before it is saved. A key
  // that may not sign in gets the reason instead, for the form to show.
  api.post("/keys/public", (req, res) => {
    const privateKey = field(req, "privateKey");
    checkKeyType(privateKey, settings.keys.signInTypes);
    sendPublicKey(res, publicKeyOf(privateKey, field(req, "passphrase")));
  });

  // The user closed a pane. A session already gone is fine, since the page
  // asks again until it gets an answer.
  api.delete("/panes/:id", (req, res) => {
    const attachment = (req.body as Record<string, unknown> | undefined)?.attachment;
    panes
      .find(me(res).id, String(req.params.id))
      ?.closeFrom(typeof attachment === "number" ? attachment : null);
    res.json({ ok: true });
  });

  // The MAC address of the network card a pane's connection reached, asked of the host over that connection.
  api.get("/panes/:id/mac", async (req, res) => {
    res.json(await paneOf(req, res, panes).findMac(settings.wakeOnLan.macLookup));
  });

  api.get("/panes/:id/download", async (req, res) => {
    const pane = paneOf(req, res, panes);
    await transfer(res, () => pane.download(text(req.query.path), res));
  });

  // A sign-in is checked before the upload's own limit replaces the deadline.
  api.post("/panes/:id/upload", uploadIdle, async (req, res) => {
    const pane = paneOf(req, res, panes);
    await transfer(res, () =>
      pane.upload(text(req.query.path), req, settings.sftp.maxUploadBytes),
    );
    res.json({ ok: true });
  });

  // Admins only: managing accounts.

  api.get("/users", adminOnly, (_req, res) => {
    res.json(users.list());
  });

  api.post("/users", adminOnly, async (req, res) => {
    const isAdmin = (req.body as Record<string, unknown> | undefined)?.isAdmin === true;
    res.json(await users.create(field(req, "username"), field(req, "password"), isAdmin));
  });

  api.put("/users/:id/password", adminOnly, async (req, res) => {
    const id = idParam(req);
    await users.setPassword(id, field(req, "password"));
    sessions.deleteForUser(id);
    res.json({ ok: true });
  });

  api.get("/server-settings", adminOnly, (_req, res) => {
    res.json(serverSettings.list());
  });

  // Running panes take the new values at once.
  api.put("/server-settings", adminOnly, (req, res) => {
    const saved = serverSettings.save((req.body as Record<string, unknown> | undefined)?.values);
    panes.refresh();
    res.json(saved);
  });

  api.delete("/users/:id", adminOnly, (req, res) => {
    const id = idParam(req);
    if (id === me(res).id) throw new HttpError(400, "You can't delete your own account");
    users.delete(id);
    panes.endForUser(id, "The account was deleted");
    // The database drops the sign-ins with the account. This also closes
    // the pane sockets that have no session yet, such as one still
    // connecting to a host.
    sessions.deleteForUser(id);
    res.json({ ok: true });
  });

  api.use(() => {
    throw new HttpError(404, "Not found");
  });

  return api;
}

function me(res: Response): User {
  return res.locals.user as User;
}

function adminOnly(_req: Request, res: Response, next: NextFunction): void {
  if (!me(res).isAdmin) throw new HttpError(403, "Only admins can do that");
  next();
}

function startSession(req: Request, res: Response, sessions: SessionStore, userId: number): void {
  const { token, expiresAt } = sessions.create(userId);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: req.secure,
    path: "/",
    expires: new Date(expiresAt),
  });
}

/** The key the sign-in limit counts failures under: the address and the username. */
function limitKey(req: Request, username: string): string {
  return `${req.ip}|${username.trim().toLowerCase()}`;
}

/**
 * Runs a password check under the sign-in limit. The attempt counts as
 * failed until the check passes: the check is slow, so guesses sent all at
 * once would otherwise all pass the limit. Gives what the check gives.
 */
async function limitedCheck<T>(limiter: LoginLimiter, key: string, check: () => Promise<T>): Promise<T> {
  if (!limiter.allowed(key)) {
    throw new HttpError(429, "Too many failed sign-ins. Try again later.");
  }
  limiter.fail(key);
  const result = await check();
  if (result) limiter.reset(key);
  return result;
}

/** Sends the one saved value the URL names. Nothing may keep a copy. */
function sendSecret(req: Request, res: Response, saved: SignIn): void {
  const value = savedValue(saved, String(req.params.field));
  if (value === null) throw new HttpError(404, "Nothing is saved here");
  res.setHeader("Cache-Control", "no-store");
  res.json({ value });
}

/** A saved key's public key, or the reason it may not sign in. */
function signInPublicKey(signIn: SignIn, settings: Settings): string {
  checkSignInKey(signIn, settings.keys.signInTypes);
  return savedPublicKey(signIn);
}

function sendPublicKey(res: Response, publicKey: string): void {
  res.setHeader("Cache-Control", "no-store");
  res.json({ publicKey });
}

/** The open pane named in the URL, if it belongs to this user. */
function paneOf(req: Request, res: Response, panes: PaneRegistry): PaneSession {
  const pane = panes.find(me(res).id, String(req.params.id));
  if (!pane) throw new HttpError(404, "That pane is closed");
  return pane;
}

/** Runs a file transfer, turning SFTP errors into messages the user can read. */
async function transfer(res: Response, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof HttpError || res.headersSent) throw error;
    throw new HttpError(400, messageOf(error));
  }
}

function field(req: Request, name: string): string {
  const value = (req.body as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : "";
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idParam(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw new HttpError(404, "Not found");
  return id;
}

/**
 * Drops the connection of a request that hasn't arrived whole within
 * seconds, so a client can't hold a connection by sending slowly. Only
 * the request is timed: a response, such as a download, may take as long
 * as it needs.
 */
export function requestDeadline(seconds: number): express.RequestHandler {
  return (req, res, next) => {
    const deadline = setTimeout(() => {
      if (!req.complete) req.socket.destroy();
    }, seconds * MS_PER_SECOND);
    arrivalDeadlines.set(req, deadline);
    // A body still arriving after the answer, which Node then reads and drops, stays timed.
    res.once("close", () => {
      if (req.complete) clearTimeout(deadline);
    });
    next();
  };
}

/**
 * An upload takes as long as its file needs, so it has no deadline.
 * Instead its connection is dropped once no data has arrived for seconds,
 * also while the SFTP server holds the upload back.
 */
export function uploadIdleDeadline(seconds: number): express.RequestHandler {
  return (req, _res, next) => {
    clearTimeout(arrivalDeadlines.get(req));
    req.setTimeout(seconds * MS_PER_SECOND, () => req.socket.destroy());
    // The limit ends with the body: answering may take longer, and the
    // connection may carry another request.
    req.once("end", () => req.socket.setTimeout(0));
    next();
  };
}

function sameSiteWrites(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === "GET" || req.method === "HEAD") return next();
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (!WRITE_TYPES.includes(type)) {
    throw new HttpError(415, "Requests that change data must send JSON");
  }
  next();
}

function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
}

function handleError(error: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = error instanceof HttpError ? error.status : statusOf(error);
  // An HttpError's message is meant for the user, whatever its status.
  // Anything else from 500 up is unexpected: logged, and not shown.
  const shown = error instanceof HttpError || status < 500;
  if (!shown) console.error(error);
  res.status(status).json({
    error: shown ? messageOf(error) : "Something went wrong on the server",
  });
}

/** The status a library error carries (body-parser sets one), else 500. */
function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 600 ? status : 500;
}
