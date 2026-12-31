import { RequestView, type RequestResponse } from "../../../core/src/request-contract.ts";
import { CLIENT_HEADER, CLIENT_VERSION, REQUEST_ID, commandLines, refusalIn } from "@kitshn/core/client";
import { createHmac } from "node:crypto";
import { hostname } from "node:os";
import { Option, Schema } from "effect";
import { expiredLoginMessage } from "./help.ts";
import { NotApproved, RefusedError, SignedOutError, fail } from "../cli-error.ts";
import {
  askLink,
  checkPlan,
  DailyLimitError,
  personalHeaders,
  type Credentials,
  type Fetch,
} from "./client.ts";
import { requestLines } from "./request-lines.ts";
import { AskedError, askLine, isRecord, safeText, usage, type CliIo } from "./common.ts";
import { ACCESS_TOKEN_HEADER, jwtClaims, loginTokens, type LoginStore, type LoginTokens } from "./login.ts";

const requestLink = (origin: string, id: string) => askLink(origin, id) + "?request=1";

const Person = Schema.Struct({
  kind: Schema.Literal("person"),
  origin: Schema.String,
  installation: Schema.String,
  member: Schema.String,
  email: Schema.String,
});
const Session = Schema.Struct({ person: Person, expiresAt: Schema.Number, handle: Schema.String });
export type IdentityLogin = typeof Session.Type;

const invalid = (): never => fail("Cannot verify this Kitshn login. Run kitshn login again.");
function checkedLogin(origin: string, value: unknown): IdentityLogin {
  if (
    !Schema.is(Session)(value) ||
    value.person.origin !== origin ||
    !origin.startsWith("https://") ||
    !value.person.member ||
    !value.person.installation ||
    !value.person.email ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.handle) ||
    !Number.isSafeInteger(value.expiresAt)
  )
    return invalid();
  return value;
}
function samePerson(expected: typeof Person.Type, actual: unknown) {
  return (
    Schema.is(Person)(actual) &&
    actual.origin === expected.origin &&
    actual.member === expected.member &&
    actual.installation === expected.installation &&
    actual.email === expected.email
  );
}

export const loginHeaders = (token: string, login?: IdentityLogin) => ({
  [ACCESS_TOKEN_HEADER]: token,
  ...(login ? { "Kitshn-Login": login.handle } : {}),
});

/** kitshn said no and why, and changed nothing. */
class IdentityRefusal extends RefusedError {}
/** An owner turned combined approvals off, so a login of theirs means nothing any more. */
class IdentityOff extends RefusedError {}

