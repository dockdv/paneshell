import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { Client, ConnectConfig } from "ssh2";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  AUTH_METHODS,
  authMethod,
  cleanSecret,
  savedValue,
  storedSecret,
  type AuthMethod,
  type AuthSecret,
  type SecretPrompt,
} from "../server/auth-methods.js";
import { HttpError } from "../server/errors.js";
import { SecretBox } from "../server/secret-box.js";

describe("sign-in methods", () => {
  it("have unique types", () => {
    const types = AUTH_METHODS.map((method) => method.type);
    expect(new Set(types).size).toBe(types.length);
  });

  it("are found by type, and unknown types are refused", () => {
    for (const method of AUTH_METHODS) expect(authMethod(method.type)).toBe(method);
    expect(() => authMethod("no-such-method")).toThrow(HttpError);
  });

  describe.each(AUTH_METHODS.map((method) => [method.type, method] as const))("%s", (_type, method) => {
    const filled = Object.fromEntries(method.fields.map((field) => [field.name, "value"]));

    it("keeps only its own fields", () => {
      expect(cleanSecret(method, { ...filled, stray: "dropped" })).toEqual(filled);
    });

    it("refuses a secret without a required field", () => {
      for (const missing of method.fields.filter((field) => field.required)) {
        const partial = { ...filled };
        delete partial[missing.name];
        expect(() => cleanSecret(method, partial)).toThrow(HttpError);
      }
    });

    it("accepts a secret without its optional fields", () => {
      const required = Object.fromEntries(
        method.fields.filter((field) => field.required).map((field) => [field.name, "value"]),
      );
      expect(cleanSecret(method, required)).toEqual(required);
    });

    it("shows a saved value by its name, and nothing for other names", () => {
      for (const { name } of method.fields) expect(savedValue({ method, secret: filled }, name)).toBe(filled[name]);
      for (const { name } of method.fields) expect(savedValue({ method, secret: {} }, name)).toBeNull();
      expect(savedValue({ method, secret: filled }, "no-such-field")).toBeNull();
      expect(savedValue({ method, secret: filled }, "toString")).toBeNull();
    });

    it("ties each value it goes with to a required field of its own", () => {
      for (const { goesWith, required } of method.fields.filter((field) => field.goesWith !== undefined)) {
        expect(required).toBe(false);
        expect(method.fields.find((field) => field.name === goesWith)?.required).toBe(true);
      }
    });

    it("names an optional passphrase field of its own for each key", () => {
      for (const { name, keyPair } of method.fields.filter((field) => field.keyPair !== undefined)) {
        const passphrase = method.fields.find((field) => field.name === keyPair?.passphrase);
        expect(passphrase?.required).toBe(false);
        expect(passphrase?.goesWith).toBe(name);
      }
    });

    describe("saving over a saved secret", () => {
      const box = new SecretBox(crypto.randomBytes(32));
      const saved = { authType: method.type, secret: storedSecret(box, method, filled, null) };
      const unreadable = { authType: method.type, secret: "unreadable" };
      const empty = Object.fromEntries(method.fields.map((field) => [field.name, ""]));
      const save = (input: Record<string, string | null>): unknown =>
        JSON.parse(box.open(storedSecret(box, method, input, saved)));

      it("keeps the saved value of each empty input when only an optional one is new", () => {
        expect(save(empty)).toEqual(filled);
        for (const { name } of method.fields.filter((field) => !field.required)) {
          expect(save({ ...empty, [name]: "new value" })).toEqual({ ...filled, [name]: "new value" });
        }
      });

      it("drops only the saved values that go with a replaced one", () => {
        for (const replaced of method.fields.filter((field) => field.required)) {
          const stays = method.fields.filter((field) => field.goesWith !== replaced.name);
          const expected = Object.fromEntries(stays.map((field) => [field.name, filled[field.name]]));
          expect(save({ ...empty, [replaced.name]: "new value" })).toEqual({
            ...expected,
            [replaced.name]: "new value",
          });
        }
      });

      it("removes an optional saved value sent as null, and refuses to remove a required one", () => {
        for (const field of method.fields) {
          const input = { ...empty, [field.name]: null };
          if (field.required) {
            expect(() => storedSecret(box, method, input, saved)).toThrow(HttpError);
          } else {
            const rest = { ...filled };
            delete rest[field.name];
            expect(save(input)).toEqual(rest);
          }
        }
      });

      it("keeps the sealed secret unopened when nothing changes", () => {
        const open = vi.spyOn(box, "open");
        expect(storedSecret(box, method, empty, saved)).toBe(saved.secret);
        expect(storedSecret(box, method, empty, unreadable)).toBe(unreadable.secret);
        expect(open).not.toHaveBeenCalled();
        open.mockRestore();
      });

      it("asks for every value again when a saved one it keeps can't be read", () => {
        for (const { name } of method.fields.filter((field) => !field.required)) {
          expect(() => storedSecret(box, method, { ...empty, [name]: "new value" }, unreadable)).toThrow(HttpError);
        }
      });

      it("needs no saved value when every value is new", () => {
        // A method without fields has nothing new to give: its save keeps the secret as it is.
        if (method.fields.length === 0) return;
        const renewed = Object.fromEntries(method.fields.map((field) => [field.name, "new value"]));
        expect(JSON.parse(box.open(storedSecret(box, method, renewed, unreadable)))).toEqual(renewed);
      });
    });
  });
});

