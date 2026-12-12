import { ApiError } from "./api";
import { field, h, showDialog } from "./dom";

/** The answer when the account password is needed, or was wrong. */
const PASSWORD_NEEDED = 403;

/**
 * Sends a request the server answers only after the account password,
 * such as showing a saved secret. It goes first without the password:
 * for a short while after the password was last given in this sign-in,
 * that is enough. Otherwise the password is asked for in a dialog, where
 * a wrong one shows, to try again. Null when the user cancels. The page
 * never keeps the password.
 */
export async function withPassword<T>(
  submitLabel: string,
  send: (password?: string) => Promise<T>,
): Promise<T | null> {
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== PASSWORD_NEEDED) throw error;
  }
  return new Promise((resolve) => {
    const input = h("input", { type: "password", autocomplete: "current-password", required: true });
    let answer: T | null = null;
    const dialog = showDialog({
      title: "Confirm it's you",
      content: field("Your password", input),
      submitLabel,
      onSubmit: async () => {
        answer = await send(input.value);
      },
    });
    dialog.addEventListener("close", () => resolve(answer));
  });
}