async function post(
  fetcher: Fetch,
  origin: string,
  headers: Record<string, string>,
  route: string,
  body: unknown,
  signal?: AbortSignal,
) {
  const response = await fetcher(new URL("/api/identity/" + route, origin), {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    signal: signal ?? null,
    headers: { ...headers, [CLIENT_HEADER]: `cli/${CLIENT_VERSION}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => fail("No identity reply. Check the request before acting again."));
  checkPlan(response);
  if (response.status === 404 && response.headers.get("Kitshn-Identity") === "off")
    throw new IdentityOff("Combined approvals are off on this kitshn. Run kitshn login once more.");
  if ((response.status === 404 || response.status === 405) && route === "capabilities") return null;
  if (response.status === 403 || response.status === 409) {
    const data: unknown = await response.json().catch(() => null);
    const refused = refusalIn(data);
    if (refused !== null) throw new IdentityRefusal(safeText(refused));
  }
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json"))
    return fail(`Kitshn identity ${route} failed (HTTP ${response.status}). Check your login and request.`);
  const data: unknown = await response.json().catch(() => null);
  return isRecord(data) ? data : invalid();
}

export async function connectIdentity(origin: string, token: string, fetcher: Fetch, store: LoginStore) {
  if (!origin.startsWith("https://")) return undefined;
  const saved = await store.read(origin);
  const previous = saved?.identity && checkedLogin(origin, saved.identity);
  // Only the authority can rotate a still-live handle onto a new Access assertion.
  const rotate = previous && previous.expiresAt > Date.now() && saved.kitshn !== token;
  const asked = rotate
    ? post(fetcher, origin, loginHeaders(token, previous), "refresh", {})
    : post(fetcher, origin, loginHeaders(token), "capabilities", {
        version: 1,
        device: ("kitshn on " + hostname()).slice(0, 80),
      });
  const data = await asked.catch((error: unknown) => {
    if (error instanceof IdentityOff) return undefined;
    throw error;
  });
  if (data === undefined || (data === null && !previous)) return undefined;
  const login = checkedLogin(origin, rotate ? { ...data, handle: previous.handle } : data);
  if (login.expiresAt <= Date.now() || (previous && !samePerson(previous.person, login.person))) invalid();
  return login;
}

const validTime = (time: number) => Number.isSafeInteger(time) && Number.isFinite(new Date(time).getTime());

/** A newer kitshn can send parts that this version does not know. They must not hide every other request. */
const ReadRequest = Schema.Struct({
  ...RequestView.fields,
  decision: Schema.optionalKey(Schema.Unknown),
  command: Schema.optionalKey(Schema.Unknown),
});
/** The whole request, or nothing where it holds a part that this version cannot show. */
const wholeRequest = Schema.decodeUnknownOption(RequestView, { onExcessProperty: "error" });
/** `whole`: null when this version cannot show all of it. Then nobody approves it here. */
type Shown = typeof ReadRequest.Type & { readonly whole: RequestView | null };
const Inbox = Schema.Struct({
  person: Person,
  requests: Schema.Array(ReadRequest),
});
const decodeInbox = Schema.decodeUnknownSync(Inbox);

/**
 * Stands for all that `read` printed of one row to this login, so an approval covers what this person could read, and
 * nothing else. The key is the login itself, so nobody can prepare the value for somebody else.
 */
const digestOf = (handle: string, view: RequestView, row: string) =>
  createHmac("sha256", handle)
    .update(JSON.stringify([view.id, row, headOf(view), requestLines(view)]))
    .digest("hex")
    .slice(0, 16);
const headOf = (view: Omit<typeof ReadRequest.Type, "rows" | "decision" | "command">) =>
  `${view.id}  ${view.state}  ${view.names?.caller ?? view.caller} (${view.originDevice ?? "unknown device"})  ${view.op}  ${view.names?.target ?? view.target}  expires ${new Date(view.expiresAt).toISOString()}`;

const NOT_ALL = "This version of kitshn does not know every part of this request.";

/** Somebody else signed in on this computer. */
export class AnotherPerson extends RefusedError {}

/**
 * The login of each moment, for a program that runs for days. It takes a renewed login only of the person who made its
 * first call.
 */
export function lastingLogin(origin: string, store: LoginStore, fetcher: Fetch, io: CliIo): Credentials {
  let first: string | undefined;
  return async (options) => {
    const headers = await identityClient(origin, store, fetcher, io, true).renewed(options);
    const token = headers[ACCESS_TOKEN_HEADER] ?? invalid();
    const person = jwtClaims(token).email?.toLowerCase() ?? token;
    first ??= person;
    if (first !== person)
      throw new AnotherPerson(
        "Another person signed in on this computer, so kitshn mcp stopped and sent nothing for them. Start it again to go on as that person.",
      );
    return headers;
  };
}

// One command owns a snapshot. Even an exact retry must stop if another login replaced it.
export function identityClient(origin: string, store: LoginStore, fetcher: Fetch, io: CliIo, quiet = false) {
  let pinned: LoginTokens | undefined;
  let renewing: Promise<boolean> | undefined;
  async function current() {
    const tokens = await loginTokens(store, origin);
    pinned ??= tokens;
    if (pinned.kitshn !== tokens.kitshn) invalid();
    // Another command renewed the same login meanwhile.
    if (!pinned.identity) pinned = tokens;
    if (pinned.identity?.handle !== tokens.identity?.handle)
      return fail("Your login changed while this command ran. Run the same command again.");
    if (!pinned.identity) return undefined;
    const login = checkedLogin(origin, pinned.identity);
    if (login.expiresAt <= Date.now()) throw new SignedOutError(expiredLoginMessage(origin));
    if (!samePerson(login.person, tokens.identity?.person)) invalid();
    return { login, headers: loginHeaders(pinned.kitshn, login) };
  }
  /**
   * A login from before combined approvals gets what `kitshn login` would give it now: a login of kitshn, for the same
   * sign-in at Cloudflare, which still counts. It proves nothing more, and no passkey. Calls that meet the old login at
   * the same time wait for one renewal. One that failed can be tried again by a later call.
   */
  function renew(): Promise<boolean> {
    return (renewing ??= makeLogin().then(
      (made) => {
        if (!made) renewing = undefined;
        return made;
      },
      (error: unknown) => {
        renewing = undefined;
        throw error;
      },
    ));
  }
  async function makeLogin() {
    if (!(await current())) {
      const { kitshn } = pinned ?? invalid();
      const identity = await connectIdentity(origin, kitshn, fetcher, store).catch((error: unknown) => {
        if (!(error instanceof IdentityRefusal)) throw error;
        throw new SignedOutError("Your login is from before combined approvals. Run kitshn login.");
      });
      if (!identity) return false;
      // The login that another command saved first wins.
      if (!(await current())) {
        pinned = { ...(pinned ?? invalid()), identity };
        await store.write(origin, pinned);
      }
    }
    if (!quiet) io.err("kitshn renewed your login.");
    return true;
  }
  const personalLogin = async () => (await current()) ?? ((await renew()) ? current() : undefined);
  /** An Ask read changes nothing, so it goes with a login that the same person renewed. Writes keep the snapshot. */
  async function newer(): Promise<Readonly<Record<string, string>> | null> {
    if (!pinned) return null;
    const tokens = await loginTokens(store, origin);
    if (tokens.kitshn === pinned.kitshn && tokens.identity?.handle === pinned.identity?.handle) return null;
    const email = (each: LoginTokens) => jwtClaims(each.kitshn).email?.toLowerCase();
    const same = pinned.identity
      ? samePerson(checkedLogin(origin, pinned.identity).person, tokens.identity?.person)
      : email(tokens) !== undefined && email(tokens) === email(pinned);
    if (!same) throw new RefusedError("Another person signed in here. Sign in again as the one who asked.");
    if (!tokens.identity) return personalHeaders(tokens);
    const login = checkedLogin(origin, tokens.identity);
    if (login.expiresAt <= Date.now()) throw new SignedOutError(expiredLoginMessage(origin));
    return loginHeaders(tokens.kitshn, login);
  }
  const credentials: Credentials = async (options) => {
    const headers = options?.askRead && !options.passkey ? await newer() : null;
    if (headers) return headers;
    const session = await current();
    if (!session) return personalHeaders(pinned ?? invalid(), options?.passkey);
    if (options?.passkey)
      return fail("Run the command without --passkey. Verify the request on your signed-in device.");
    return session.headers;
  };
  async function inbox(opened?: string, signal?: AbortSignal) {
    const session =
      (await personalLogin()) ??
      fail(
        "Combined approvals are off on this kitshn, so there are no requests to answer here. Run kitshn asks to see what waits for you.",
      );
    const data = await post(fetcher, origin, session.headers, "inbox", opened ? { opened } : {}, signal);
    let result;
    try {
      result = decodeInbox(data);
    } catch {
      return invalid();
    }
    const { person, requests } = result;
    if (
      !samePerson(session.login.person, person) ||
      requests.some(
        (r) =>
          r.installation !== person.installation ||
          !REQUEST_ID.test(r.id) ||
          !validTime(r.expiresAt) ||
          r.rows.some((row) => row.validUntil !== null && !validTime(row.validUntil)) ||
          new Set(r.rows.map((row) => row.id)).size !== r.rows.length,
      ) ||
      new Set(requests.map((r) => r.id)).size !== requests.length
    )
      return invalid();
    // Only the raw answer still has the parts that the reader above drops.
    const raw = (data as { readonly requests: readonly unknown[] }).requests;
    return {
      person,
      handle: session.login.handle,
      requests: requests.map((view, at): Shown => ({
        ...view,
        whole: Option.getOrNull(wholeRequest(raw[at])),
      })),
    };
  }
  async function read(id: string, signal?: AbortSignal) {
    const { person, handle, requests } = await inbox(id, signal);
    const view =
      requests.find((r) => r.id === id) ?? fail("Request unavailable. Check your account and request ID.");
    return { person, handle, view };
  }

  async function sharing(route: "snapshot" | "review" | "commit" | "status", body: unknown) {
    const session = (await current()) ?? invalid();
    const data = await post(fetcher, origin, session.headers, "sharing/" + route, body);
    if (!data || ("installation" in data && data["installation"] !== session.login.person.installation))
      return invalid();
    return data;
  }
  function receipt({ state, parent }: Record<string, unknown>) {
    if (state === "pending" && typeof parent === "string" && REQUEST_ID.test(parent))
      return { state, parent } as const;
    if (state === "committed" || state === "stale") return { state } as const;
    return fail("Unknown sharing receipt. Check access before acting again.");
  }

  const status = async (requestId: string) => receipt(await sharing("status", { requestId }));

  async function commitSharing(
    op: "wire.set" | "wire.delete",
    requestId: string,
    review: Record<string, unknown>,
    approvalMs: number | null = null,
  ) {
    async function commit() {
      try {
        const data = await sharing("commit", review);
        const refused = refusalIn(data);
        if (refused !== null) throw new IdentityRefusal(safeText(refused));
        return receipt(data);
      } catch (error) {
        if (error instanceof IdentityRefusal) throw error;
        // A missing or malformed reply permits only a receipt read, never another write.
        let limit = error instanceof DailyLimitError ? error.message + " " : "";
        const result = await status(requestId).catch((cause: unknown) => {
          if (cause instanceof DailyLimitError) limit = cause.message + " ";
          return null;
        });
        if (result?.state === "committed") return { state: "committed" } as const;
        return fail(
          limit +
            `Sharing outcome unconfirmed. Run kitshn requests sharing-status ${requestId} and check current access before acting again.`,
        );
      }
    }
    let result = await commit();
    if (result.state === "pending") {
      const { parent } = result;
      const asked = () =>
        new AskedError(op, { askId: parent, askUrl: requestLink(origin, parent) }, [
          "Run the same command again after the approval, or add --wait-for-approval to wait here.",
        ]);
      if (approvalMs === null) throw asked();
      const stop = AbortSignal.timeout(approvalMs);
      await wait(op, parent, stop).catch((error: unknown) => {
        throw stop.aborted ? asked() : error;
      });
      const prior = await status(requestId);
      if (prior.state === "committed") return;
      if (prior.state !== "pending" || prior.parent !== result.parent)
        return fail("Sharing request changed. Check the receipt before acting again.");
      result = await commit();
    }
    if (result.state !== "committed")
      return fail(
        "Sharing change " + result.state + ". Check the receipt and current access before acting again.",
      );
  }

  async function command(args: readonly string[], json: boolean, confirm?: string) {
    const [verb, id, rowId, action] = args;
    if (!verb || verb === "inbox") {
      const { person, requests } = await inbox();
      show(person, requests, json);
      return;
    }
    if (!id || !REQUEST_ID.test(id)) return usage("Use a request ID from kitshn requests.");
    if (verb === "sharing-status") {
      const result = await status(id);
      io.out(
        json
          ? JSON.stringify({ requestId: id, ...result })
          : result.state === "pending"
            ? "Pending · " + requestLink(origin, result.parent)
            : result.state === "committed"
              ? "Committed. Check the current access with kitshn access <card>."
              : "No active receipt for this login. Check the current access before acting again.",
      );
      return;
    }
    const { person, handle, view } = await read(id);
    if (verb === "read") {
      show(person, [view], json, handle);
      return;
    }
    if (action !== "approve" && action !== "deny")
      return usage("Answer with approve or deny. Verify in the browser.");
    const row = view.rows.find((r) => r.id === rowId);
    if (
      !row?.nonce ||
      !row.actions.includes(action) ||
      view.state !== "pending" ||
      view.expiresAt <= Date.now()
    )
      return fail("That answer is unavailable. Read the request again.");
    if (action === "approve") {
      if (view.whole === null)
        return fail(`${NOT_ALL} It approves nothing that it cannot show. ${inBrowser(id)}`);
      if (confirm !== digestOf(handle, view.whole, row.id)) {
        if (!json) show(person, [view], false, handle);
        return fail(
          confirm === undefined
            ? "Nothing approved yet. Read all of the request first. Then approve it with the --confirm value that stands below it. kitshn requests read prints it too."
            : "Nothing approved. The --confirm value is of another login or another row, or the request changed since. Read it again.",
        );
      }
    }
    const response: RequestResponse = { requestId: id, rowId: row.id, action, nonce: row.nonce };
    const session = (await current()) ?? invalid();
    const needed = await post(fetcher, origin, session.headers, "requirements", { response });
    if (!Array.isArray(needed?.["requirements"])) return invalid();
    if (needed["requirements"].length)
      return fail("Verify and answer this request in your browser at " + requestLink(origin, id));
    await current();
    const result = await post(fetcher, origin, session.headers, "respond", { response }).catch(
      (error: unknown) => {
        if (error instanceof IdentityRefusal) throw error;
        const limit = error instanceof DailyLimitError ? error.message + " " : "";
        return fail(limit + `Answer unconfirmed. Run kitshn requests read ${id} before acting again.`);
      },
    );
    if (result?.["accepted"] !== true)
      return fail("Answer unconfirmed. Read the request before acting again.");
    io.out(json ? '{"accepted":true}' : "Answer accepted.");
  }

  const inBrowser = (id: string) =>
    `Read it in your browser at ${requestLink(origin, id)}, or update kitshn.`;
  /**
   * `reader`: the login that reads each part that the page in the browser shows. Without it, this is the list, which has
   * only the first line of a text.
   */
  function show(person: typeof Person.Type, requests: readonly Shown[], json: boolean, reader?: string) {
    /** Only where all of it shows. */
    const confirms = (whole: RequestView | null, row: (typeof requests)[number]["rows"][number]) =>
      reader !== undefined && whole?.state === "pending" && row.actions.includes("approve")
        ? digestOf(reader, whole, row.id)
        : null;
    const visible = requests.map(({ whole, decision: _decision, command: _command, ...view }) => ({
      ...view,
      ...(whole
        ? {
            ...(whole.decision && { decision: whole.decision }),
            ...(whole.command && { command: whole.command }),
          }
        : { incomplete: true }),
      rows: view.rows.map((row) => {
        const confirm = confirms(whole, row);
        return { ...row, nonce: undefined, ...(confirm === null ? {} : { confirm }) };
      }),
    }));
    if (json) {
      io.out(JSON.stringify({ person, requests: visible }));
      return;
    }
    io.out(safeText(`${person.email} (${person.member}) · ${origin} · ${person.installation}`));
    if (!visible.length) io.out("No requests.");
    for (const [at, view] of visible.entries()) {
      io.out(safeText(headOf(view)));
      const { whole, command: _command, decision: _decision, ...known } = requests[at]!;
      if (reader === undefined)
        for (const text of [askLine(view.text), ...view.effects]) io.out("  " + safeText(text));
      else {
        for (const text of requestLines(whole ?? known)) io.out("  " + safeText(text));
        if (whole === null) io.out(safeText(`  ${NOT_ALL} ${inBrowser(view.id)}`));
      }
      for (const row of view.rows)
        io.out(
          safeText(
            `  ${row.id}  ${row.label}  ${row.answered ? "answered" : row.actions.join(", ")}${row.validUntil === null ? "" : " until " + new Date(row.validUntil).toISOString()}`,
          ),
        );
      for (const { id, label, confirm } of view.rows)
        if (confirm !== undefined)
          io.out(
            safeText(
              `  To approve all of this as ${label}: ${commandLines(["kitshn", "requests", "answer", view.id, id, "approve", "--confirm", confirm]).join(" ")}`,
            ),
          );
      if (reader === undefined)
        io.out(safeText(`  This is only its start. Read all of it: kitshn requests read ${view.id}`));
      io.out(requestLink(origin, view.id));
    }
  }

  /** Waits for a sharing request. It is no call of an operation, so `ask.read` does not know it. */
  async function wait(name: string, id: string, stop: AbortSignal) {
    if (!REQUEST_ID.test(id)) return invalid();
    let shown = false;
    for (;;) {
      if (stop.aborted) throw new NotApproved("Stopped waiting. Check the request before acting again.");
      const { person, view } = await read(id, stop);
      if (view.op !== name || view.caller !== person.member) return invalid();
      if (view.expiresAt <= Date.now())
        throw new NotApproved("Request expired. Check the target before acting again.");
      if (view.state === "ready") {
        if (!view.rows.length || view.rows.some((row) => !row.answered))
          return fail("Request is missing required answers.");
        if (!(await current()) || stop.aborted || view.expiresAt <= Date.now()) return invalid();
        return;
      }
      if (view.state !== "pending")
        throw new NotApproved(`Request ${id} is ${view.state}. Check the target before acting again.`);
      if (!shown) {
        const names = view.rows.flatMap((row) =>
          row.kind === "approval" && !row.answered ? [row.label] : [],
        );
        const who = new Intl.ListFormat("en", { type: "conjunction" }).format(names);
        io.err(safeText(`Waiting for approval: ${requestLink(origin, id)}`));
        io.err(
          safeText(
            names.length ? `Waiting for ${who} to approve: ${askLine(view.text)}` : askLine(view.text),
          ),
        );
        if (view.rows.some((row) => row.kind === "verification" && !row.answered))
          io.err("Verify this request on a device where you are signed in.");
        shown = true;
      }
      await (io.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(2000);
    }
  }
  return {
    credentials,
    command,
    sharing,
    sharingStatus: status,
    commitSharing,
    renew,
    /** The credentials of a tool call. A login from before combined approvals renews itself first. */
    renewed: async (options?: Parameters<Credentials>[0]) => {
      await personalLogin();
      return credentials(options);
    },
    person: async () => (await personalLogin())?.login.person,
  };
}
