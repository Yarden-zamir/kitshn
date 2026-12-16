import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { Infrastructure as Inventory, StorageState, BindingPlan } from "@kitshn/edge/reads";
import { fetchWithAuthRedirect } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import "./infrastructure.css";

const messages: Record<StorageState, string> = {
  permission: "Cloudflare denied access. Review the permissions below.",
  unavailable: "Cloudflare did not confirm the check. Try again before making changes.",
  unsupported: "This account or installation does not support this step.",
  conflict: "The Worker or domain does not match this installation, or a route is in use. Check again.",
  "opt-in": "Cloudflare requires you to enable R2 for this account. Review its billing terms there.",
  missing: "The kitshn bucket is missing. Create it before connecting the Worker.",
  pending:
    "The running Worker and Cloudflare disagree about the binding. Wait for deployment and check again.",
  unbound: "The kitshn bucket exists. The Worker still needs its BUCKET binding.",
  readable: "The Worker can read the bucket. Uploads have not been verified recently.",
  verified: "The Worker uploaded, read and removed a test object.",
};
type Action = { action: "prepare" | "test" | "attach" | "detach"; name?: string; id?: string };
type DraftReturn = { ready: boolean; zones: string[] };

async function download(plan: BindingPlan) {
  const { default: runner } = await import("./repair-storage.mjs?raw");
  const file = new Blob([runner, "\nawait run(", JSON.stringify(plan), ");\n"], { type: "text/javascript" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = "kitshn-storage.mjs";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

export function Infrastructure({
  onReturn,
  focus,
}: {
  onReturn?: (result: DraftReturn) => void;
  focus?: "storage" | "domains";
}) {
  const [data, setData] = useState<Inventory>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [ownerVerified, setOwnerVerified] = useState(false);
  const [needsPasskey, setNeedsPasskey] = useState(false);
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [plan, setPlan] = useState<BindingPlan>();
  const active = useRef(false);
  const openedWithPasskey = useRef(false);
  const update = async (change?: Action, unlock = false) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setNotice("");
    try {
      const response = await fetchWithAuthRedirect(
        change || unlock || openedWithPasskey.current ? "/op/passkey/infrastructure" : "/op/infrastructure",
        change
          ? {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...change,
                create: data?.storage === "missing",
                revision: data?.revision,
                operation: crypto.randomUUID(),
              }),
            }
          : { method: "GET", cache: "no-store" },
        !!change || unlock,
        !!change || unlock,
      );
      if (response.status === 403) {
        const refusal = await response.json();
        if (refusal.problem === "paused") {
          setNotice("Resume kitshn before making changes.");
          return;
        }
        setOwnerVerified(refusal.ready === true);
        setNeedsPasskey(refusal.problem === "passkey");
        setData(undefined);
        setPlan(undefined);
        setOwnerOnly(refusal.problem !== "passkey");
        return;
      }
      const value = await response.json();
      if (!response.ok) {
        setNotice(
          value.problem === "busy"
            ? "Another change is in progress. Check again."
            : (messages[value.problem as StorageState] ?? "Check again to see what changed."),
        );
        return;
      }
      if (!value.checked || !Array.isArray(value.zones)) throw new Error();
      const state: Inventory = value;
      if (unlock) openedWithPasskey.current = true;
      setOwnerOnly(false);
      setOwnerVerified(false);
      setNeedsPasskey(false);
      setData(state);
      if (state.plan) setPlan(state.plan);
      else if (state.storage !== "unbound" || state.revision !== plan?.operation) setPlan(undefined);
    } catch {
      setNotice("Could not confirm the result. Check again before retrying.");
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  const refresh = useEffectEvent(() => update());
  useEffect(() => {
    void refresh();
    const recheck = () => {
      if (document.visibilityState === "visible" && !openedWithPasskey.current) void refresh();
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);
  const ready = !notice && (data?.storage === "verified" || ownerVerified);
  const disabled = busy || data?.paused || !!notice;
  const dashboard = "https://dash.cloudflare.com/" + encodeURIComponent(data?.account ?? "");
  const open = (path: string, text: string) => (
    <a href={dashboard + path} target="_blank" rel="noreferrer">
      {text} ↗
    </a>
  );
  const domains = data && (
    <section className="infra-section">
      <h3>Publishing domains</h3>
      {!data.zones.length && (
        <p>No domains attached. Adding one keeps your map address and sign-in unchanged.</p>
      )}
      {data.zones.map((zone) => (
        <div key={zone.name}>
          <div className="ops-row">
            <strong>{zone.name}</strong>
            <Tag>{zone.installed ? "Installed" : "Attached"}</Tag>
          </div>
          {zone.observed === false && (
            <p>Cloudflare did not list this domain as active. Check Zone Read access.</p>
          )}
          {!!zone.dependents.length && <p>In use · {zone.dependents.join(", ")}</p>}
          {!zone.installed && !zone.dependents.length && (
            <>
              <p>Detaching removes the unused Zone Card. DNS stays in Cloudflare.</p>
              <Button
                size="sm"
                disabled={disabled}
                onClick={() => void update({ action: "detach", name: zone.name })}
              >
                Detach {zone.name}
              </Button>
            </>
          )}
        </div>
      ))}
      {data.zoneProblem && (
        <p>
          {data.zoneProblem === "partial"
            ? "Showing the first 50 active zones Cloudflare returned."
            : messages[data.zoneProblem]}
        </p>
      )}
      {!!data.available.length && (
        <>
          <p>
            Add a Zone Card in Private. People need Use on that Card to claim new addresses. This step changes
            no DNS records.
          </p>
          <div className="ops-row">
            {data.available.map((zone) => (
              <Button
                key={zone.id}
                size="sm"
                disabled={disabled || data.worker !== "readable"}
                onClick={() => void update({ action: "attach", ...zone })}
              >
                Add {zone.name}
              </Button>
            ))}
          </div>
        </>
      )}
      {!data.available.length && !data.zoneProblem && open("/home/domains", "Manage domains in Cloudflare")}
    </section>
  );
  const storage = data && (
    <section className="infra-section">
      <div className="ops-row">
        <h3>Site storage</h3>
        <Tag tone={ready ? "green" : "warning"}>
          {ready ? "Verified" : data.storage === "readable" ? "Read checked" : "Needs attention"}
        </Tag>
      </div>
      <p>{messages[data.storage]}</p>
      {ready && data.verifiedAt && <p>Upload checked {new Date(data.verifiedAt).toLocaleString()}</p>}
      {data.storage === "opt-in" && open("/r2/overview", "Enable R2 in Cloudflare")}
      {["missing", "unbound"].includes(data.storage) && (
        <>
          <p>
            Edge Sites, files and configured backups share this bucket. R2 usage can incur charges. Use only a
            bucket dedicated to this installation.
          </p>
          {data.storage === "missing" && (
            <p>An empty bucket cannot restore lost files. Check backups first if you expected data.</p>
          )}
          {!!data.affected.length && <p>Affected apps · {data.affected.join(", ")}</p>}
          {plan && plan.expires > Date.now() ? (
            <>
              <p>
                Run the repair on a computer with Node 22+ and a local CLOUDFLARE_API_TOKEN with Workers
                Scripts Edit. It expires in five minutes.
              </p>
              <Button size="sm" disabled={disabled} onClick={() => void download(plan)}>
                Download repair
              </Button>
              <code>node kitshn-storage.mjs</code>
              <p>
                To roll back, select version {plan.previous} in{" "}
                {open("/workers/services/view/kitshn/production/deployments", "Deployments")}. Keep the
                bucket.
              </p>
            </>
          ) : (
            <>
              <p>
                Prepare a local repair to add BUCKET to the current Worker version. The repair deploys only
                after checking the other settings.
              </p>
              <Button
                variant="primary"
                disabled={disabled}
                onClick={() => void update({ action: "prepare" })}
              >
                {data.storage === "missing" ? "Create bucket and prepare repair" : "Prepare binding repair"}
              </Button>
            </>
          )}
        </>
      )}
      {data.storage === "readable" && (
        <>
          <p>Write, read and delete one small test object. Normal R2 rates apply.</p>
          <Button variant="primary" disabled={disabled} onClick={() => void update({ action: "test" })}>
            Test upload
          </Button>
        </>
      )}
    </section>
  );
  return (
    <div className="infra">
      <div className="ops-row">
        <Button size="sm" onClick={() => void update(undefined, openedWithPasskey.current)} disabled={busy}>
          Check again
        </Button>
        <span role="status">
          {busy ? "Checking…" : data ? "Checked " + new Date(data.checked).toLocaleTimeString() : ""}
        </span>
        {onReturn && (
          <Button
            size="sm"
            variant={ready ? "primary" : "default"}
            disabled={busy}
            onClick={() => onReturn({ ready, zones: data?.zones.map((z) => z.name) ?? [] })}
          >
            {ready || focus === "domains" ? "Return to draft" : "Keep draft"}
          </Button>
        )}
      </div>
      {needsPasskey && (
        <Button disabled={busy} onClick={() => void update(undefined, true)}>
          Review with passkey
        </Button>
      )}
      {ownerOnly && ownerVerified && <p>The owner verified storage. Return to your draft.</p>}
      {ownerOnly && !ownerVerified && (
        <p>
          Ask an owner to open Settings → Infrastructure and{" "}
          {focus === "domains" ? "add the publishing domain" : "check Site storage and test an upload"}. Only
          owners can review Cloudflare settings.
        </p>
      )}
      {notice && <p role="alert">{notice}</p>}
      {data?.paused && <p role="alert">Resume kitshn before changing infrastructure.</p>}
      {focus === "storage" ? storage : domains}
      {focus === "storage" ? domains : storage}
      {data && (
        <section className="infra-section">
          <h3>Cloudflare permissions</h3>
          <p>Worker settings · {data.worker === "readable" ? "Read confirmed" : messages[data.worker]}</p>
          <p>
            R2 bucket ·{" "}
            {data.bucket === "present"
              ? "Found"
              : data.bucket === "missing"
                ? "Missing"
                : messages[data.bucket]}
          </p>
          <p>Read access does not prove permission to change resources.</p>
          <details
            open={
              data.worker === "permission" ||
              data.bucket === "permission" ||
              data.zoneProblem === "permission"
            }
          >
            <summary>Review token permissions</summary>
            <p>
              Edit the existing token for this account. The map needs Workers Scripts Read. Storage needs
              Workers R2 Storage Edit. Domains need Zone Read, DNS Edit and Workers Routes Edit. The local
              repair needs Workers Scripts Edit.
            </p>
            {data.worker === "permission" && (
              <p>
                If the stored token is missing or expired, update only the CLOUDFLARE_API_TOKEN secret in{" "}
                {open("/workers/services/view/kitshn/production/settings", "Worker settings")}. Keep
                credentials out of chat.
              </p>
            )}
            <div className="ops-row">
              {open("/api-tokens", "Account tokens")}
              <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
                User tokens ↗
              </a>
            </div>
          </details>
        </section>
      )}
    </div>
  );
}
