import {
  routeText,
  type CardId,
  readinessLabel,
  type Readiness,
  type ReadinessCall,
} from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Infrastructure } from "../panels/Infrastructure.tsx";
import { useConnection } from "../panels/Connection.tsx";
import "./readiness.css";

export type CheckReadiness = (call: ReadinessCall) => Promise<Readiness>;

interface Props {
  check: CheckReadiness;
  label: string;
  reviewStorage?: boolean;
  call: ReadinessCall;
}

/** A changed proposal discards the answer and any late response for the previous one. */
export function ReadinessCheck(props: Props) {
  return <Check key={JSON.stringify(props.call)} {...props} />;
}

function SessionRoute({ id, result }: { id: CardId; result: Readiness }) {
  const detail = useConnection(id);
  const [busy, setBusy] = useState(false);
  if (
    !detail?.scope ||
    !result.routeScope ||
    detail.scope.viewer !== result.routeScope.viewer ||
    detail.scope.generation !== result.routeScope.generation
  )
    return <p>Refresh the machine connection before checking this route.</p>;
  const route = detail.observation;
  return (
    <>
      <p>
        Browser relay ·{" "}
        {route
          ? (route.stale ? "Stale · " : "") +
            routeText[route.outcome] +
            " · " +
            new Date(route.attemptedAt).toLocaleTimeString()
          : "Not checked"}
      </p>
      <Button
        size="sm"
        disabled={busy || detail.waiting}
        onClick={async () => {
          setBusy(true);
          try {
            await detail.check();
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Checking route…" : detail.waiting ? "Retry shortly" : "Check route"}
      </Button>
    </>
  );
}

function Check({ check, label, call, reviewStorage }: Props) {
  const [storage, setStorage] = useState(false);
  const [result, setResult] = useState<Readiness | "checking" | "failed" | null>(null);
  async function inspect() {
    setResult("checking");
    try {
      setResult(await check(call));
    } catch {
      setResult("failed");
    }
  }
  function returnToCard() {
    setStorage(false);
    void inspect();
  }
  return (
    <section className="readiness" aria-label={label}>
      <div className="readiness-heading">
        <strong>{label}</strong>
        <Button size="sm" disabled={result === "checking"} onClick={() => void inspect()}>
          {result === "checking" ? "Checking…" : result ? "Check again" : "Check readiness"}
        </Button>
      </div>
      <div role="status" aria-live="polite">
        {result === "failed"
          ? "Could not check readiness. Nothing started. Try again or check server support."
          : result &&
            result !== "checking" && (
              <>
                <strong>{readinessLabel[result.decision]}</strong>
                <p>
                  {reviewStorage && result.action === "review-storage"
                    ? "Static uploads are unavailable. Review the storage setup before uploading."
                    : result.message}
                </p>
                {result.approverId && <p>Approver · {result.approverId}</p>}
                <small>
                  Checked {new Date(result.checkedAt).toLocaleTimeString()}
                  {result.observedAt !== null && (
                    <> · Route observed {new Date(result.observedAt).toLocaleString()}</>
                  )}
                  {result.unconfirmed.length > 0 && <> · Unconfirmed: {result.unconfirmed.join(", ")}</>}
                </small>
              </>
            )}
      </div>
      {result && typeof result === "object" && result.action === "check-route" && call.op === "exec.run" && (
        <SessionRoute id={call.input.cardId as CardId} result={result} />
      )}
      {reviewStorage && result && typeof result === "object" && result.action === "review-storage" && (
        <Button size="sm" onClick={() => setStorage(true)}>
          Review Site storage
        </Button>
      )}
      {storage && (
        <Dialog
          open
          heading="Site storage"
          className="storage-review"
          headerActions={
            <Button size="sm" onClick={returnToCard}>
              Back to Site
            </Button>
          }
          onClose={returnToCard}
        >
          <Infrastructure focus="storage" />
        </Dialog>
      )}
    </section>
  );
}
