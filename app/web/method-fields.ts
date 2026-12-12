import { api } from "./api";
import { withPassword } from "./confirm-password";
import { field, h, messageOf, showDialog } from "./dom";
import type { AuthField, AuthMethodInfo, KeyPair } from "./types";

// How many fields with buttons by their title there have been, so each gets its own id.
let titledFields = 0;

type SecretInput = HTMLInputElement | HTMLTextAreaElement;

/** Reads one saved value by its URL. Null when the user cancels. */
type ReadSaved = (url: string) => Promise<string | null>;

/** One input. */
interface SecretField {
  element: HTMLElement;
  control: SecretInput;
  /** All it holds. */
  text(): string;
  /** What the user put in: empty for a saved value that is only shown. */
  value(): string;
  /** Whether the user asked to remove the saved value. */
  removed(): boolean;
}

/** The public key box under a key field. */
interface PublicKeyField {
  element: HTMLElement;
  /** Reads the public key of what the key field holds, or of the saved key. */
  refresh(): Promise<void>;
  /** Shows a public key the page already has. */
  show(publicKey: string): void;
}

/** The sign-in method choice and the secret inputs of the chosen method. */
export interface MethodFields {
  element: HTMLElement;
  authType(): string;
  /** Each input by name: empty keeps the saved value, null removes it. */
  secret(): Record<string, string | null>;
}

/**
 * Draws the method choice and the inputs its declared fields ask for.
 * savedType is the method of the secret saved on the server, if any:
 * while that method is chosen, an input left empty keeps its saved value.
 * savedUrl is where the saved sign-in is read: each value at
 * secret/<name>, for the eyes that show them, and its key's public key at
 * public-key. Null when nothing is saved. A key field also offers to
 * generate a key of one of keyTypes, and shows its public key.
 */
export function methodFields(
  methods: AuthMethodInfo[],
  keyTypes: string[],
  savedType: string | null,
  savedUrl: string | null,
): MethodFields {
  const authType = h(
    "select",
    {},
    ...methods.map((method) =>
      h("option", { value: method.type, selected: method.type === savedType }, method.label),
    ),
  );
  const secretArea = h("div", { class: "fields" });
  const inputs = new Map<string, SecretField>();

  // Puts a value in a field as if typed. A saved value the user chose to remove stays removed.
  const put = (name: string, value: string): void => {
    const input = inputs.get(name);
    if (!input || input.removed()) return;
    input.control.value = value;
    input.control.dispatchEvent(new Event("input"));
  };

  const render = (): void => {
    const method = methods.find((candidate) => candidate.type === authType.value);
    const fields = method?.fields ?? [];
    const saved = method?.type === savedType;
    // An optional value goes with the required one it belongs to, such as a passphrase with its key.
    const placeholder = (spec: AuthField): string => {
      if (!saved) return spec.hint ?? (spec.required ? "" : "Optional");
      const owner = fields.find((candidate) => candidate.name === spec.goesWith);
      return owner
        ? `Kept if empty, unless the ${owner.label.toLowerCase()} changes`
        : "Leave empty to keep the saved value";
    };
    // A key field reads its public key once every input is drawn, since it uses the passphrase's.
    const publicKeys: { spec: AuthField; view: PublicKeyField }[] = [];
    inputs.clear();
    secretArea.replaceChildren(
      ...fields.flatMap((spec) => {
        const control: SecretInput =
          spec.input === "textarea"
            ? h("textarea", { rows: 6, spellcheck: "false" })
            : h("input", { type: "password", autocomplete: "new-password", spellcheck: "false" });
        control.placeholder = placeholder(spec);
        const keyPair = spec.keyPair;
        const view = keyPair && publicKeyField(
          () => ({
            privateKey: inputs.get(spec.name)?.text() ?? "",
            passphrase: inputs.get(keyPair.passphrase)?.text() ?? "",
          }),
          saved && savedUrl !== null ? `${savedUrl}/public-key` : null,
        );
        const generate = keyPair && view && h(
          "button",
          {
            type: "button",
            class: "link",
            onclick: async () => {
              const made = await askNewKey(keyTypes, saved);
              if (!made) return;
              put(spec.name, made.privateKey);
              put(keyPair.passphrase, made.passphrase);
              view.show(made.publicKey);
            },
          },
          "Generate…",
        );
        const input =
          saved && savedUrl !== null
            ? savedField(spec, control, `${savedUrl}/secret/${spec.name}`, [generate])
            : plainField(spec, control, [generate]);
        inputs.set(spec.name, input);
        if (!view) return [input.element];
        publicKeys.push({ spec, view });
        return [input.element, view.element];
      }),
    );
    for (const { spec, view } of publicKeys) {
      const update = (): void => void view.refresh();
      inputs.get(spec.name)?.control.addEventListener("change", update);
      if (spec.keyPair) inputs.get(spec.keyPair.passphrase)?.control.addEventListener("change", update);
      update();
    }
  };
  authType.addEventListener("change", render);
  render();

  // With a new secret, a saved one that is shown goes along: the server
  // drops a saved value whose own required one is replaced.
  const secret = (): Record<string, string | null> => {
    const isNew = [...inputs.values()].some(({ value }) => value() !== "");
    return Object.fromEntries(
      [...inputs].map(([name, input]) => [name, input.removed() ? null : isNew ? input.text() : ""]),
    );
  };

  return {
    element: h("div", { class: "fields" }, field("Sign in with", authType), secretArea),
    authType: () => authType.value,
    secret,
  };
}