type Next = (auth: unknown) => void;
type Handler = (authsLeft: string[] | null, partialSuccess: boolean, next: Next) => void;

const USERNAME = "someone";

/**
 * Applies a method to a stand-in client and drives its sign-in handler the
 * way ssh2 does. ask answers with the given list, or rejects with an error.
 */
function startSignIn(method: AuthMethod, secret: AuthSecret, answers: string[] | Error) {
  const client = Object.assign(new EventEmitter(), { end: vi.fn() });
  const errors: unknown[] = [];
  client.on("error", (error) => errors.push(error));
  const asked: SecretPrompt[][] = [];
  const config: ConnectConfig = { host: "server.test", username: USERNAME };
  method.apply(config, client as unknown as Client, secret, async (prompts) => {
    asked.push(prompts);
    if (answers instanceof Error) throw answers;
    return answers;
  });
  const handler = config.authHandler as unknown as Handler;
  const next = (authsLeft: string[] | null): Promise<unknown> =>
    new Promise((resolve) => handler(authsLeft, false, resolve));
  return { client, errors, asked, next, handler };
}

describe("password asked when connecting", () => {
  const method = authMethod("password-prompt");

  it("stores no secret", () => {
    expect(method.fields).toEqual([]);
    expect(cleanSecret(method, { password: "dropped" })).toEqual({});
  });

  it("starts with none, to learn what the server allows", async () => {
    const { next, asked } = startSignIn(method, {}, ["answer"]);
    expect(await next(null)).toEqual({ type: "none", username: USERNAME });
    expect(asked).toEqual([]);
  });

  it("asks one hidden password when the server offers only password", async () => {
    const { next, asked } = startSignIn(method, {}, ["answer"]);
    await next(null);
    expect(await next(["publickey", "password"])).toEqual({
      type: "password",
      username: USERNAME,
      password: "answer",
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(1);
    expect(asked[0][0].echo).toBe(false);
  });

  it("passes the server's own prompts through keyboard-interactive", async () => {
    const answers = ["first", "second"];
    const { next, asked } = startSignIn(method, {}, answers);
    await next(null);
    const auth = (await next(["keyboard-interactive", "password"])) as {
      type: string;
      prompt: (...args: unknown[]) => void;
    };
    expect(auth.type).toBe("keyboard-interactive");
    const prompts = [
      { prompt: "Password: ", echo: false },
      { prompt: "Code: ", echo: true },
    ];
    const finished = await new Promise((resolve) => auth.prompt("", "", "", prompts, resolve));
    expect(finished).toEqual(answers);
    expect(asked).toEqual([prompts]);
  });

  it("answers an empty keyboard-interactive round without asking", async () => {
    const { next, asked } = startSignIn(method, {}, ["unused"]);
    await next(null);
    const auth = (await next(["keyboard-interactive"])) as { prompt: (...args: unknown[]) => void };
    expect(await new Promise((resolve) => auth.prompt("", "", "", [], resolve))).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("gives up after one failed try", async () => {
    const { next, asked } = startSignIn(method, {}, ["wrong"]);
    await next(null);
    await next(["password"]);
    expect(await next(["password"])).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it("ends the connection with the error when the user cancels", async () => {
    const cancel = new Error("Sign-in cancelled");
    const { handler, client, errors } = startSignIn(method, {}, cancel);
    handler(null, false, () => {});
    handler(["password"], false, () => {});
    await vi.waitFor(() => expect(errors).toEqual([cancel]));
    expect(client.end).toHaveBeenCalled();
  });

  it("reports a server that takes no password", async () => {
    const { handler, client, errors } = startSignIn(method, {}, ["unused"]);
    handler(null, false, () => {});
    handler(["publickey"], false, () => {});
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(client.end).toHaveBeenCalled();
  });
});

describe("private key", () => {
  const method = authMethod("key");
  const passphrase = "key passphrase";
  let plainKey = "";
  let encryptedKey = "";

  beforeAll(() => {
    // The traditional PEM format, which ssh2 reads, plain and encrypted.
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    plainKey = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    encryptedKey = privateKey
      .export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase })
      .toString();
  });

  it("signs in with a plain key without asking", async () => {
    const { next, asked } = startSignIn(method, { privateKey: plainKey }, ["unused"]);
    await next(null);
    expect(await next(["publickey"])).toMatchObject({ type: "publickey", username: USERNAME });
    expect(asked).toEqual([]);
  });

  it("uses a saved passphrase without asking", async () => {
    const { next, asked } = startSignIn(method, { privateKey: encryptedKey, passphrase }, ["unused"]);
    await next(null);
    expect(await next(["publickey"])).toMatchObject({ type: "publickey", passphrase });
    expect(asked).toEqual([]);
  });

  it("asks once for the passphrase of an encrypted key", async () => {
    const { next, asked } = startSignIn(method, { privateKey: encryptedKey }, [passphrase]);
    await next(null);
    expect(await next(["publickey"])).toMatchObject({ type: "publickey", passphrase });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(1);
    expect(asked[0][0].echo).toBe(false);
  });

  it("ends the connection on a wrong passphrase", async () => {
    const { handler, client, errors } = startSignIn(method, { privateKey: encryptedKey }, [
      `not ${passphrase}`,
    ]);
    handler(null, false, () => {});
    handler(["publickey"], false, () => {});
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(client.end).toHaveBeenCalled();
  });
});
