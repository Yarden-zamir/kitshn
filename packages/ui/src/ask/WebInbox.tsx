import { isRecord, methodLabel } from "@kitshn/core/client";
import { SharingClient } from "./sharing-client.ts";
import { useEffect, useMemo, useState } from "react";
import type { MemberId, RequestResponse, RequestView } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { identityLogin, OpTransportError } from "../lib/op.ts";
import { holdWhile } from "../lib/reload.ts";
import { RequestInbox, type RequestSource } from "./RequestInbox.tsx";
import "../styles/controls.css";
import { readOf, titleOf, validThrough } from "./RequestPrompt.tsx";
import { RequestText } from "./RequestText.tsx";
import { takeBack } from "./TakeBack.tsx";
import { Identity, NotSent, Refusal, check, needsPasskey, type Device, reasonFor } from "./identity.ts";
import { answerProved, type Challenge, enroll, supportsBrowserKey } from "./browser-proof.ts";
import { useIdentity, type IdentityState } from "./use-identity.ts";

export default function MobileInbox({ opened, onEmpty }: { opened: string; onEmpty?: () => void }) {
  const connection = useIdentity(true);
  return connection ? (
    <WebInbox connection={connection} opened={opened} {...(onEmpty && { onEmpty })} />
  ) : (
    <p className="ask-note">Request review is unavailable on this installation.</p>
  );
}

interface View {
  /** Each of these stands below the other, with its own buttons. */
  readonly standing?: readonly RequestView[];
  readonly opened?: string;
  readonly only?: "request" | "account";
  readonly onClose?: () => void;
  readonly onEmpty?: () => void;
}

export function WebInbox({ connection, ...view }: View & { connection: IdentityState }) {
  const { state } = connection;
  if (state === "loading") return <p role="status">Connecting to requests…</p>;
  if (!(state instanceof Identity))
    return (
      <div className="request-account">
        <p role="status">
          {state === "signed-out"
            ? "Signed out of requests."
            : state === "unknown"
              ? "Sign-out could not be confirmed for both sessions."
              : "Reconnect to the same account to review requests."}
        </p>
        <Button onClick={() => void connection.reconnect()}>Reconnect</Button>
      </div>
    );
  return <Connected client={state} signOut={connection.signOut} {...view} />;
}

/** How this browser proved a passkey the last time. */
const WAY_KEY = "kitshn:passkey-way";
function lastWay() {
  try {
    return localStorage.getItem(WAY_KEY);
  } catch {
    // A browser that keeps nothing asks each time.
    return null;
  }
}

/** A passkey login of Cloudflare counts for ten minutes, and the call needs a moment to get there. */
const COUNTS_MS = 9 * 60_000;

interface Choice {
  purpose: string;
  /** No window opened: the last login of this page may still count. */
  earlier?: true;
  providerId: string;
  attestation: string;
}
interface Prompt {
  action: RequestResponse["action"];
  operation: string;
  devices: Device[];
  access: boolean;
  signal: AbortSignal;
  resolve: (choice: Choice) => void;
  reject: () => void;
}

const idOf = (requirement: unknown) =>
  isRecord(requirement) && typeof requirement.id === "string" ? requirement.id : "";

/** The passkey login of Cloudflare is a window of its own. A key of this browser asks as part of the answer. */
async function verifyBy(purpose: string, signal: AbortSignal): Promise<Choice> {
  if (purpose === "access") await identityLogin("passkey", signal);
  return { purpose, providerId: "", attestation: "" };
}

