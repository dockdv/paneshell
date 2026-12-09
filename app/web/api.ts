export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Calls the JSON API. Writes always send a JSON body, as the server requires. */
export async function api<T = unknown>(method: Method, url: string, body?: unknown): Promise<T> {
  const writes = method !== "GET";
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: writes ? { "Content-Type": "application/json" } : undefined,
    body: writes ? JSON.stringify(body ?? {}) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ApiError(response.status, data.error ?? response.statusText);
  return data as T;
}
