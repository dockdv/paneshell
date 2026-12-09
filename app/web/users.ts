import { api } from "./api";
import { field, h, messageOf, submitForm } from "./dom";
import type { Me, User } from "./types";

/** The admin's settings section: the account list, with a form to add accounts. */
export function usersSection(me: Me): HTMLElement {
  const list = h("ul", { class: "user-list" });
  const username = h("input", { autocomplete: "off" });
  const password = h("input", { type: "password", autocomplete: "new-password" });
  const isAdmin = h("input", { type: "checkbox" });

  const refresh = async (): Promise<void> => {
    const users = await api<User[]>("GET", "/api/users");
    list.replaceChildren(
      ...users.map((user) =>
        h(
          "li",
          {},
          h("span", {}, user.isAdmin ? `${user.username} (admin)` : user.username),
          h("button", { type: "button", onclick: () => void resetPassword(user) }, "Reset password"),
          user.id === me.user.id
            ? null
            : h("button", { type: "button", class: "danger", onclick: () => void removeUser(user, refresh) }, "Delete"),
        ),
      ),
    );
  };

  refresh().catch((error) => alert(messageOf(error)));
  return h(
    "div",
    { class: "fields" },
    list,
    submitForm({
      submitLabel: "Add user",
      content: h(
        "div",
        { class: "fields" },
        h("h3", {}, "Add a user"),
        field("Username", username),
        field("Password", password),
        h("label", { class: "check" }, isAdmin, "Admin"),
      ),
      onSubmit: async () => {
        await api("POST", "/api/users", {
          username: username.value,
          password: password.value,
          isAdmin: isAdmin.checked,
        });
        username.value = "";
        password.value = "";
        isAdmin.checked = false;
        await refresh();
      },
    }),
  );
}

async function resetPassword(user: User): Promise<void> {
  const password = prompt(`New password for ${user.username}`);
  if (!password) return;
  try {
    await api("PUT", `/api/users/${user.id}/password`, { password });
    alert(`Password changed. ${user.username} is signed out everywhere.`);
  } catch (error) {
    alert(messageOf(error));
  }
}

async function removeUser(user: User, refresh: () => Promise<void>): Promise<void> {
  if (!confirm(`Delete ${user.username} and all their hosts and credentials?`)) return;
  try {
    await api("DELETE", `/api/users/${user.id}`);
    await refresh();
  } catch (error) {
    alert(messageOf(error));
  }
}

/** The settings section for the signed-in user's own account. */
export function accountSection(me: Me): HTMLElement {
  const current = h("input", { type: "password", autocomplete: "current-password", required: true });
  const next = h("input", { type: "password", autocomplete: "new-password", required: true });
  const done = h("p", { class: "note" });
  return h(
    "div",
    { class: "fields" },
    h("p", { class: "note" }, `Signed in as ${me.user.username}${me.user.isAdmin ? " (admin)" : ""}.`),
    submitForm({
      submitLabel: "Change password",
      content: h(
        "div",
        { class: "fields" },
        h("h3", {}, "Change your password"),
        field("Current password", current),
        field("New password", next),
        done,
      ),
      onSubmit: async () => {
        done.textContent = "";
        await api("PUT", "/api/me/password", { current: current.value, password: next.value });
        current.value = "";
        next.value = "";
        done.textContent = "Password changed. Your other sessions are signed out.";
      },
    }),
  );
}
