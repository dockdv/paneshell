import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { api, ApiError } from "./api";
import { startApp } from "./app";
import { messageOf } from "./dom";
import { showSignIn } from "./sign-in";
import type { Me } from "./types";

const root = document.getElementById("root") as HTMLElement;

/** signedIn says the user has just come through the sign-in form. */
async function boot(signedIn = false): Promise<void> {
  try {
    startApp(root, await api<Me>("GET", "/api/me"), signedIn);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) {
      root.textContent = messageOf(error);
      return;
    }
    const { needsSetup, title } = await api<{ needsSetup: boolean; title: string }>("GET", "/api/setup");
    showSignIn(root, title, needsSetup, () => void boot(true));
  }
}

void boot();
