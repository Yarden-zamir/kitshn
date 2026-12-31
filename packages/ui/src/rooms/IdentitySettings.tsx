import { canonicalJson, normalizeWireRequirements } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Duration } from "./Requirements.tsx";
import { useIdentityReview } from "./IdentityReview.tsx";
import {
  ageLabel,
  methodLabel,
  methodLimit,
  type CheckProvider,
  type IdentitySharing,
  type Trust,
  trustCall,
} from "../ask/identity-sharing.ts";
import { sendReviewed } from "../ask/sharing-client.ts";
import { ASKED, NO_REPLY } from "../lib/op.ts";
import "./share.css";
import { useHold } from "../lib/reload.ts";

const keyFields = {
  ES256: { fixed: { kty: "EC", crv: "P-256" }, fields: ["x", "y"] },
  RS256: { fixed: { kty: "RSA" }, fields: ["n", "e"] },
  EdDSA: { fixed: { kty: "OKP", crv: "Ed25519" }, fields: ["x"] },
} as const;

const newProvider: CheckProvider = {
  id: "",
  issuer: "",
  predicate: "",
  subject: "",
  maxLifetimeMs: 60000,
  algorithm: "ES256",
  publicKey: keyFields.ES256.fixed,
};

function validPins(providers: Trust["providers"]) {
  return (
    new Set(providers.map((p) => p.id)).size === providers.length &&
    providers.every(
      (p) =>
        [p.id, p.predicate, p.subject].every((s) => /^[^\s\p{Cc}]{1,400}$/u.test(s)) &&
        p.issuer.trim() &&
        p.issuer.length <= 400 &&
        Number.isSafeInteger(p.maxLifetimeMs) &&
        p.maxLifetimeMs > 0 &&
        keyFields[p.algorithm].fields.every((key) => /^[a-zA-Z0-9_-]{1,2048}$/.test(p.publicKey[key] ?? "")),
    )
  );
}

function ProviderEditor({
  provider,
  change,
  remove,
}: {
  provider: CheckProvider;
  change: (p: CheckProvider) => void;
  remove: () => void;
}) {
  const { algorithm, publicKey } = provider;
  return (
    <div className="identity-stack identity-row">
      <div className="share-line">
        <strong>{provider.id || "New provider"}</strong>
        <Button size="sm" onClick={remove}>
          Remove provider
        </Button>
      </div>
      {(["id", "issuer", "predicate", "subject"] as const).map((field) => (
        <Field
          key={field}
          label={
            { id: "Provider ID", issuer: "Issuer", predicate: "Signed claim", subject: "Subject" }[field]
          }
          value={provider[field]}
          maxLength={400}
          onChange={(e) => change({ ...provider, [field]: e.target.value })}
        />
      ))}
      <Field
        type="number"
        label="Maximum lifetime in seconds"
        min="0.001"
        step="0.001"
        value={provider.maxLifetimeMs / 1000 || ""}
        onChange={(e) => change({ ...provider, maxLifetimeMs: Math.round(e.target.valueAsNumber * 1000) })}
      />
      <span className="label">Public signing key</span>
      <Segmented
        label="Algorithm"
        value={algorithm}
        options={(Object.keys(keyFields) as CheckProvider["algorithm"][]).map((value) => ({
          value,
          label: value,
        }))}
        onChange={(next) => {
          if (next !== algorithm) change({ ...provider, algorithm: next, publicKey: keyFields[next].fixed });
        }}
      />
      {keyFields[algorithm].fields.map((key) => (
        <Field
          key={key}
          autoComplete="off"
          label={"Public JWK · " + key}
          value={publicKey[key] ?? ""}
          maxLength={2048}
          onChange={(e) => change({ ...provider, publicKey: { ...publicKey, [key]: e.target.value } })}
        />
      ))}
    </div>
  );
}