/** An input under its title. Buttons, if any, sit beside the title. */
function plainField(spec: AuthField, control: SecretInput, buttons: (Node | null | undefined)[]): SecretField {
  const text = (): string => control.value;
  const element = buttons.some(Boolean) ? titled(spec.label, control, buttons) : field(spec.label, control);
  return { element, control, text, value: text, removed: () => false };
}

/** A control under a title row that holds buttons. */
function titled(label: string, control: HTMLElement, buttons: (Node | null | undefined)[]): HTMLElement {
  // The buttons are outside the label: inside, a click on the title would press them.
  control.id = `titled-${++titledFields}`;
  return h(
    "div",
    { class: "secret-field" },
    h("div", { class: "secret-title" }, h("label", { for: control.id }, label), ...buttons),
    control,
  );
}

/**
 * The public key of the key in a key field, read-only, with a button that
 * copies it. It follows what the key field holds; while that is empty, it
 * shows the saved key's from savedUrl, if any. A key it can't read shows
 * why.
 */
function publicKeyField(
  keyOf: () => { privateKey: string; passphrase: string },
  savedUrl: string | null,
): PublicKeyField {
  const box = h("textarea", { rows: 3, readonly: true, spellcheck: "false", class: "public-key" });
  const note = h("p", { class: "note" });
  const copy = h("button", { type: "button", class: "link" }, "Copy");
  // Each read counts, so an answer that arrives after a newer one is dropped.
  let latest = 0;

  const display = (publicKey: string, message: string): void => {
    box.value = publicKey;
    box.hidden = publicKey === "";
    copy.disabled = publicKey === "";
    note.textContent = message;
  };

  const refresh = async (): Promise<void> => {
    const ask = ++latest;
    const { privateKey, passphrase } = keyOf();
    if (privateKey === "" && savedUrl === null) {
      display("", "Generate or paste a private key to see its public key.");
      return;
    }
    try {
      const { publicKey } =
        privateKey === "" && savedUrl !== null
          ? await api<{ publicKey: string }>("GET", savedUrl)
          : await api<{ publicKey: string }>("POST", "/api/keys/public", { privateKey, passphrase });
      if (ask === latest) display(publicKey, "");
    } catch (error) {
      if (ask === latest) display("", messageOf(error));
    }
  };

  copy.addEventListener("click", async () => {
    try {
      if (!navigator.clipboard) throw new Error("The clipboard needs the app to be served over HTTPS.");
      await navigator.clipboard.writeText(box.value);
      note.textContent = "Copied.";
    } catch (error) {
      alert(messageOf(error));
    }
  });

  display("", "");
  return {
    element: h("div", { class: "secret-field" }, titled("Public key", box, [copy]), note),
    refresh,
    show: (publicKey) => {
      latest += 1;
      display(publicKey, "");
    },
  };
}

/**
 * Asks for the type, comment and passphrase of a new key, and has the
 * server make it. Resolves with the key pair and its passphrase, or null
 * when the user cancels. replacesSaved says a saved key is there.
 */
