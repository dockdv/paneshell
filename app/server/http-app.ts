import express, { type NextFunction, type Request, type Response } from "express";
import { AUTH_METHODS } from "./auth-methods.js";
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
import type { User, UserService } from "./users.js";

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

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");
  if (deps.trustProxy !== undefined) app.set("trust proxy", deps.trustProxy);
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
    const key = `${req.ip}|${username.trim().toLowerCase()}`;
    if (!limiter.allowed(key)) {
      throw new HttpError(429, "Too many failed sign-ins. Try again later.");
    }
    const user = await users.authenticate(username, field(req, "password"));
    if (!user) {
      limiter.fail(key);
      throw new HttpError(401, "Wrong username or password");
    }
    limiter.reset(key);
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
      layout: users.layout(me(res).id),
      terminal: {
        ...settings.terminal,
        scrollback: serverSettings.value("terminal.scrollback"),
        ...users.terminalChoice(me(res).id),
      },
      defaultPort: settings.ssh.defaultPort,
      maxUploadBytes: settings.sftp.maxUploadBytes,
      authMethods: AUTH_METHODS.map(({ type, label, fields }) => ({ type, label, fields })),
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

  api.put("/me/password", async (req, res) => {
    const user = me(res);
    await users.changeOwnPassword(user.id, field(req, "current"), field(req, "password"));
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

  api.post("/hosts/export", async (req, res) => {
    res.json(await hostTransfer.export(me(res).id, field(req, "passphrase")));
  });

  api.post(IMPORT_PATH, async (req, res) => {
    res.json(await hostTransfer.import(me(res).id, req.body));
  });

  api.put("/hosts/:id/move", (req, res) => {
    res.json(hosts.move(me(res).id, idParam(req), req.body));
  });

  api.delete("/hosts/:id", (req, res) => {
    hosts.delete(me(res).id, idParam(req));
    res.json({ ok: true });
  });

  api.delete("/hosts/:id/hostkey", (req, res) => {
    hosts.forgetHostKey(me(res).id, idParam(req));
    res.json({ ok: true });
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

  api.delete("/credentials/:id", (req, res) => {
    credentials.delete(me(res).id, idParam(req));
    res.json({ ok: true });
  });

  api.get("/panes/:id/download", async (req, res) => {
    const pane = paneOf(req, res, panes);
    await transfer(res, () => pane.download(text(req.query.path), res));
  });

  api.post("/panes/:id/upload", async (req, res) => {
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
  if (status >= 500) console.error(error);
  res.status(status).json({
    error: status >= 500 ? "Something went wrong on the server" : messageOf(error),
  });
}

/** The status a library error carries (body-parser sets one), else 500. */
function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 600 ? status : 500;
}