/** Mount per installation and viewer. Refresh the snapshot on durable commit. */
export function IdentitySettings({
  identity,
  onCommitted,
  onUnconfirmed,
}: {
  identity: IdentitySharing;
  onCommitted?: () => void;
  /** No answer came. A change ends this login, so only a new one can read which settings count now. */
  onUnconfirmed?: () => void;
}) {
  const [viewer] = useState(identity.viewer);
  /** What this person typed, and the settings that it began from. null: nothing, so the form follows kitshn. */
  const [draft, setDraft] = useState<{ readonly trust: Trust; readonly was: Trust } | null>(null);
  /** The map that these settings were saved on. The next one brings the new settings. */
  const [saved, setSaved] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const review = useIdentityReview(
    identity,
    (_edit, waits) => {
      setAsked(waits !== undefined);
      setDraft(null);
      if (waits !== undefined) return;
      setSaved(identity.revision);
      onCommitted?.();
    },
    (edit, read) => {
      if (!("trust" in edit) || !read) throw Error("Settings sends only what its person read.");
      return sendReviewed("verification.set", trustCall(edit.trust, identity.trust), read).catch(
        (error: unknown) => {
          // Any other error came before anything went out, such as a cancelled passkey.
          if (error instanceof Error && error.message === NO_REPLY) onUnconfirmed?.();
          throw error;
        },
      );
    },
  );
  const trust = draft?.trust ?? identity.trust;
  const setTrust = (next: Trust) => setDraft({ trust: next, was: draft?.was ?? identity.trust });
  useHold(canonicalJson(trust) !== canonicalJson(draft?.was ?? trust));
  if (!identity.changesTrust || viewer !== identity.viewer) return null;
  if (saved === identity.revision)
    return <p role="status">Settings saved. Check the updated methods before making another change.</p>;
  const { providers, defaultAgeMs } = trust;
  // Another change of the map does not matter to what was typed. One of these settings does.
  const stale = draft !== null && canonicalJson(draft.was) !== canonicalJson(identity.trust);
  const others =
    draft !== null && canonicalJson(draft.was.providers) !== canonicalJson(identity.trust.providers);
  /** Only what this person changed goes on top of the settings of now. The rest is what somebody else set. */
  const goOn = () => {
    if (!draft) return;
    const mine = <K extends "defaultAgeMs" | "providers">(key: K): Trust[K] =>
      (canonicalJson(draft.trust[key]) === canonicalJson(draft.was[key]) ? identity.trust : draft.trust)[key];
    const next = { ...draft.trust, defaultAgeMs: mine("defaultAgeMs"), providers: mine("providers") };
    setDraft({ trust: next, was: identity.trust });
  };
  const valid = validPins(providers) && Number.isSafeInteger(defaultAgeMs) && defaultAgeMs >= 0;
  const inherited = [...identity.wires.values()].filter((w) =>
    normalizeWireRequirements(w).some((r) => r.kind === "verification" && r.maxAgeMs === null),
  );
  const setProviders = (providers: Trust["providers"]) => setTrust({ ...trust, providers });
  return (
    <section className="identity-stack" aria-label="Verification settings">
      <h3>Trusted methods</h3>
      {asked && <p role="status">{`${ASKED} Nothing changes before it. Your Inbox shows the request.`}</p>}
      {review.active ? (
        review.controls
      ) : (
        <>
          {identity.methods.map((method) => {
            const limit = methodLimit(method, defaultAgeMs);
            return (
              <p key={method.id}>
                {methodLabel(method.id)}
                {limit && " · " + limit}
              </p>
            );
          })}
          <p>
            Trusted devices sign actions with a key you approved at enrollment. Kitshn cannot confirm the
            hardware or how you unlocked it.
          </p>
          <strong>Default for permissions that require verification</strong>
          {!identity.extendedWrites || identity.paused ? (
            <p role="status">{ageLabel(identity.trust.defaultAgeMs) + " · Editing unavailable"}</p>
          ) : stale ? (
            <>
              <p role="status">
                Somebody changed these settings meanwhile. What you typed is not saved. The default is now:{" "}
                {ageLabel(identity.trust.defaultAgeMs)}.{others && " The trusted providers changed too."}
              </p>
              <Button onClick={goOn}>Go on with mine</Button>
              <Button onClick={() => setDraft(null)}>Start again from theirs</Button>
            </>
          ) : (
            <>
              <Duration
                age={defaultAgeMs}
                change={(age) => {
                  if (age !== null) setTrust({ ...trust, defaultAgeMs: age });
                }}
              />
              <p>
                {inherited.length === 1 ? "1 share follows" : `${inherited.length} shares follow`} this time.
                A share with a time of its own stays as it is.
              </p>
              {identity.signedChecks === false && !providers.length ? null : identity.manageTrust &&
                !identity.partial ? (
                <>
                  <h3>Signed checks</h3>
                  <p>
                    Trust only the public key for the named claim and subject. Each check covers one request
                    and its exact effects. Trust changes can invalidate pending answers and proofs.
                  </p>
                  {providers.map((provider, index) => (
                    <ProviderEditor
                      key={index}
                      provider={provider}
                      change={(next) => setProviders(providers.map((p, i) => (i === index ? next : p)))}
                      remove={() => setProviders(providers.filter((_, i) => i !== index))}
                    />
                  ))}
                  <Button
                    disabled={providers.length >= 128}
                    onClick={() => setProviders([...providers, newProvider])}
                  >
                    + Add trusted provider
                  </Button>
                  {!validPins(providers) && (
                    <p role="alert">
                      Use unique provider IDs, complete claims and public base64url key fields.
                    </p>
                  )}
                </>
              ) : (
                <p>Trusted providers are hidden and will stay unchanged.</p>
              )}
              <Button
                variant="primary"
                disabled={!valid || canonicalJson(trust) === canonicalJson(identity.trust)}
                onClick={() => void review.start({ trust })}
              >
                Review settings
              </Button>
            </>
          )}
        </>
      )}
    </section>
  );
}
