import {
  DEFAULT_VERIFICATION_METHODS,
  VERIFICATION_AGES_MS,
  type MemberId,
  type WireRequirement,
} from "@kitshn/core/client";
import { useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Field } from "../primitives/Field.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { ageLabel, methodLabel, methodLimit, type IdentitySharing } from "../ask/identity-sharing.ts";
import "./requirements.css";

/** What the condition means, for whoever chooses it. */
export const AT_PAGE_SAYS =
  "kitshn shows each change on its own page first, and runs it after a yes there. A call without a page of kitshn is refused.";

export function Duration({
  age,
  inherit,
  change,
}: {
  age: number | null;
  inherit?: number;
  change: (value: number | null) => void;
}) {
  const [custom, setCustom] = useState(age !== null && !VERIFICATION_AGES_MS.some((ms) => ms === age));
  return (
    <>
      <span className="label">Accept previous verification for</span>
      <div className="pick" role="group" aria-label="Accept previous verification for">
        {inherit !== undefined && (
          <Button
            size="sm"
            pressed={age === null}
            onClick={() => {
              setCustom(false);
              change(null);
            }}
          >
            Installation default · {ageLabel(inherit)}
          </Button>
        )}
        {VERIFICATION_AGES_MS.map((ms) => (
          <Button
            key={ms}
            size="sm"
            pressed={!custom && age === ms}
            onClick={() => {
              setCustom(false);
              change(ms);
            }}
          >
            {ageLabel(ms)}
          </Button>
        ))}
        <Button
          size="sm"
          pressed={custom}
          onClick={() => {
            setCustom(true);
            if (!custom) change(NaN);
          }}
        >
          Custom
        </Button>
      </div>
      {custom && (
        <Field
          label="Custom duration in seconds"
          type="number"
          min="0.001"
          step="0.001"
          value={age !== null && Number.isFinite(age) ? age / 1000 : ""}
          onChange={(e) => {
            const n = e.target.valueAsNumber;
            change(n > 0 ? Math.round(n * 1000) || NaN : NaN);
          }}
          error={Number.isSafeInteger(age) ? null : "Enter a positive duration."}
        />
      )}
      {(age ?? inherit) === 0 && <p>Each action needs fresh, one-use verification.</p>}
    </>
  );
}

function toggle(ids: readonly string[], id: string) {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}

