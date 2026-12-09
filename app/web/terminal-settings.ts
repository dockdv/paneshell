import { api } from "./api";
import { field, h, messageOf, submitForm } from "./dom";
import type { Me, TerminalChoice, TerminalFont } from "./types";

// Fonts already asked for, by label, so each loads once per page.
const loading = new Map<string, Promise<void>>();

/** A font on offer by its label, or the default font. */
export function chosenFont(terminal: Me["terminal"], label: string = terminal.font): TerminalFont {
  return terminal.fonts.find((font) => font.label === label) ?? terminal.fonts[0];
}

/**
 * Loads a font: adds its stylesheets to the page, then waits for its
 * regular and bold faces. An installed font has no stylesheets and loads
 * at once. A failed load can be tried again.
 */
export function loadFont(font: TerminalFont): Promise<void> {
  let done = loading.get(font.label);
  if (!done) {
    // The size is only there because the CSS font shorthand needs one.
    done = Promise.all((font.stylesheets ?? []).map(addStylesheet))
      .then(() => Promise.all([document.fonts.load(`1em ${font.family}`), document.fonts.load(`bold 1em ${font.family}`)]))
      .then(() => undefined);
    done.catch(() => loading.delete(font.label));
    loading.set(font.label, done);
  }
  return done;
}

function addStylesheet(href: string): Promise<void> {
  return new Promise((resolve, reject) => {
    document.head.append(
      h("link", {
        rel: "stylesheet",
        href,
        onload: () => resolve(),
        onerror: () => reject(new Error(`The font stylesheet ${href} didn't load.`)),
      }),
    );
  });
}

/**
 * The settings section for the user's terminal font and size, with a
 * preview. Saving updates me and calls changed, so open terminals follow.
 */
export function terminalSection(me: Me, changed: () => void): HTMLElement {
  const { terminal } = me;
  const font = h(
    "select",
    {},
    ...terminal.fonts.map((offered) =>
      h("option", { value: offered.label, selected: offered.label === terminal.font }, offered.label),
    ),
  );
  const size = h("input", {
    type: "number",
    min: terminal.fontSizeMin,
    max: terminal.fontSizeMax,
    step: 1,
    value: terminal.fontSize,
    required: true,
  });
  const preview = h("pre", { class: "font-preview" }, "user@host:~$ ls -l\n0O 1lI {}[]() => != ==");
  const done = h("p", { class: "note" });
  const showPreview = (): void => {
    const shown = chosenFont(terminal, font.value);
    preview.style.fontFamily = shown.family;
    preview.style.fontSize = `${size.value}px`;
    // The preview redraws by itself once the font arrives.
    loadFont(shown).catch((error) => (done.textContent = messageOf(error)));
  };
  font.addEventListener("change", showPreview);
  size.addEventListener("input", showPreview);
  showPreview();

  return submitForm({
    submitLabel: "Save",
    content: h(
      "div",
      { class: "fields" },
      h("p", { class: "note" }, "Fonts marked \"if installed\" show only on a computer that has them. The others come with the app."),
      field("Font", font),
      field(`Size in pixels, ${terminal.fontSizeMin} to ${terminal.fontSizeMax}`, size),
      preview,
      done,
    ),
    onSubmit: async () => {
      done.textContent = "";
      const choice = await api<TerminalChoice>("PUT", "/api/me/terminal", {
        font: font.value,
        fontSize: Number(size.value),
      });
      Object.assign(terminal, choice);
      changed();
      done.textContent = "Saved. Open terminals use it now.";
    },
  });
}
