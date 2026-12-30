import { isRecord, methodLabel } from "@kitshn/core/client";
import { SharingClient } from "./sharing-client.ts";
import { useEffect, useMemo, useState } from "react";
import type { MemberId, RequestResponse, RequestView } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { identityLogin, OpTransportError } from "../lib/op.ts";
import { holdWhile } from "../lib/reload.ts";
import { NotSent, RequestInbox, type RequestSource } from "./RequestInbox.tsx";
import "../styles/controls.css";
import { titleOf, validThrough } from "./RequestPrompt.tsx";
import { RequestText } from "./RequestText.tsx";
import { takeBack } from "./TakeBack.tsx";
import { Identity, check, passkeyLogin, type Device, reasonFor } from "./identity.ts";
import { enroll, prove, supportsBrowserKey } from "./browser-proof.ts";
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

/** The requests of a list read the queue at the same moment, so one read serves them all. */
function sharedReads(source: RequestSource): RequestSource {
  let together: Promise<Awaited<ReturnType<RequestSource["load"]>>> | undefined;
  return {
    ...source,
    load: async (opened) => {
      together ??= Promise.resolve().then(() => {
        together = undefined;
        return source.load();
      });
      const all = await together;
      // One that is over is in no queue. Its own read says what became of it.
      return !opened || all.requests.some((item) => item.id === opened) ? all : source.load(opened);
    },
  };
}

interface Choice {
  purpose: string;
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

/** The passkey login of Cloudflare is a window of its own. A key of this browser asks as part of the answer. */
async function verifyBy(purpose: string, signal: AbortSignal): Promise<Choice> {
  if (purpose === "access") await passkeyLogin(signal);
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
    let snapshot: Awaited<ReturnType<Identity["load"]>> | undefined;
    let version = 0;
    /** For each request with a proof on its way: ends it if the request changed. */
    const proving = new Map<string, () => void>();
    const cancelChanged = () => proving.forEach((check) => check());
    const requirements = async (response: RequestResponse) => {
      const { requirements } = await client.send("requirements", { response }, signal);
      check(Array.isArray(requirements));
      return requirements;
    };
    /** The last proof did not work, such as with a key that is not in this browser. Then the person chooses the way. */
    let failed = false;
    async function collect(response: RequestResponse, requirement?: unknown) {
      try {
        await proof(response, requirement);
        failed = false;
      } catch (error) {
        failed = true;
        throw error;
      }
    }
    async function proof(response: RequestResponse, requirement?: unknown) {
      const request = snapshot?.requests.find((item) => item.id === response.requestId);
      check(snapshot && request && Date.now() < validThrough(request));
      const { devices } = snapshot;
      const attempt = new AbortController();
      const matches = (data: typeof snapshot) =>
        JSON.stringify(data?.requests.find((item) => item.id === request.id)) === JSON.stringify(request);
      proving.set(request.id, () => {
        if (!matches(snapshot)) attempt.abort();
      });
      const active = AbortSignal.any([
        signal,
        attempt.signal,
        AbortSignal.timeout(validThrough(request) - Date.now()),
      ]);
      active.throwIfAborted();
      if (requirement !== undefined)
        check(
          isRecord(requirement) && typeof requirement.id === "string" && Array.isArray(requirement.methods),
        );
      const methods =
        isRecord(requirement) && Array.isArray(requirement.methods) ? requirement.methods : null;
      const access = !methods || methods.includes("access-passkey");
      const keys =
        supportsBrowserKey() && (!methods || methods.includes("browser-webauthn"))
          ? devices.filter((d) => (d.expiresAt === null || d.expiresAt > Date.now()) && d.label === "browser")
          : [];
      const ways = [...(access ? ["access"] : []), ...keys.map((d) => "key:" + d.id)];
      // A key of this browser needs no window. Only what worked here before says that the key is in this one.
      const known = ways.find((way) => way === localStorage.getItem(WAY_KEY));
      // The press chose already. Only a browser that blocks the window, or a way that is not here, wants another one.
      const direct =
        response.action !== "attest" && (ways.length === 1 || (ways.length > 1 && !failed))
          ? await verifyBy(known ?? ways[0]!, active).catch((error: unknown) => {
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
      const latest = await client.load(response.requestId);
      check(matches(latest) && Date.now() < validThrough(request));
      active.throwIfAborted();
      if (response.action === "attest") {
        const { providerId, attestation } = choice;
        check(
          (await client.send("respond", { response, providerId, attestation }, active)).accepted === true,
        );
      } else {
        await prove(client, response, active, {
          purpose: choice.purpose,
          ...(isRecord(requirement) && typeof requirement.id === "string" && { requirement: requirement.id }),
        });
        try {
          localStorage.setItem(WAY_KEY, choice.purpose);
        } catch {
          // A browser without room for it must not lose the answer.
        }
      }
    }
    return {
      ...client.account,
      load: async (opened) => {
        const token = ++version;
        try {
          const result = await client.load(opened);
          if (token === version) snapshot = result;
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
          await collect(response);
        } finally {
          proving.delete(response.requestId);
          client.invalidate();
        }
      },
      respond: async (response) => {
        try {
          if (response.action === "attest") return await collect(response);
          const review = snapshot?.requests.find((item) => item.id === response.requestId);
          const same = () =>
            check(
              review &&
                Date.now() < validThrough(review) &&
                JSON.stringify(review) ===
                  JSON.stringify(snapshot?.requests.find((item) => item.id === response.requestId)),
            );
          // The answer follows its proof at once. It counts only for the version that the person read, here and in kitshn.
          const proved = new Set<string>();
          try {
            for (;;) {
              const [next] = await requirements(response);
              same();
              if (next === undefined) break;
              const id = JSON.stringify(next);
              check(!proved.has(id));
              proved.add(id);
              await collect(response, next);
            }
          } catch (error) {
            throw new NotSent(error);
          }
          check((await client.send("respond", { response }, signal)).accepted === true);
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
  const each = useMemo(() => source && sharedReads(source), [source]);
  return (
    <>
      {each &&
        standing?.map((request) => (
          <RequestInbox
            key={request.id}
            source={each}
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
