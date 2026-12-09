import { api } from "./api";
import { field, h, messageOf } from "./dom";

/** The sign-in form, or on first run the form that creates the admin. */
export function showSignIn(root: HTMLElement, title: string, needsSetup: boolean, done: () => void): void {
  document.title = title;
  const error = h("p", { class: "error" });
  const username = h("input", { autocomplete: "username", required: true, autofocus: true });
  const password = h("input", {
    type: "password",
    autocomplete: needsSetup ? "new-password" : "current-password",
    required: true,
  });
  const form = h(
    "form",
    {
      class: "sign-in",
      onsubmit: async (event: Event) => {
        event.preventDefault();
        error.textContent = "";
        try {
          await api("POST", needsSetup ? "/api/setup" : "/api/login", {
            username: username.value,
            password: password.value,
          });
          done();
        } catch (err) {
          error.textContent = messageOf(err);
        }
      },
    },
    h("h1", {}, title),
    needsSetup ? h("p", {}, "Create the admin account to get started.") : null,
    field("Username", username),
    field("Password", password),
    h("button", { type: "submit", class: "primary" }, needsSetup ? "Create account" : "Sign in"),
    error,
  );
  root.replaceChildren(form);
  username.focus();
}
