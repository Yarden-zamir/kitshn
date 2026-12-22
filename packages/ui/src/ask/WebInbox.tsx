import { isRecord } from "@kitshn/core/client";
import { TemporaryAccess } from "./TemporaryAccess.tsx";
import { useEffect, useMemo, useState } from "react";
import type { RequestResponse } from "@kitshn/core/client";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { identityLogin } from "../lib/op.ts";
import { holdWhile } from "../lib/reload.ts";
import { RequestInbox, type RequestSource } from "./RequestInbox.tsx";
import "../styles/controls.css";
import { RequestText, requestWords, validThrough } from "./RequestPrompt.tsx";
import { Identity, check, passkeyLogin, type Device } from "./identity.ts";
import { enroll, prove, supportsBrowserKey } from "./browser-proof.ts";
import { useIdentity, type IdentityState } from "./use-identity.ts";

export default function MobileInbox({ opened }: { opened: string }) {
  const connection = useIdentity(true);
  return connection ? (
    <WebInbox connection={connection} opened={opened} />
  ) : (
    <p className="ask-note">Request review is unavailable on this installation.</p>
  );
}

export function WebInbox({ connection, opened }: { connection: IdentityState; opened?: string }) {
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
  return <Connected client={state} signOut={connection.signOut} {...(opened && { opened })} />;
}

interface Choice {
  purpose: string;
  code: string;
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

function Verification({ prompt, client }: { prompt: Prompt; client: Identity }) {
  const [code, setCode] = useState("");
  const [providerId, provider] = useState("");
  const [attestation, token] = useState("");
  const [waiting, wait] = useState(false);
  async function choose(purpose: string) {
    wait(true);
    try {
      if (purpose === "access") await passkeyLogin(prompt.signal);
      prompt.resolve({ purpose, code, providerId, attestation });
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
              <>
                <p>
                  Enter the code shown where you started this request. Leave it blank only if you started
                  here.
                </p>
                <Field
                  label="Request code"
                  value={code}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={8}
                  onChange={(event) => setCode(event.target.value)}
                />
              </>
            ) : (
              <p>Verify your account, then review the request again before answering.</p>
            )}
            {prompt.access && (
              <Button disabled={waiting} onClick={() => void choose("access")}>
                Cloudflare · valid passkey session (10 min)
              </Button>
            )}
            {prompt.devices.map((device) => (
              <Button disabled={waiting} key={device.id} onClick={() => void choose("key:" + device.id)}>
                Use browser passkey · {device.id.slice(0, 8)}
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
  opened,
  signOut,
}: {
  client: Identity;
  opened?: string;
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
    let cancelChanged: (() => void) | undefined;
    const requirements = async (response: RequestResponse) => {
      const { requirements } = await client.send("requirements", { response }, signal);
      check(Array.isArray(requirements));
      return requirements;
    };
    async function collect(response: RequestResponse, requirement?: unknown) {
      const request = snapshot?.requests.find((item) => item.id === response.requestId);
      check(snapshot && request && Date.now() < validThrough(request));
      const { devices } = snapshot;
      const attempt = new AbortController();
      const matches = (data: typeof snapshot) =>
        JSON.stringify(data?.requests.find((item) => item.id === request.id)) === JSON.stringify(request);
      cancelChanged = () => {
        if (!matches(snapshot)) attempt.abort();
      };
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
      const choice = await new Promise<Choice>((resolve, reject) => {
        const cancel = () => reject(new Error("Cancelled"));
        active.addEventListener("abort", cancel, { once: true });
        show({
          action: response.action,
          signal: active,
          operation: `${requestWords(request)} ${request.target}`,
          resolve,
          reject: () => attempt.abort(),
          access: !methods || methods.includes("access-passkey"),
          devices:
            supportsBrowserKey() && (!methods || methods.includes("browser-webauthn"))
              ? devices.filter(
                  (d) => (d.expiresAt === null || d.expiresAt > Date.now()) && d.label === "browser",
                )
              : [],
        });
      }).finally(() => show(null));
      active.throwIfAborted();
      const latest = await client.load(response.requestId);
      check(matches(latest) && Date.now() < validThrough(request));
      active.throwIfAborted();
      if (response.action === "attest") {
        const { providerId, attestation } = choice;
        check(
          (await client.send("respond", { response, providerId, attestation }, active)).accepted === true,
        );
      } else
        await prove(client, response, active, {
          purpose: choice.purpose,
          code: choice.code,
          ...(isRecord(requirement) && typeof requirement.id === "string" && { requirement: requirement.id }),
        });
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
          if (token === version) cancelChanged?.();
        }
      },
      subscribe: (invalidate) => {
        const offline = () => {
          version++;
          snapshot = undefined;
          cancelChanged?.();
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
      verify: async (response) => {
        try {
          await collect(response);
        } finally {
          cancelChanged = undefined;
          client.invalidate();
        }
      },
      respond: async (response) => {
        try {
          if (response.action === "attest") return await collect(response);
          const review = snapshot?.requests.find((item) => item.id === response.requestId);
          const needed = await requirements(response);
          check(
            review &&
              Date.now() < validThrough(review) &&
              JSON.stringify(review) ===
                JSON.stringify(snapshot?.requests.find((item) => item.id === response.requestId)),
          );
          if (needed.length) {
            await collect(response, needed[0]);
            await requirements(response);
            return "verified" as const;
          }
          check((await client.send("respond", { response }, signal)).accepted === true);
        } finally {
          cancelChanged = undefined;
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
    } catch {
      message("Enrollment unconfirmed. Check your devices before trying again.");
    } finally {
      setAdding(false);
      client.invalidate();
    }
  }
  return (
    <>
      {source && (
        <RequestInbox source={source} {...(opened && { opened })}>
          <div className="request-inbox">
            {controller && (
              <TemporaryAccess
                account={client.account}
                subscribe={client.subscribe}
                changed={client.invalidate}
                send={async (body) => {
                  await client.refresh(controller.signal);
                  return client.send("temporary", body, controller.signal);
                }}
              />
            )}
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