function askNewKey(
  keyTypes: string[],
  replacesSaved: boolean,
): Promise<(KeyPair & { passphrase: string }) | null> {
  return new Promise((resolve) => {
    const type = h("select", {}, ...keyTypes.map((label) => h("option", { value: label }, label)));
    const comment = h("input", { autocomplete: "off", spellcheck: "false", placeholder: "Optional" });
    const passphrase = h("input", {
      type: "password",
      autocomplete: "new-password",
      spellcheck: "false",
      placeholder: "Optional",
    });
    let made: (KeyPair & { passphrase: string }) | null = null;
    const dialog = showDialog({
      title: "Generate a key",
      content: h(
        "div",
        { class: "fields" },
        field("Type", type),
        field("Comment", comment),
        field("Passphrase", passphrase),
        h(
          "p",
          { class: "note" },
          replacesSaved
            ? "The new key goes into the form, and replaces the saved key when you save."
            : "The new key goes into the form, and is kept when you save.",
        ),
      ),
      submitLabel: "Generate",
      onSubmit: async () => {
        const pair = await api<KeyPair>("POST", "/api/keys/generate", {
          type: type.value,
          comment: comment.value,
          passphrase: passphrase.value,
        });
        made = { ...pair, passphrase: passphrase.value };
      },
    });
    dialog.addEventListener("close", () => resolve(made));
  });
}

/** Reads one saved value, with the account password when the server needs it. */
const readSaved: ReadSaved = async (url) => {
  const saved = await withPassword("Show", (password) => api<{ value: string }>("POST", url, { password }));
  return saved === null ? null : saved.value;
};

/**
 * A secret input with an eye next to its title. The eye shows what was
 * typed, or else the saved value from url, and hides it again. A text
 * area can't hide what was typed, so there the eye is only for the saved
 * value, and is off while the area holds something else. An optional
 * value also gets a button that removes the saved one. More buttons, if
 * any, sit after these.
 */
function savedField(
  spec: AuthField,
  control: SecretInput,
  url: string,
  buttons: (Node | null | undefined)[],
): SecretField {
  const label = spec.label.toLowerCase();
  const placeholder = control.placeholder;
  // The saved value while it is shown.
  let shown: string | null = null;
  let removed = false;
  let busy = false;

  // An unchanged saved value counts as empty, which keeps it.
  const text = (): string => control.value;
  const value = (): string => (text() === shown ? "" : text());

  const visible = (): boolean =>
    control instanceof HTMLInputElement ? control.type === "text" : shown !== null;
  // A text area shows what was typed in it, so the eye can't hide that.
  const usable = (): boolean =>
    !removed && (control instanceof HTMLInputElement || shown !== null || control.value === "");
  const show = async (): Promise<void> => {
    if (control.value === "") {
      const saved = await readSaved(url);
      // Unless the user cancelled, or typed something meanwhile.
      if (saved === null || control.value !== "") return;
      control.value = saved;
      // Read back, since the browser may change its line ends.
      shown = control.value;
    }
    if (control instanceof HTMLInputElement) control.type = "text";
  };
  const hide = (): void => {
    control.value = value();
    shown = null;
    if (control instanceof HTMLInputElement) control.type = "password";
  };

  const eye = h("button", { type: "button", class: "icon" }, "👁");
  const remove = spec.required ? null : h("button", { type: "button", class: "icon" }, "✕");
  const mark = (): void => {
    eye.disabled = busy || !usable();
    eye.title = usable()
      ? `${visible() ? "Hide" : "Show"} the ${label}`
      : removed
        ? `The saved ${label} will be removed`
        : `Empty the field to see the saved ${label}`;
    eye.setAttribute("aria-label", eye.title);
    eye.setAttribute("aria-pressed", String(visible()));
    if (remove) {
      remove.title = removed ? `Keep the saved ${label}` : `Remove the saved ${label}`;
      remove.setAttribute("aria-label", remove.title);
      remove.setAttribute("aria-pressed", String(removed));
    }
  };
  eye.addEventListener("click", async () => {
    busy = true;
    mark();
    try {
      if (visible()) hide();
      else await show();
    } catch (error) {
      alert(messageOf(error));
    } finally {
      busy = false;
      mark();
    }
  });
  remove?.addEventListener("click", () => {
    if (visible()) hide();
    removed = !removed;
    if (removed) control.value = "";
    control.disabled = removed;
    control.placeholder = removed ? "Will be removed" : placeholder;
    mark();
  });
  control.addEventListener("input", mark);
  mark();

  const element = titled(spec.label, control, [eye, remove, ...buttons]);
  return { element, control, text, value, removed: () => removed };
}
