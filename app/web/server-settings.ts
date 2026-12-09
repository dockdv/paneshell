import { api } from "./api";
import { field, h, messageOf, submitForm } from "./dom";
import type { ServerSettingView } from "./types";

const HOURS_PER_DAY = 24;

/**
 * The admin's settings section for values that apply to everyone. The
 * server lists the settings with their labels, units and limits, so this
 * section draws whatever it is given.
 */
export function serverSection(): HTMLElement {
  const fields = h("div", { class: "fields" });
  const done = h("p", { class: "note" });
  let inputs: { setting: ServerSettingView; input: HTMLInputElement }[] = [];

  const show = (settings: ServerSettingView[]): void => {
    inputs = settings.map((setting) => ({
      setting,
      input: h("input", {
        type: "number",
        min: setting.min,
        max: setting.max,
        step: 1,
        value: setting.value,
        required: true,
      }),
    }));
    fields.replaceChildren(
      ...inputs.flatMap(({ setting, input }) => {
        const size = h("span", { class: "in-days" });
        const describe = (): void => {
          size.textContent = inDays(setting.unit, Number(input.value));
        };
        input.addEventListener("input", describe);
        describe();
        return [
          field(`${setting.label} (${setting.unit})`, h("span", { class: "number-in-days" }, input, size)),
          h(
            "p",
            { class: "note" },
            `From ${setting.min} to ${setting.max}. The default is ${setting.default}. ${setting.note}`,
          ),
        ];
      }),
    );
  };

  api<ServerSettingView[]>("GET", "/api/server-settings")
    .then(show)
    .catch((error) => (done.textContent = messageOf(error)));

  return submitForm({
    content: h("div", { class: "fields" }, fields, done),
    onSubmit: async () => {
      done.textContent = "";
      const values = Object.fromEntries(inputs.map(({ setting, input }) => [setting.path, Number(input.value)]));
      show(await api<ServerSettingView[]>("PUT", "/api/server-settings", { values }));
      done.textContent = "Saved.";
    },
  });
}

/** A length in hours, also in days; nothing for other units. */
function inDays(unit: string, value: number): string {
  if (unit !== "hours" || !Number.isFinite(value) || value < HOURS_PER_DAY) return "";
  const days = Math.round((value / HOURS_PER_DAY) * 10) / 10;
  return `= ${days} ${days === 1 ? "day" : "days"}`;
}
