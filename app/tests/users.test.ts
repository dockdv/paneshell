import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../server/errors.js";
import { UserService } from "../server/users.js";
import { memoryDb, settings, validPassword } from "./helpers.js";

const terminal = settings.terminal;

/** A label longer than every offered one, so it can't be on offer. */
function unofferedLabel(): string {
  return terminal.fonts.map((font) => font.label).join("|") + "|";
}

describe("UserService", () => {
  let users: UserService;

  beforeEach(() => {
    users = new UserService(memoryDb(), settings.terminal);
  });

  it("creates the first admin only once", async () => {
    const admin = await users.createFirstAdmin("alice", validPassword());
    expect(admin.isAdmin).toBe(true);
    await expect(users.createFirstAdmin("bob", validPassword())).rejects.toThrow(HttpError);
    expect(users.count()).toBe(1);
  });

  it("refuses only an empty password", async () => {
    await expect(users.create("bob", "", false)).rejects.toThrow(HttpError);
    await expect(users.create("bob", "x", false)).resolves.toMatchObject({ username: "bob" });
  });

  it("refuses empty usernames and usernames with spaces", async () => {
    await expect(users.create("  ", validPassword(), false)).rejects.toThrow(HttpError);
    await expect(users.create("a b", validPassword(), false)).rejects.toThrow(HttpError);
  });

  it("signs in only with the right password", async () => {
    await users.create("bob", validPassword(), false);
    expect(await users.authenticate("bob", validPassword())).toMatchObject({ username: "bob" });
    expect(await users.authenticate("bob", `${validPassword()}x`)).toBeNull();
    expect(await users.authenticate("nobody", validPassword())).toBeNull();
  });

  it("checks a password as much for an unknown username as for a known one", async () => {
    await users.create("bob", validPassword(), false);
    // The first unknown username also makes the stand-in hash.
    await users.authenticate("nobody", validPassword());
    const scrypt = vi.spyOn(crypto, "scrypt");
    try {
      await users.authenticate("bob", `${validPassword()}x`);
      const known = scrypt.mock.calls.length;
      await users.authenticate("nobody", validPassword());
      expect(known).toBeGreaterThan(0);
      expect(scrypt.mock.calls.length - known).toBe(known);
    } finally {
      scrypt.mockRestore();
    }
  });

  it("treats usernames without regard to case", async () => {
    await users.create("Bob", validPassword(), false);
    await expect(users.create("bob", validPassword(), false)).rejects.toThrow(HttpError);
    expect(await users.authenticate("BOB", validPassword())).not.toBeNull();
  });

  it("confirms only the user's own password", async () => {
    const bob = await users.create("bob", validPassword(), false);
    const carol = await users.create("carol", `${validPassword()}2`, false);
    expect(await users.confirmPassword(bob.id, validPassword())).toBe(true);
    expect(await users.confirmPassword(bob.id, `${validPassword()}2`)).toBe(false);
    expect(await users.confirmPassword(carol.id, validPassword())).toBe(false);
    expect(await users.confirmPassword(bob.id, "")).toBe(false);
  });

  it("changes a password only when the current one is right", async () => {
    const bob = await users.create("bob", validPassword(), false);
    const next = `${validPassword()}2`;
    expect(await users.changeOwnPassword(bob.id, "wrong", next)).toBe(false);
    expect(await users.authenticate("bob", validPassword())).not.toBeNull();
    expect(await users.changeOwnPassword(bob.id, validPassword(), next)).toBe(true);
    expect(await users.authenticate("bob", next)).not.toBeNull();
    expect(await users.authenticate("bob", validPassword())).toBeNull();
  });

  it("refuses an empty new password, even with the right current one", async () => {
    const bob = await users.create("bob", validPassword(), false);
    await expect(users.changeOwnPassword(bob.id, validPassword(), "")).rejects.toThrow(HttpError);
    expect(await users.authenticate("bob", validPassword())).not.toBeNull();
  });

  it("keeps at least one admin", async () => {
    const admin = await users.createFirstAdmin("alice", validPassword());
    expect(() => users.delete(admin.id)).toThrow(HttpError);
    const second = await users.create("carol", validPassword(), true);
    users.delete(admin.id);
    expect(users.get(admin.id)).toBeNull();
    expect(users.get(second.id)).not.toBeNull();
  });

  it("gives the default terminal font and size until the user picks one", async () => {
    const alice = await users.createFirstAdmin("alice", validPassword());
    expect(users.terminalChoice(alice.id)).toEqual({ font: terminal.fonts[0].label, fontSize: terminal.fontSize });
  });

  it("saves a terminal font and size the settings allow", async () => {
    const alice = await users.createFirstAdmin("alice", validPassword());
    const last = terminal.fonts[terminal.fonts.length - 1].label;
    for (const fontSize of [terminal.fontSizeMin, terminal.fontSizeMax]) {
      expect(users.setTerminalChoice(alice.id, last, fontSize)).toEqual({ font: last, fontSize });
      expect(users.terminalChoice(alice.id)).toEqual({ font: last, fontSize });
    }
  });

  it("refuses a font not on offer, and a size outside the limits or not whole", async () => {
    const alice = await users.createFirstAdmin("alice", validPassword());
    const font = terminal.fonts[0].label;
    expect(() => users.setTerminalChoice(alice.id, unofferedLabel(), terminal.fontSize)).toThrow(HttpError);
    for (const size of [terminal.fontSizeMin - 1, terminal.fontSizeMax + 1, terminal.fontSize + 0.5, String(terminal.fontSize), null]) {
      expect(() => users.setTerminalChoice(alice.id, font, size)).toThrow(HttpError);
    }
    expect(users.terminalChoice(alice.id)).toEqual({ font, fontSize: terminal.fontSize });
  });

  it("falls back to the defaults when the saved font and size are no longer allowed", async () => {
    const db = memoryDb();
    const extra = { label: unofferedLabel(), family: "monospace" };
    const wider = new UserService(db, { ...terminal, fonts: [...terminal.fonts, extra], fontSizeMax: terminal.fontSizeMax + 1 });
    const alice = await wider.createFirstAdmin("alice", validPassword());
    wider.setTerminalChoice(alice.id, extra.label, terminal.fontSizeMax + 1);

    expect(new UserService(db, terminal).terminalChoice(alice.id)).toEqual({
      font: terminal.fonts[0].label,
      fontSize: terminal.fontSize,
    });
  });

  it("has no layout until one is saved, then gives it back as saved", async () => {
    const alice = await users.createFirstAdmin("alice", validPassword());
    const layout = { tabs: [{ flex: "", pane: { kind: "terminal", hostId: 1, paneId: "p" } }], active: 0 };

    expect(users.layout(alice.id)).toBeNull();
    users.saveLayout(alice.id, layout);
    expect(users.layout(alice.id)).toEqual(layout);
    users.saveLayout(alice.id, null);
    expect(users.layout(alice.id)).toBeNull();
  });

  it("refuses a layout that isn't an object", async () => {
    const alice = await users.createFirstAdmin("alice", validPassword());
    for (const layout of [undefined, "tabs", 1, []]) {
      expect(() => users.saveLayout(alice.id, layout)).toThrow(HttpError);
    }
  });

  it("keeps each user's layout apart", async () => {
    const alice = await users.createFirstAdmin("alice", validPassword());
    const bob = await users.create("bob", validPassword(), false);

    users.saveLayout(alice.id, { tabs: [], active: 0 });

    expect(users.layout(bob.id)).toBeNull();
  });
});
