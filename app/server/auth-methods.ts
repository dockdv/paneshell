// ssh2 is CommonJS: its runtime value comes in as the default import.
import ssh2 from "ssh2";
import type {
  AnyAuthMethod,
  AuthenticationType,
  AuthHandlerMiddleware,
  Client,
  ConnectConfig,
  Prompt,
} from "ssh2";
import { HttpError } from "./errors.js";
import type { SecretBox } from "./secret-box.js";

/** One secret a sign-in method needs, described so the browser can draw its input. */
export interface AuthField {
  name: string;
  label: string;
  input: "password" | "textarea";
  required: boolean;
  /** Shown in an empty input of a new host. */
  hint?: string;
}

export type AuthSecret = Record<string, string>;

/** One question for the user while signing in. echo is false for secrets. */
export interface SecretPrompt {
  prompt: string;
  echo: boolean;
}

/** Asks the user and resolves with one answer per prompt. Rejects when they cancel. */
export type AskUser = (prompts: SecretPrompt[]) => Promise<string[]>;

/**
 * A way to sign in to an SSH server. Each method declares the secret fields
 * it stores and applies them to a connection. A method may ask the user for
 * what it doesn't store. Adding a method means adding one object to
 * AUTH_METHODS; the form, validation and storage follow.
 */
export interface AuthMethod {
  readonly type: string;
  readonly label: string;
  readonly fields: readonly AuthField[];
  apply(config: ConnectConfig, client: Client, secret: AuthSecret, ask: AskUser): void;
}

const password: AuthMethod = {
  type: "password",
  label: "Password",
  fields: [{ name: "password", label: "Password", input: "password", required: true }],
  apply(config, client, secret) {
    config.password = secret.password;
    // Many servers ask for the password through keyboard-interactive.
    config.tryKeyboard = true;
    client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) =>
      finish(prompts.map(() => secret.password)),
    );
  },
};

/**
 * Nothing is stored. The server's own keyboard-interactive prompts are
 * shown to the user, so one-time codes work too. A server without them
 * gets a plain password, asked the way ssh asks it.
 */
const askedPassword: AuthMethod = {
  type: "password-prompt",
  label: "Password, asked when connecting",
  fields: [],
  apply(config, client, _secret, ask) {
    const username = config.username ?? "";
    signInOnce(config, client, async (authsLeft) => {
      if (authsLeft.includes("keyboard-interactive")) {
        return {
          type: "keyboard-interactive",
          username,
          prompt: (_name, _instructions, _lang, prompts, finish) => {
            if (prompts.length === 0) return finish([]);
            ask(prompts.map(secretPrompt)).then(finish, (error: unknown) => abort(client, error));
          },
        };
      }
      if (authsLeft.includes("password")) {
        const answers = await ask([{ prompt: `${username}@${config.host}'s password: `, echo: false }]);
        return { type: "password", username, password: answers[0] ?? "" };
      }
      throw new Error("The server doesn't accept a password");
    });
  },
};

/** An encrypted key without a saved passphrase asks for it on each connection. */
const privateKey: AuthMethod = {
  type: "key",
  label: "Private key",
  fields: [
    { name: "privateKey", label: "Private key", input: "textarea", required: true },
    {
      name: "passphrase",
      label: "Key passphrase",
      input: "password",
      required: false,
      hint: "Leave empty to type it when connecting",
    },
  ],
  apply(config, client, secret, ask) {
    const username = config.username ?? "";
    const key = secret.privateKey.replace(/\r\n/g, "\n");
    signInOnce(config, client, async (authsLeft) => {
      if (!authsLeft.includes("publickey")) throw new Error("The server doesn't accept a key");
      let passphrase = secret.passphrase;
      if (!passphrase && ssh2.utils.parseKey(key) instanceof Error) {
        const answers = await ask([{ prompt: "Passphrase for the private key: ", echo: false }]);
        passphrase = answers[0] ?? "";
      }
      if (ssh2.utils.parseKey(key, passphrase) instanceof Error) {
        throw new Error(
          passphrase ? "Wrong passphrase, or not a valid private key" : "Not a valid private key",
        );
      }
      return { type: "publickey", username, key, passphrase };
    });
  },
};

export const AUTH_METHODS: readonly AuthMethod[] = [password, askedPassword, privateKey];

export function authMethod(type: unknown): AuthMethod {
  const method = AUTH_METHODS.find((candidate) => candidate.type === type);
  if (!method) throw new HttpError(400, "Unknown sign-in method");
  return method;
}

/** Keeps only the method's own fields, and checks the required ones are filled. */
export function cleanSecret(method: AuthMethod, input: unknown): AuthSecret {
  const source = (input && typeof input === "object" ? input : {}) as Record<
    string,
    unknown
  >;
  const secret: AuthSecret = {};
  for (const field of method.fields) {
    const value = source[field.name];
    if (typeof value === "string" && value !== "") secret[field.name] = value;
    else if (field.required) throw new HttpError(400, `${field.label} is required`);
  }
  return secret;
}

/** What a connection signs in with. Stays on the server. */
export interface SignIn {
  method: AuthMethod;
  secret: AuthSecret;
}

/** A sealed secret as stored, with the method it belongs to. */
export interface SavedSecret {
  authType: string;
  secret: string;
}

/**
 * The sealed secret to store for a method. Empty inputs keep the saved
 * secret while the method stays the same; a new method needs its own.
 */
export function storedSecret(
  box: SecretBox,
  method: AuthMethod,
  input: unknown,
  saved: SavedSecret | null,
): string {
  if (saved && saved.authType === method.type && !hasValues(input)) return saved.secret;
  return box.seal(JSON.stringify(cleanSecret(method, input)));
}

function hasValues(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((entry) => typeof entry === "string" && entry !== "");
}

/** Chooses the sign-in to send, given the methods the server allows. */
type Attempt = (authsLeft: AuthenticationType[]) => Promise<AnyAuthMethod>;

/**
 * The ssh2 sign-in handler, as the library calls it: first with null, to
 * learn the server's methods by trying "none". next(false) gives up.
 */
type SignInHandler = (
  authsLeft: AuthenticationType[] | null,
  partialSuccess: boolean,
  next: (auth: AnyAuthMethod | false) => void,
) => void;

/**
 * Signs in with one attempt, which may wait for the user. A failed attempt
 * ends the sign-in, and the pane offers Reconnect. An error from the
 * attempt, such as a cancel, becomes the connection's error.
 */
function signInOnce(config: ConnectConfig, client: Client, attempt: Attempt): void {
  const username = config.username ?? "";
  let tried = false;
  const handler: SignInHandler = (authsLeft, _partialSuccess, next) => {
    if (authsLeft === null) return next({ type: "none", username });
    if (tried) return next(false);
    tried = true;
    attempt(authsLeft).then(next, (error: unknown) => abort(client, error));
  };
  // The published types leave out the first call's null and next(false).
  config.authHandler = handler as unknown as AuthHandlerMiddleware;
}

/** Ends a sign-in with an error, reported the way ssh2 reports its own. */
function abort(client: Client, error: unknown): void {
  client.emit("error", error instanceof Error ? error : new Error(String(error)));
  client.end();
}

function secretPrompt(prompt: Prompt): SecretPrompt {
  return { prompt: prompt.prompt, echo: prompt.echo === true };
}
