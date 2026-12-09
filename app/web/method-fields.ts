import { field, h } from "./dom";
import type { AuthMethodInfo } from "./types";

/** The sign-in method choice and the secret inputs of the chosen method. */
export interface MethodFields {
  element: HTMLElement;
  authType(): string;
  secret(): Record<string, string>;
}

/**
 * Draws the method choice and the inputs its declared fields ask for.
 * savedType is the method of the secret saved on the server, if any:
 * while that method is chosen, its inputs may stay empty to keep it.
 */
export function methodFields(methods: AuthMethodInfo[], savedType: string | null): MethodFields {
  const authType = h(
    "select",
    {},
    ...methods.map((method) =>
      h("option", { value: method.type, selected: method.type === savedType }, method.label),
    ),
  );
  const secretArea = h("div", { class: "fields" });
  const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement>();

  const render = (): void => {
    const method = methods.find((candidate) => candidate.type === authType.value);
    const saved = method?.type === savedType;
    inputs.clear();
    secretArea.replaceChildren(
      ...(method?.fields ?? []).map((spec) => {
        const control =
          spec.input === "textarea"
            ? h("textarea", { rows: 6, spellcheck: "false" })
            : h("input", { type: "password", autocomplete: "new-password" });
        control.placeholder = saved
          ? "Leave empty to keep the saved value"
          : (spec.hint ?? (spec.required ? "" : "Optional"));
        inputs.set(spec.name, control);
        return field(spec.label, control);
      }),
    );
  };
  authType.addEventListener("change", render);
  render();

  return {
    element: h("div", { class: "fields" }, field("Sign in with", authType), secretArea),
    authType: () => authType.value,
    secret: () => Object.fromEntries([...inputs].map(([name, control]) => [name, control.value])),
  };
}
