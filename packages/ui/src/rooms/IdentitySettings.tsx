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
} from "./identity-sharing.ts";
import "./share.css";
import { useDraftHold } from "../lib/reload.ts";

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
}: {
  identity: IdentitySharing;
  onCommitted?: () => void;
}) {
  const [baseline] = useState(() => ({ revision: identity.revision, viewer: identity.viewer }));
  const [trust, setTrust] = useState(identity.trust);
  const [saved, setSaved] = useState(false);
  const review = useIdentityReview(
    identity,
    () => {
      setSaved(true);
      onCommitted?.();
    },
    (proposal) => {
      if (!("trust" in proposal)) return null;
      const next = proposal.trust;
      const old = identity.trust;
      return (
        <>
          <p>
            Default · {ageLabel(old.defaultAgeMs)} → {ageLabel(next.defaultAgeMs)}
          </p>
          {old.providers
            .filter((p) => !next.providers.some((n) => n.id === p.id))
            .map((p) => (
              <p key={p.id}>
                Stop trusting {p.id} · {p.issuer}
              </p>
            ))}
          {next.providers
            .filter((p) => !old.providers.some((o) => canonicalJson(o) === canonicalJson(p)))
            .map((p) => (
              <div className="identity-row" key={p.id}>
                <strong>
                  Trust {p.id} · {p.issuer}
                </strong>
                <p>
                  {p.predicate} · {p.subject} · {ageLabel(p.maxLifetimeMs)}
                </p>
                <p className="mono">
                  {p.algorithm} · {canonicalJson(p.publicKey)}
                </p>
              </div>
            ))}
        </>
      );
    },
  );
  useDraftHold(trust, saved || review.uncertain ? trust : undefined);
  if (!identity.manageTrust || baseline.viewer !== identity.viewer) return null;
  if (saved)
    return <p role="status">Settings saved. Check the updated methods before making another change.</p>;
  const { providers, defaultAgeMs } = trust;
  const stale = baseline.revision !== identity.revision;
  const valid = validPins(providers) && Number.isSafeInteger(defaultAgeMs) && defaultAgeMs >= 0;
  const inherited = [...identity.wires.values()].filter((w) =>
    normalizeWireRequirements(w).some((r) => r.kind === "verification" && r.maxAgeMs === null),
  );
  const setProviders = (providers: Trust["providers"]) => setTrust({ ...trust, providers });
  return (
    <section className="identity-stack" aria-label="Verification settings">
      <h3>Trusted methods</h3>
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
          {!identity.extendedWrites || stale ? (
            <p role="status">
              {stale
                ? "Access changed. Reopen settings."
                : ageLabel(identity.trust.defaultAgeMs) + " · Editing unavailable"}
            </p>
          ) : (
            <>
              <Duration
                age={defaultAgeMs}
                change={(age) => {
                  if (age !== null) setTrust({ ...trust, defaultAgeMs: age });
                }}
              />
              <p>
                {inherited.length} visible {inherited.length === 1 ? "Wire follows" : "Wires follow"} this
                default. Overrides stay unchanged. Review any loss of access before saving.
              </p>
              {identity.signedChecks === false && !providers.length ? null : !identity.partial ? (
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
