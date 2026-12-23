// `kitshn export`: a copy of the whole installation on stdout. The server gives it only to an owner in person with a
// fresh passkey, so each run asks for one on a page in the browser and keeps no token of it.
import { CliError, fail } from "../cli-error.ts";
import { EXIT, isRecord, type CliIo } from "./common.ts";
import { hasOidc, opPath, serviceToken, type Fetch } from "./client.ts";
import { ACCESS_TOKEN_HEADER, jwtClaims, loginTokens, type LoginStore } from "./login.ts";
import { passkeyCliLogin } from "./remote.ts";

export async function exportCopy(
  server: string,
  io: CliIo,
  fetcher: Fetch,
  logins: LoginStore,
): Promise<number> {
  if (io.stdoutTTY === true)
    return fail("a copy of kitshn goes into a file, not onto the screen:\n  kitshn export > kitshn.json");
  if (io.credentials || serviceToken(io.env) || hasOidc(io.env))
    return fail(
      "only an owner in person can export kitshn. Remove the service or workflow credentials from this shell.",
    );
  const { origin } = new URL(server);
  const { kitshn } = await loginTokens(logins, origin);
  const passkey = await passkeyCliLogin(origin, kitshn, jwtClaims(kitshn).email, io, fetcher);
  const call = (name: string, input: object) =>
    fetcher(new URL(opPath(name, true), origin), {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: { [ACCESS_TOKEN_HEADER]: passkey, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  /** The result of an op, or its refusal as an error. */
  const answer = async (response: Response) => {
    const body: unknown = await response.json().catch(() => null);
    if (isRecord(body) && body["ok"] === true && isRecord(body["data"])) return body["data"];
    const error = isRecord(body) && isRecord(body["error"]) ? body["error"]["message"] : null;
    throw new CliError(typeof error === "string" ? error : `kitshn answered HTTP ${response.status}.`);
  };
  const { name, bytes } = await answer(await call("copies.make", {}));
  const file = await call("copies.read", { name });
  if (file.body === null || !file.headers.get("content-disposition")?.startsWith("attachment")) {
    await answer(file);
    return fail("kitshn sent no file.");
  }
  let written = 0;
  for await (const chunk of file.body as unknown as AsyncIterable<Uint8Array>) {
    await io.write(chunk);
    written += chunk.length;
  }
  if (written !== bytes) return fail("the copy is not complete. Delete the file and export again.");
  io.err(
    `kitshn: this is a copy of ${origin}. Its secrets open only with the recovery key, so keep that key in another place.`,
  );
  return EXIT.ok;
}
