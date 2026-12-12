import { api } from "./api";
import { field, h, messageOf, showDialog } from "./dom";
import { methodFields } from "./method-fields";
import type { CredentialView, Me } from "./types";

/**
 * The settings section with the user's saved credentials. Each opens its
 * own form; changed is called after every save or delete, so the host
 * list picks them up.
 */
export function credentialsSection(me: Me, changed: () => Promise<void>): HTMLElement {
  const list = h("ul", { class: "credential-list" });

  const refresh = async (): Promise<void> => {
    const credentials = await api<CredentialView[]>("GET", "/api/credentials");
    list.replaceChildren(
      ...(credentials.length === 0
        ? [h("li", { class: "empty" }, "No credentials yet.")]
        : credentials.map((credential) =>
            h(
              "li",
              {},
              h(
                "button",
                { type: "button", class: "credential-name", onclick: () => edit(credential) },
                credential.name,
              ),
              h("span", { class: "count" }, `${methodLabel(me, credential.authType)} · ${usage(credential)}`),
            ),
          )),
    );
  };

  const saved = async (): Promise<void> => {
    await refresh();
    await changed();
  };

  const edit = (credential: CredentialView | null): void => editCredential(me, credential, saved);

  refresh().catch((error) => alert(messageOf(error)));
  return h(
    "div",
    { class: "fields" },
    h("p", { class: "note" }, "Hosts can sign in with a saved credential instead of their own secret."),
    list,
    h(
      "div",
      { class: "actions" },
      h("span", { class: "spacer" }),
      h("button", { type: "button", class: "primary", onclick: () => edit(null) }, "Add credential"),
    ),
  );
}

/** The form for one credential, or for a new one. */
function editCredential(me: Me, credential: CredentialView | null, saved: () => Promise<void>): void {
  const name = h("input", { value: credential?.name, required: true, autocomplete: "off" });
  // A credential is a saved secret: methods that store none aren't offered.
  const storing = me.authMethods.filter((method) => method.fields.length > 0);
  const savedUrl = credential && `/api/credentials/${credential.id}`;
  const sign = methodFields(storing, me.keyTypes, credential?.authType ?? null, savedUrl);
  const extraButtons = credential
    ? [
        h(
          "button",
          { type: "button", class: "danger", onclick: () => void remove(credential, dialog, saved) },
          "Delete",
        ),
      ]
    : [];

  const dialog = showDialog({
    fixedSize: true,
    title: credential ? `Edit ${credential.name}` : "Add a credential",
    content: h(
      "div",
      { class: "fields" },
      field("Name", name),
      sign.element,
    ),
    extraButtons,
    onSubmit: async () => {
      const body = { name: name.value, authType: sign.authType(), secret: sign.secret() };
      if (credential) await api("PUT", `/api/credentials/${credential.id}`, body);
      else await api("POST", "/api/credentials", body);
      await saved();
    },
  });
}

async function remove(
  credential: CredentialView,
  dialog: HTMLDialogElement,
  saved: () => Promise<void>,
): Promise<void> {
  // The server refuses too, should a host have picked it since the form opened.
  if (credential.hosts.length > 0) {
    alert(
      `${credential.name} is used by ${credential.hosts.join(", ")}. Choose another sign-in for those hosts first.`,
    );
    return;
  }
  if (!confirm(`Delete ${credential.name}?`)) return;
  try {
    await api("DELETE", `/api/credentials/${credential.id}`);
    dialog.close();
    await saved();
  } catch (error) {
    alert(messageOf(error));
  }
}

function methodLabel(me: Me, type: string): string {
  return me.authMethods.find((method) => method.type === type)?.label ?? type;
}

function usage(credential: CredentialView): string {
  const count = credential.hosts.length;
  if (count === 0) return "not used";
  return count === 1 ? "1 host" : `${count} hosts`;
}