export function Requirements({
  identity,
  rows,
  change,
  approvers,
  nameOf,
  mayAsk,
  error,
  limit,
}: {
  identity: IdentitySharing;
  rows: readonly WireRequirement[];
  change: (rows: readonly WireRequirement[]) => void;
  /** The names of everybody who can approve. A tap adds or removes one. */
  approvers: (picked: readonly MemberId[], toggle: (id: MemberId) => void) => ReactNode;
  nameOf: (id: MemberId) => string;
  /** Whether somebody who gets this share can also give the approval of this Member. */
  mayAsk: (approver: MemberId) => boolean;
  error: string | null;
  /** What the Wire allows with these rows, when that is less than its scope. */
  limit: string | null;
}) {
  const [adding, setAdding] = useState(false);
  const add = (row: WireRequirement) => {
    change([...rows, row]);
    setAdding(false);
  };
  const { providers, defaultAgeMs } = identity.trust;
  const asked = rows.flatMap((row) => (row.kind === "approval" ? [row] : []));
  return (
    <div className="identity-stack" role="group" aria-label="Requirements">
      <span className="label">Who has to approve each change</span>
      <div className="pick" role="group" aria-label="Who has to approve">
        {approvers(
          asked.map((row) => row.memberId),
          (memberId) =>
            change(
              asked.some((row) => row.memberId === memberId)
                ? rows.filter((row) => row.kind !== "approval" || row.memberId !== memberId)
                : [...rows, { kind: "approval", memberId, self: true }],
            ),
        )}
      </div>
      {asked.length > 1 && (
        <p>
          {asked.length === 2 ? "Both" : `All ${asked.length}`} have to approve. From a group, one is enough.
        </p>
      )}
      {/* It shows only where it matters, or where it says no already. */}
      {asked
        .filter((row) => !row.self || mayAsk(row.memberId))
        .map((row) => (
          <Checkbox
            key={row.memberId}
            label={`${nameOf(row.memberId)} may approve their own requests`}
            checked={row.self}
            onChange={() => change(rows.map((each) => (each === row ? { ...row, self: !row.self } : each)))}
          />
        ))}
      <div className="share-line requirement-heading">
        <strong>Other conditions</strong>
        {rows.length === asked.length && <span className="muted">None</span>}
        <button
          type="button"
          aria-label="+ Add condition"
          aria-expanded={adding}
          disabled={rows.length >= 32}
          onClick={() => setAdding(!adding)}
        >
          <Icon name="plus" /> Add
        </button>
      </div>
      {rows.map((row, index) => {
        if (row.kind === "approval") return null;
        const replace = (next: WireRequirement) => change(rows.map((r, i) => (i === index ? next : r)));
        const age = row.kind === "verification" ? (row.maxAgeMs ?? defaultAgeMs) : 0;
        const title = {
          verification: "Verify caller",
          "signed-check": "Signed check",
          page: "Ask the person at the page",
        }[row.kind];
        return (
          <div
            key={index + "-" + row.kind}
            className="identity-stack identity-row requirement-item"
            role="group"
            aria-label={title}
          >
            <div className="share-line">
              <strong>{title}</strong>
              <Button
                size="sm"
                aria-label={"Remove requirement " + (index + 1)}
                onClick={() => change(rows.filter((_, i) => i !== index))}
              >
                <Icon name="x" />
              </Button>
            </div>
            {row.kind === "page" && <p className="muted">{AT_PAGE_SAYS}</p>}
            {row.kind === "verification" && (
              <>
                <Duration
                  age={row.maxAgeMs}
                  inherit={defaultAgeMs}
                  change={(maxAgeMs) => replace({ ...row, maxAgeMs })}
                />
                <span className="label">Any of these methods</span>
                {[...new Set([...identity.methods.map((m) => m.id), ...row.methods])].map((id) => {
                  const reason = methodLimit(
                    identity.methods.find((m) => m.id === id),
                    age,
                  );
                  const checked = row.methods.includes(id);
                  const changeMethod = () => replace({ ...row, methods: toggle(row.methods, id) });
                  if (reason)
                    return (
                      <div key={id}>
                        <p>{methodLabel(id)} · Unavailable</p>
                        {reason !== "Unavailable" && <small>{reason}</small>}
                        {checked && (
                          <div className="share-line">
                            <small>Allowed if supported later</small>
                            <Button
                              size="sm"
                              aria-label={"Exclude " + methodLabel(id)}
                              onClick={changeMethod}
                            >
                              Exclude
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  return (
                    <Checkbox key={id} label={methodLabel(id)} checked={checked} onChange={changeMethod} />
                  );
                })}
                <p>
                  Session expiry and revocation can end reuse sooner. External sites still enforce their own
                  Access policy.
                </p>
              </>
            )}
            {row.kind === "signed-check" && (
              <>
                <strong>
                  {row.predicate} · {row.subject}
                </strong>
                <span className="label">Any trusted issuer</span>
                {providers
                  .filter((p) => p.predicate === row.predicate && p.subject === row.subject)
                  .map((p) => (
                    <Checkbox
                      key={p.id}
                      label={p.id + " · " + p.issuer}
                      checked={row.issuers.includes(p.id)}
                      onChange={() => replace({ ...row, issuers: toggle(row.issuers, p.id) })}
                    />
                  ))}
                {row.issuers
                  .filter(
                    (id) =>
                      !providers.some(
                        (p) => p.id === id && p.subject === row.subject && p.predicate === row.predicate,
                      ),
                  )
                  .map((id) => (
                    <Button
                      key={id}
                      size="sm"
                      onClick={() => replace({ ...row, issuers: toggle(row.issuers, id) })}
                    >
                      Remove unavailable issuer · {id}
                    </Button>
                  ))}
                {Object.entries(row.parameters).map(([key, value], i) => {
                  const params = Object.entries(row.parameters);
                  const update = (k: string, v: string) =>
                    replace({
                      ...row,
                      parameters: Object.fromEntries(params.map((pair, j) => (i === j ? [k, v] : pair))),
                    });
                  return (
                    <div className="identity-stack" key={i}>
                      <Field
                        label="Parameter name"
                        value={key}
                        onChange={(e) => {
                          const k = e.target.value;
                          if (!Object.hasOwn(row.parameters, k)) update(k, value);
                        }}
                      />
                      <Field
                        label="Exact value"
                        value={value}
                        onChange={(e) => update(key, e.target.value)}
                      />
                      <Button
                        size="sm"
                        onClick={() =>
                          replace({
                            ...row,
                            parameters: Object.fromEntries(params.filter((_, j) => i !== j)),
                          })
                        }
                      >
                        Remove parameter
                      </Button>
                    </div>
                  );
                })}
                <Button
                  size="sm"
                  disabled={Object.hasOwn(row.parameters, "") || Object.keys(row.parameters).length >= 32}
                  onClick={() => replace({ ...row, parameters: { ...row.parameters, "": "" } })}
                >
                  + Add parameter
                </Button>
              </>
            )}
          </div>
        );
      })}
      {error && (
        <p role="alert" className="share-warning">
          {error}
        </p>
      )}
      {limit && (
        <details className="share-warning">
          <summary>Some things do not work with this yet.</summary>
          {limit}
        </details>
      )}
      {rows.length > 0 && (
        <p className="muted">Another share can give the same person access without this.</p>
      )}
      {adding && (
        <div className="identity-stack identity-row">
          {!rows.some((row) => row.kind === "page") && (
            <Button size="sm" disabled={asked.length > 0} onClick={() => add({ kind: "page" })}>
              Ask the person at the page
            </Button>
          )}
          {asked.length > 0 && (
            <p className="muted">
              A share asks the person at the page or a Member. Remove the approver above to choose the page.
            </p>
          )}
          <Button
            size="sm"
            onClick={() =>
              add({ kind: "verification", methods: DEFAULT_VERIFICATION_METHODS, maxAgeMs: null })
            }
          >
            Verify caller
          </Button>
          {(identity.signedChecks !== false || providers.length > 0) && (
            <span className="label">Signed check</span>
          )}
          {identity.signedChecks !== false && !providers.length && (
            <p>No trusted check providers. An owner can add one in settings.</p>
          )}
          {providers.map((p) => (
            <Button
              key={p.id}
              size="sm"
              onClick={() =>
                add({
                  kind: "signed-check",
                  predicate: p.predicate,
                  subject: p.subject,
                  issuers: [p.id],
                  parameters: {},
                })
              }
            >
              {p.predicate} · {p.subject} · {p.id}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
