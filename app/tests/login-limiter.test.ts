import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginLimiter } from "../server/login-limiter.js";
import { settings } from "./helpers.js";

const MS_PER_MINUTE = 60_000;

function failUntilBlocked(limiter: LoginLimiter, key: string): void {
  for (let i = 0; i < settings.auth.loginAttempts.max; i += 1) {
    expect(limiter.allowed(key)).toBe(true);
    limiter.fail(key);
  }
}

describe("LoginLimiter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("blocks a key after the configured number of failures", () => {
    const limiter = new LoginLimiter(settings);
    failUntilBlocked(limiter, "a");
    expect(limiter.allowed("a")).toBe(false);
    expect(limiter.allowed("b")).toBe(true);
  });

  it("allows the key again once the window has passed", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const limiter = new LoginLimiter(settings);
    failUntilBlocked(limiter, "a");
    vi.setSystemTime(Date.now() + settings.auth.loginAttempts.windowMinutes * MS_PER_MINUTE + 1);
    expect(limiter.allowed("a")).toBe(true);
  });

  it("clears failures after a successful sign-in", () => {
    const limiter = new LoginLimiter(settings);
    failUntilBlocked(limiter, "a");
    limiter.reset("a");
    expect(limiter.allowed("a")).toBe(true);
  });
});
