type Child = Node | string | null | undefined | false;

/**
 * Creates an element. Attributes named on* become event listeners, true
 * becomes an empty attribute, and false, null or undefined are skipped.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2), value as EventListener);
    } else {
      el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) el.append(child);
  }
  return el;
}

export function field(label: string, control: HTMLElement): HTMLElement {
  return h("label", {}, h("span", {}, label), control);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${UNITS[unit]}`;
}

export interface FormOptions {
  content: Node;
  onSubmit: () => Promise<void>;
  submitLabel?: string;
  /** Buttons at the start of the action row. */
  extraButtons?: Node[];
}

/**
 * A form with an error line and an action row. Errors from onSubmit show
 * inside it. title heads it; closeButtons sit just before the submit button.
 */
export function submitForm(
  options: FormOptions,
  title: string | null = null,
  closeButtons: Node[] = [],
): HTMLFormElement {
  const error = h("p", { class: "error" });
  return h(
    "form",
    {
      onsubmit: async (event: Event) => {
        event.preventDefault();
        error.textContent = "";
        try {
          await options.onSubmit();
        } catch (err) {
          error.textContent = messageOf(err);
        }
      },
    },
    title === null ? null : h("h2", {}, title),
    options.content,
    error,
    h(
      "div",
      { class: "actions" },
      ...(options.extraButtons ?? []),
      h("span", { class: "spacer" }),
      ...closeButtons,
      h("button", { type: "submit", class: "primary" }, options.submitLabel ?? "Save"),
    ),
  );
}

export interface DialogOptions extends FormOptions {
  title: string;
  /**
   * A fixed size, for a form with many fields: the title and the action
   * row stay put, and the content between them scrolls when it doesn't
   * fit. Otherwise the dialog fits its content.
   */
  fixedSize?: boolean;
}

/** A modal form that closes once onSubmit succeeds. Errors from onSubmit show inside it. */
export function showDialog(options: DialogOptions): HTMLDialogElement {
  const dialog = h("dialog", options.fixedSize ? { class: "fixed" } : {});
  const form = submitForm(
    {
      ...options,
      content: options.fixedSize ? h("div", { class: "dialog-scroll" }, options.content) : options.content,
      onSubmit: async () => {
        await options.onSubmit();
        dialog.close();
      },
    },
    options.title,
    [h("button", { type: "button", onclick: () => dialog.close() }, "Cancel")],
  );
  return openModal(dialog, form);
}

/** Shows dialog as a modal holding content. Closing it removes it. */
export function openModal(dialog: HTMLDialogElement, content: Node): HTMLDialogElement {
  dialog.append(content);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