function Verification({ prompt, client }: { prompt: Prompt; client: Identity }) {
  const [providerId, provider] = useState("");
  const [attestation, token] = useState("");
  const [waiting, wait] = useState(false);
  async function choose(purpose: string) {
    wait(true);
    try {
      prompt.resolve({ ...(await verifyBy(purpose, prompt.signal)), providerId, attestation });
    } catch {
      prompt.reject();
    }
  }
  return (
    <Dialog
      open
      heading={prompt.action === "attest" ? "Submit signed check" : "Verify this request"}
      onClose={prompt.reject}
      footer={<Button onClick={prompt.reject}>Cancel</Button>}
    >
      <div className="request-inbox">
        <strong>
          <RequestText value={client.account.email} />
        </strong>
        <span className="mono">{client.account.origin}</span>
        <strong>
          <RequestText value={prompt.operation} />
        </strong>
        {prompt.action === "attest" ? (
          <>
            <Field
              label="Provider ID"
              value={providerId}
              onChange={(event) => provider(event.target.value)}
              autoComplete="off"
            />
            <Field
              label="Signed assertion"
              type="password"
              value={attestation}
              onChange={(event) => token(event.target.value)}
              autoComplete="off"
            />
            <Button disabled={!providerId || !attestation || waiting} onClick={() => void choose("attest")}>
              Submit check
            </Button>
          </>
        ) : (
          <>
            {prompt.action === "verify" ? (
              <p>Only verify a request that you started.</p>
            ) : (
              <p>Your answer goes out right after it.</p>
            )}
            {prompt.access && (
              <Button disabled={waiting} onClick={() => void choose("access")}>
                {methodLabel("access-passkey")}
              </Button>
            )}
            {prompt.devices.map((device) => (
              <Button disabled={waiting} key={device.id} onClick={() => void choose("key:" + device.id)}>
                {methodLabel("browser-webauthn")} · {device.id.slice(0, 8)}
              </Button>
            ))}
            {!prompt.access && !prompt.devices.length && (
              <p role="alert">
                No supported method is available here. Enroll a passkey or use another device.
              </p>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

function Connected({
  client,
  signOut,
  standing,
  ...view
}: View & {
  client: Identity;
  signOut: () => Promise<void>;
}) {
  const [prompt, show] = useState<Prompt | null>(null);
  const [adding, setAdding] = useState(false);
  const [notice, message] = useState("");
  const [controller, setController] = useState<AbortController | null>(null);
  useEffect(() => {
    const lifetime = new AbortController();
    setController(lifetime);
    return () => lifetime.abort();
  }, [client]);
  const source = useMemo<RequestSource | null>(() => {
    if (!controller) return null;
    const { signal } = controller;
    /** Another tab of this browser can sign in as somebody else meanwhile. kitshn takes no answer of theirs from here. */
    const viewer = client.account.member;
    let snapshot: Awaited<ReturnType<Identity["load"]>> | undefined;
    let version = 0;
    /** For each request with a proof on its way: ends it if the request changed. */
    const proving = new Map<string, () => void>();
    const cancelChanged = () => proving.forEach((check) => check());
    /** What the queue says that an answer has to prove first. */
    const needsOf = ({ requestId, rowId, action }: Pick<RequestResponse, "requestId" | "rowId" | "action">) =>
      snapshot?.needs.find(
        (need) => need.requestId === requestId && need.rowId === rowId && need.action === action,
      )?.requirements ?? [];
    /** The ways that this browser has to prove a requirement, the one that worked the last time first. */
    const waysOf = (devices: readonly Device[], requirement: unknown) => {
      const methods =
        isRecord(requirement) && Array.isArray(requirement.methods) ? requirement.methods : null;
      const access = !methods || methods.includes("access-passkey");
      const keys =
        supportsBrowserKey() && (!methods || methods.includes("browser-webauthn"))
          ? devices.filter((d) => (d.expiresAt === null || d.expiresAt > Date.now()) && d.label === "browser")
          : [];
      const all = [...(access ? ["access"] : []), ...keys.map((d) => "key:" + d.id)];
      // A key of this browser needs no window. Only what worked here before says that the key is in this one.
      const known = all.find((way) => way === lastWay());
      return { access, keys, count: all.length, first: known ?? all[0] };
    };
    const shown = new Set<string>();
    /** A key signs a challenge of kitshn, so a request on screen fetches its own once. Without a key there is none. */
    const early = new Map<string, Promise<Challenge | null>>();
    const earlyOf = (response: RequestResponse, purpose: string, requirement: unknown) =>
      JSON.stringify([response.requestId, response.rowId, response.nonce, purpose, idOf(requirement)]);
    function fetchEarly() {
      for (const request of snapshot?.requests ?? [])
        for (const { id: rowId, nonce, actions } of shown.has(request.id) ? request.rows : []) {
          if (nonce === null || !actions.includes("approve")) continue;
          const response = { requestId: request.id, rowId, nonce, action: "approve" as const };
          const [requirement] = needsOf(response);
          const purpose = waysOf(snapshot!.devices, requirement).first;
          const key = earlyOf(response, purpose ?? "", requirement);
          if (requirement === undefined || !purpose?.startsWith("key:") || early.has(key)) continue;
          early.set(
            key,
            client.challenge(purpose, response, { requirement: idOf(requirement) }, signal).catch(() => null),
          );
        }
    }
    const requirements = async (response: RequestResponse) => {
      const { requirements } = await client.send("requirements", { response }, signal);
      check(Array.isArray(requirements));
      return requirements;
    };
    /** The last proof did not work, such as with a key that is not in this browser. Then the person chooses the way. */
    let failed = false;
    async function collect(response: RequestResponse, requirement?: unknown) {
      try {
        const note = await proof(response, requirement);
        failed = false;
        return note;
      } catch (error) {
        failed = true;
        throw error;
      }
    }
    async function choose(
      response: RequestResponse,
      requirement?: unknown,
    ): Promise<{ choice: Choice; active: AbortSignal }> {
      const { devices, requests } = snapshot ?? (await client.load(response.requestId));
      const request = requests.find((item) => item.id === response.requestId);
      check(request && Date.now() < validThrough(request));
      const attempt = new AbortController();
      // kitshn takes a proof only for the version that the person read. This only closes the window early.
      proving.set(request.id, () => {
        const latest = snapshot?.requests.find((item) => item.id === request.id);
        // A read that failed says nothing about the request.
        if (snapshot && (!latest || readOf(latest) !== readOf(request))) attempt.abort();
      });
      const active = AbortSignal.any([
        signal,
        attempt.signal,
        AbortSignal.timeout(validThrough(request) - Date.now()),
      ]);
      active.throwIfAborted();
      if (requirement !== undefined)
        check(idOf(requirement) && isRecord(requirement) && Array.isArray(requirement.methods));
      const { access, keys, count, first } = waysOf(devices, requirement);
      // The press chose already. Only a browser that blocks the window, or a way that is not here, wants another one.
      const known = response.action !== "attest" && (count === 1 || !failed) ? first : undefined;
      if (known === "access" && Date.now() - client.passkeyAt < COUNTS_MS)
        return { choice: { purpose: known, providerId: "", attestation: "", earlier: true }, active };
      const direct = known
        ? await verifyBy(known, active).catch((error: unknown) => {
            if (error instanceof OpTransportError && error.popupBlocked) return null;
            throw error;
          })
        : null;
      const ask = () =>
        new Promise<Choice>((resolve, reject) => {
          const cancel = () => reject(new Error("Cancelled"));
          active.addEventListener("abort", cancel, { once: true });
          show({
            action: response.action,
            signal: active,
            operation: titleOf(request),
            resolve,
            reject: () => attempt.abort(),
            access,
            devices: keys,
          });
        }).finally(() => show(null));
      const choice = direct ?? (await ask());
      active.throwIfAborted();
      check(Date.now() < validThrough(request));
      if (choice.purpose === "access") client.passkeyAt = Date.now();
      return { choice, active };
    }
    /** Gives what the person should know about it. */
    async function proof(response: RequestResponse, requirement?: unknown): Promise<string> {
      const { choice, active } = await choose(response, requirement).catch((error: unknown) => {
        throw new NotSent(error);
      });
      if (response.action === "attest") {
        const { providerId, attestation } = choice;
        check(
          (await client.send("respond", { response, providerId, attestation }, active)).accepted === true,
        );
      } else {
        const { purpose } = choice;
        const id = idOf(requirement);
        const key = earlyOf(response, purpose, requirement);
        const challenge = await early.get(key);
        // It signs once.
        early.delete(key);
        const at = client.passkeyAt;
        try {
          await answerProved(
            client,
            response,
            active,
            { purpose, ...(id && { requirement: id }) },
            challenge,
          );
        } catch (error) {
          if (!needsPasskey(error)) throw error;
          client.passkeyAt = 0;
          // Nothing was recorded, so the same answer goes out once more, after the window.
          if (choice.earlier) return proof(response, requirement);
          throw error instanceof Refusal ? error : new NotSent(error);
        }
        try {
          localStorage.setItem(WAY_KEY, choice.purpose);
        } catch {
          // A browser without room for it must not lose the answer.
        }
        if (choice.earlier)
          return `Your passkey of ${new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" })} counted.`;
      }
      return "";
    }
    return {
      ...client.account,
      load: async (opened) => {
        const token = ++version;
        try {
          const result = await client.load(opened);
          if (token === version) {
            snapshot = result;
            fetchEarly();
          }
          return result;
        } catch (error) {
          if (token === version) snapshot = undefined;
          throw error;
        } finally {
          if (token === version) cancelChanged();
        }
      },
      subscribe: (invalidate) => {
        const offline = () => {
          version++;
          snapshot = undefined;
          cancelChanged();
        };
        window.addEventListener("offline", offline);
        const unsubscribe = client.subscribe(invalidate);
        return () => {
          window.removeEventListener("offline", offline);
          unsubscribe();
        };
      },
      shows: (id) => {
        shown.add(id);
        fetchEarly();
      },
      reconnect: async () => {
        await identityLogin("session", signal);
        await client.refresh(signal);
      },
      forAWhile: {
        offer: (request) => {
          const { member: viewer, installation } = client.account;
          return client.send("offer", { viewer, installation, request }, signal);
        },
        share: (revision) =>
          new SharingClient(client, () => {}).editor(
            {
              viewer: client.account.member as MemberId,
              revision,
              extendedWrites: true,
              manageTrust: false,
            },
            signal,
          ),
      },
      takeBack: async (requestId) => {
        await takeBack(requestId);
        client.invalidate();
      },
      disown: async (requestId) => {
        const { message: done } = await client.send("disown", { requestId }, signal);
        check(typeof done === "string");
        client.invalidate();
        return done;
      },
      verify: async (response) => {
        try {
          return await collect(response);
        } finally {
          proving.delete(response.requestId);
          client.invalidate();
        }
      },
      respond: async (response) => {
        try {
          if (response.action === "attest") return await collect(response);
          // The answer names the version that the person read, and kitshn refuses it for another one, or without its proof.
          // So nothing is asked before it. A passkey and its answer are one call.
          let [next] = needsOf(response);
          const proved = new Set<string>();
          for (;;) {
            try {
              if (next !== undefined) return await collect(response, next);
              check((await client.send("respond", { response, viewer }, signal)).accepted === true);
              return "";
            } catch (error) {
              if (!(error instanceof Refusal) || error.reason !== "verify-first") throw error;
            }
            try {
              if (next !== undefined) proved.add(JSON.stringify(next));
              [next] = await requirements(response);
              check(next !== undefined && !proved.has(JSON.stringify(next)));
            } catch (error) {
              throw new NotSent(error);
            }
          }
        } finally {
          proving.delete(response.requestId);
          client.invalidate();
        }
      },
    };
  }, [client, controller]);

  async function add() {
    if (!controller || adding) return;
    setAdding(true);
    message("");
    try {
      await holdWhile(enroll(client, controller.signal));
      message("Passkey enrolled.");
    } catch (error) {
      message(reasonFor(error, "Enrollment unconfirmed. Check your devices before trying again."));
    } finally {
      setAdding(false);
      client.invalidate();
    }
  }
  return (
    <>
      {source &&
        standing?.map((request) => (
          <RequestInbox
            key={request.id}
            source={source}
            only="request"
            opened={request.id}
            standing={request}
          />
        ))}
      {source && !standing && (
        <RequestInbox source={source} {...view}>
          <div className="request-inbox">
            <div className="request-row">
              <strong>
                <RequestText value={client.account.email} />
              </strong>
              {supportsBrowserKey() && (
                <>
                  <p>
                    A passkey verifies requests for this account after you sign in. Cloudflare confirms
                    enrollment.
                  </p>
                  <Button disabled={adding || !!prompt} onClick={() => void add()}>
                    {adding ? "Enrolling…" : "Enroll a passkey"}
                  </Button>
                </>
              )}
              {notice && <span role="status">{notice}</span>}
              <Button disabled={adding || !!prompt} onClick={() => void signOut()}>
                Sign out of requests
              </Button>
            </div>
          </div>
        </RequestInbox>
      )}
      {prompt && <Verification prompt={prompt} client={client} />}
    </>
  );
}
