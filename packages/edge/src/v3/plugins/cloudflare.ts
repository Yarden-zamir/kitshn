// The Cloudflare REST API calls of the edge.
export class CloudflareError extends Error {
  override readonly name = "CloudflareError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Envelope<T> {
  readonly success: boolean;
  readonly result_info?: unknown;
  readonly result: T;
  readonly errors?: ReadonlyArray<{ readonly code: number; readonly message: string }>;
}

/** One Cloudflare API call. Each call is one subrequest (K-406). */
export async function cloudflare<T>(
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  type?: string,
): Promise<T> {
  return (await envelope<T>(token, method, path, body, type)).result;
}

async function envelope<T>(
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  /** The content type of a body that goes as it is. A form names its own. */
  type?: string,
): Promise<Envelope<T>> {
  const form = body instanceof FormData;
  // K-408: no answer at all is status 0, so a caller tells it apart from a refusal and from a bug of its own.
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(form ? {} : { "content-type": type ?? "application/json" }),
    },
    ...(body === undefined ? {} : { body: form || type ? (body as BodyInit) : JSON.stringify(body) }),
  }).catch((error: unknown) => {
    throw new CloudflareError(0, `${method} ${path}: no answer from Cloudflare: ${String(error)}`);
  });
  const text = await response.text().catch(() => {
    throw new CloudflareError(0, `${method} ${path}: interrupted Cloudflare response`);
  });
  // Some DELETE calls (for example of a Worker custom domain) answer 200 with no body at all.
  if (method === "DELETE" && response.ok && text.trim() === "")
    return { success: true, result: undefined as T };
  let envelope: Envelope<T> | null = null;
  try {
    envelope = JSON.parse(text) as Envelope<T>;
  } catch {
    // Not JSON: report the status and the start of the text.
  }
  if (!response.ok || !envelope?.success) {
    const reason = envelope?.errors?.map((error) => `${error.code}: ${error.message}`).join("; ");
    throw new CloudflareError(
      response.status,
      `${method} ${path} failed (${response.status}): ${reason ?? text.slice(0, 200)}`,
    );
  }
  return envelope;
}

/** Keep pagination evidence for callers that must establish completeness. */
export function cloudflarePage(token: string, path: string) {
  return envelope<unknown>(token, "GET", path);
}
