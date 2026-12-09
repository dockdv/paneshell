import type { Settings } from "./settings.js";

const MS_PER_MINUTE = 60_000;

/** Counts failed sign-ins per key and refuses more once the limit is hit. */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(private readonly settings: Settings) {}

  allowed(key: string): boolean {
    this.prune();
    const count = this.failures.get(key)?.length ?? 0;
    return count < this.settings.auth.loginAttempts.max;
  }

  fail(key: string): void {
    this.prune();
    const times = this.failures.get(key) ?? [];
    times.push(Date.now());
    this.failures.set(key, times);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  /** Drops failures older than the window, and keys with none left. */
  private prune(): void {
    const window = this.settings.auth.loginAttempts.windowMinutes * MS_PER_MINUTE;
    const since = Date.now() - window;
    for (const [key, times] of this.failures) {
      const recent = times.filter((time) => time > since);
      if (recent.length > 0) this.failures.set(key, recent);
      else this.failures.delete(key);
    }
  }
}
