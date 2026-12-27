import { useEffect, useEffectEvent, useRef, useState } from "react";
import { isIncluded } from "@kitshn/core/client";
import type { Infrastructure as Inventory, StorageState } from "@kitshn/edge/reads";
import { dialogSends } from "../lib/map-requests.ts";
import { fetchWithAuthRedirect, isRedirectResponse, promptPasskeyLogin } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import "./infrastructure.css";
import { useHold } from "../lib/reload.ts";
import { plural } from "../lib/format.ts";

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
type Zone = Inventory["zones"][number];

/** Hostnames inside a zone, as the Worker matches them; every other dependent is a reason without an address. */
const within = (host: string, zone: string) => host === zone || host.endsWith("." + zone);
/** More addresses than this collapse behind a disclosure. */
const INLINE_HOSTS = 3;
/** More addresses than this get a filter. */
const FILTER_HOSTS = 8;
/** More affected apps than this collapse behind a disclosure. */
const INLINE_APPS = 6;
export function Infrastructure({
  onReturn,
  onBack,
  onStorageReady,
  focus,
}: {
  onReturn?: () => void;
  /** Shows `← Settings` at the start of the toolbar. */
  onBack?: () => void;
  onStorageReady?: () => void;
  focus?: "storage" | "domains";
}) {
  const [data, setData] = useState<Inventory>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [ownerBound, setOwnerBound] = useState(false);
  const [needsPasskey, setNeedsPasskey] = useState(false);
  const [ownerOnly, setOwnerOnly] = useState(false);
  useHold(busy);
  const renew = useRef(false);
  const active = useRef(false);
  const openedWithPasskey = useRef(false);
  const update = async (change?: Action, unlock = false, zoneId?: string, background = false) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setNotice("");
    try {
      if (unlock && renew.current) await promptPasskeyLogin();
      const protectedRead = unlock || openedWithPasskey.current;
      const path =
        (change || protectedRead ? "/op/passkey/infrastructure" : "/op/infrastructure") +
        (zoneId ? "?zone=" + encodeURIComponent(zoneId) : "");
      const init: RequestInit = change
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
        : { method: "GET", cache: "no-store" };
      const sent = (answer: Promise<Response>) =>
        change
          ? dialogSends(answer, ({ ok }) => (ok ? null : "Look at Infrastructure for the reason."))
          : answer;
      // A focus event must never open a login popup or interrupt the draft.
      const response = background
        ? await fetch(path, { ...init, credentials: "same-origin", redirect: "manual" })
        : await sent(fetchWithAuthRedirect(path, init, !!change || protectedRead, !!change || unlock));
      if (background && protectedRead && (isRedirectResponse(response) || response.status === 401)) {
        setNeedsPasskey(true);
        return;
      }
      if (response.status === 403) {
        const refusal = await response.json();
        if (refusal.problem === "paused") {
          setNotice("Resume kitshn before making changes.");
          return;
        }
        if (refusal.problem === "passkey" || refusal.error?.code === "passkey") {
          renew.current = !!change || protectedRead;
          setNeedsPasskey(true);
          setOwnerOnly(false);
          return;
        }
        setOwnerBound(refusal.bound === true);
        if (refusal.bound === true) onStorageReady?.();
        setNeedsPasskey(false);
        setData(undefined);
        setOwnerOnly(true);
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
      renew.current = false;
      setOwnerOnly(false);
      setOwnerBound(false);
      setNeedsPasskey(false);
      setData(state);
      if (state.storage === "verified") onStorageReady?.();
    } catch {
      setNotice("Could not confirm the result. Check again before retrying.");
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  const refresh = useEffectEvent(() => update(undefined, false, undefined, true));
  useEffect(() => {
    void refresh();
    const recheck = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);
  const ready = !notice && (data?.storage === "verified" || ownerBound);
  const disabled = busy || needsPasskey || data?.paused || !!notice;
  const dashboard = "https://dash.cloudflare.com/" + encodeURIComponent(data?.account ?? "");
  const open = (path: string, text: string) => (
    <a href={dashboard + path} target="_blank" rel="noreferrer">
      {text} ↗
    </a>
  );
  const domains = data && (
    <section className="infra-section" aria-label="Publishing domains">
      <h3>Publishing domains</h3>
      {!data.zones.length && (
        <p className="muted">No domains attached. Adding one keeps your map address and sign-in unchanged.</p>
      )}
      {!!data.zones.length && (
        <ul className="ops-list" aria-label="Domains">
          {data.zones.map((zone) => (
            <ZoneItem
              key={zone.name}
              zone={zone}
              disabled={!!disabled}
              onDetach={() => void update({ action: "detach", name: zone.name })}
            />
          ))}
        </ul>
      )}
      {data.zoneProblem && (
        <p className="infra-note">
          {data.zoneProblem === "partial"
            ? "Showing the first 50 active zones Cloudflare returned."
            : messages[data.zoneProblem]}
        </p>
      )}
      {!!data.available.length && (
        <div className="infra-sub">
          <h4>Available in Cloudflare</h4>
          <p className="muted">
            Add a Zone Card in Private. People need Use on that Card to claim new addresses. This step changes
            no DNS records.
          </p>
          <ul className="ops-list" aria-label="Available in Cloudflare">
            {data.available.map((zone) => {
              const check = data.zoneCheck?.id === zone.id ? data.zoneCheck : undefined;
              const eligible = check?.problem === null;
              return (
                <li key={zone.id} className="ops-item infra-available" aria-label={zone.name}>
                  <div className="ops-item-main">
                    <span className="infra-zone-line">
                      <strong className="infra-zone-name">{zone.name}</strong>
                      {eligible && <Tag tone="green">Ready to add</Tag>}
                    </span>
                    {check?.problem && (
                      <p role="status">
                        {check.problem === "conflict"
                          ? "Check the account, active status, Worker routes and custom domains. Choose a zone without existing routes or custom domains."
                          : messages[check.problem]}
                      </p>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant={eligible ? "primary" : "default"}
                    aria-label={(eligible ? "Add " : "Check ") + zone.name}
                    disabled={disabled || data.worker !== "readable"}
                    onClick={() =>
                      void (eligible
                        ? update({ action: "attach", ...zone })
                        : update(undefined, false, zone.id))
                    }
                  >
                    {eligible ? "Add" : "Check"}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!data.available.length && !data.zoneProblem && open("/home/domains", "Manage domains in Cloudflare")}
    </section>
  );
  const storage = data && (
    <section className="infra-section" aria-label="Site storage">
      <div className="infra-head">
        <h3>Site storage</h3>
        <Tag tone={ready ? "green" : "warning"}>
          {ready ? "Verified" : data.storage === "readable" ? "Read checked" : "Needs attention"}
        </Tag>
      </div>
      <p className="infra-lead">{messages[data.storage]}</p>
      {ready && data.verifiedAt && (
        <p className="muted infra-meta">Upload checked {new Date(data.verifiedAt).toLocaleString()}</p>
      )}
      {data.storage === "opt-in" && open("/r2/overview", "Enable R2 in Cloudflare")}
      {["missing", "unbound"].includes(data.storage) && (
        <>
          <div className="infra-note">
            <p>
              Edge Sites, files and configured backups share this bucket. R2 usage can incur charges. Use only
              a bucket dedicated to this installation.
            </p>
            {data.storage === "missing" && (
              <p>An empty bucket cannot restore lost files. Check backups first if you expected data.</p>
            )}
          </div>
          {!!data.affected.length && <AffectedApps apps={data.affected} />}
          {data.storage === "missing" ? (
            <Button variant="primary" disabled={disabled} onClick={() => void update({ action: "prepare" })}>
              Create kitshn bucket
            </Button>
          ) : data.bindingVersion && !disabled ? (
            <ol className="infra-steps" aria-label="Connect the bucket">
              <li>
                Save version <code>{data.bindingVersion}</code> for rollback. Stop if another deployment
                starts.
              </li>
              <li>
                In the kitshn Worker, choose Bindings → Add binding → R2 bucket. Set the variable to{" "}
                <code>BUCKET</code> and select <code>kitshn</code>. Deploy only that change.{" "}
                {open("/workers/services/view/kitshn/production/bindings", "Open Worker bindings")}
              </li>
              <li>
                Return here to test an upload. If the map stops working, roll back in{" "}
                {open("/workers/services/view/kitshn/production/deployments", "Deployments")}. Keep the
                bucket.
              </li>
            </ol>
          ) : (
            !disabled && (
              <p className="infra-note">
                Could not confirm a single active version matching the latest upload. Review{" "}
                {open("/workers/services/view/kitshn/production/deployments", "Deployments")} before changing
                bindings.
              </p>
            )
          )}
        </>
      )}
      {data.storage === "readable" && (
        <>
          <p className="muted">Write, read and delete one small test object. Normal R2 rates apply.</p>
          <Button variant="primary" disabled={disabled} onClick={() => void update({ action: "test" })}>
            Test upload
          </Button>
        </>
      )}
    </section>
  );
  return (
    <div className="infra">
      <div className="infra-toolbar">
        {onBack && (
          <Button size="sm" onClick={onBack}>
            ← Settings
          </Button>
        )}
        <div className="infra-toolbar-end">
          <span role="status">
            {busy ? "Checking…" : data ? "Checked " + new Date(data.checked).toLocaleTimeString() : ""}
          </span>
          <Button
            size="sm"
            onClick={() => void update(undefined, openedWithPasskey.current)}
            disabled={busy || needsPasskey}
          >
            Check again
          </Button>
          {onReturn && (
            <Button size="sm" variant={ready ? "primary" : "default"} disabled={busy} onClick={onReturn}>
              {ready || focus === "domains" ? "Return to draft" : "Keep draft"}
            </Button>
          )}
        </div>
      </div>
      {needsPasskey && (
        <div className="panel-note">
          <p>Cloudflare settings are owner-only. Confirm with your passkey to review them.</p>
          <Button variant="primary" disabled={busy} onClick={() => void update(undefined, true)}>
            Review with passkey
          </Button>
        </div>
      )}
      {ownerOnly && ownerBound && focus === "storage" && (
        <p className="panel-note">Storage is connected. Return to your draft.</p>
      )}
      {ownerOnly && (!ownerBound || focus !== "storage") && (
        <p className="panel-note">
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
        <section className="infra-section" aria-label="Cloudflare permissions">
          <h3>Cloudflare permissions</h3>
          <ul className="ops-list" aria-label="Permission checks">
            <li className="ops-item" aria-label="Worker settings">
              <div className="ops-item-main">
                <strong>Worker settings</strong>
                {data.worker !== "readable" && (
                  <span className="muted ops-meta">{messages[data.worker]}</span>
                )}
              </div>
              <Tag tone={data.worker === "readable" ? "green" : "coral"}>
                {data.worker === "readable" ? "Read confirmed" : "Needs attention"}
              </Tag>
            </li>
            <li className="ops-item" aria-label="R2 bucket">
              <div className="ops-item-main">
                <strong>R2 bucket</strong>
                {data.bucket !== "present" && data.bucket !== "missing" && (
                  <span className="muted ops-meta">{messages[data.bucket]}</span>
                )}
              </div>
              <Tag
                tone={data.bucket === "present" ? "green" : data.bucket === "missing" ? "warning" : "coral"}
              >
                {data.bucket === "present"
                  ? "Found"
                  : data.bucket === "missing"
                    ? "Missing"
                    : "Needs attention"}
              </Tag>
            </li>
          </ul>
          <p className="muted infra-meta">Read access does not prove permission to change resources.</p>
          <details
            className="infra-details"
            open={
              data.worker === "permission" ||
              data.bucket === "permission" ||
              data.zoneProblem === "permission"
            }
          >
            <summary>Review token permissions</summary>
            <div className="infra-details-body">
              <p>Edit the existing token for this account.</p>
              <dl className="infra-perms">
                <dt>Map</dt>
                <dd>
                  <Tag>Workers Scripts Read</Tag>
                </dd>
                <dt>Storage</dt>
                <dd>
                  <Tag>Workers R2 Storage Edit</Tag>
                </dd>
                <dt>Domains</dt>
                <dd>
                  <Tag>Zone Read</Tag>
                  <Tag>DNS Edit</Tag>
                  <Tag>Workers Routes Edit</Tag>
                </dd>
              </dl>
              {data.worker === "permission" && (
                <p>
                  If the stored token is missing or expired, update only the CLOUDFLARE_API_TOKEN secret in{" "}
                  {open("/workers/services/view/kitshn/production/settings", "Worker settings")}. Keep
                  credentials out of chat.
                </p>
              )}
              <div className="infra-links">
                {open("/api-tokens", "Account tokens")}
                <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
                  User tokens ↗
                </a>
              </div>
            </div>
          </details>
        </section>
      )}
    </div>
  );
}

/** One attached or installed domain: its addresses stay compact however many the zone holds. */
function ZoneItem({ zone, disabled, onDetach }: { zone: Zone; disabled: boolean; onDetach: () => void }) {
  const hosts = zone.dependents
    .filter((each) => within(each, zone.name))
    .sort((a, b) => (a === zone.name ? -1 : b === zone.name ? 1 : a.localeCompare(b)));
  const reasons = zone.dependents.filter((each) => !within(each, zone.name));
  const detachable = !zone.installed && !zone.dependents.length;
  return (
    <li className="ops-item ops-item-wide infra-zone" aria-label={zone.name}>
      <div className="infra-zone-head">
        <span className="infra-zone-line">
          <strong className="infra-zone-name">{zone.name}</strong>
          <Tag tone={zone.installed ? "info" : "plain"}>
            {isIncluded(zone.name) ? "Included" : zone.installed ? "Installed" : "Attached"}
          </Tag>
          {zone.observed !== true && (
            <Tag tone="warning">{zone.observed === null ? "Unconfirmed" : "Not active"}</Tag>
          )}
        </span>
        {detachable ? (
          <Button size="sm" aria-label={"Detach " + zone.name} disabled={disabled} onClick={onDetach}>
            Detach
          </Button>
        ) : hosts.length ? (
          <span className="muted infra-count">{plural(hosts.length, "address", "addresses")}</span>
        ) : (
          // References without an address say so on their own line below.
          !reasons.length && <span className="muted infra-count">Unused</span>
        )}
      </div>
      {isIncluded(zone.name) && (
        <p className="muted infra-meta">
          Your Cloudflare account has this domain already. It is only for pages, and each page uses one of the
          100 Workers of the free plan. For anything else, add a domain of yours.
        </p>
      )}
      {zone.observed === null && <p className="muted infra-meta">Active status unconfirmed.</p>}
      {zone.observed === false && (
        <p className="muted infra-meta">
          Cloudflare did not list this domain as active. Check Zone Read access.
        </p>
      )}
      {hosts.length > INLINE_HOSTS ? (
        <HostList zone={zone.name} hosts={hosts} />
      ) : hosts.length ? (
        <ul className="infra-chips" aria-label={"Addresses on " + zone.name}>
          {hosts.map((host) => (
            <li key={host} className="infra-host-chip">
              {host}
            </li>
          ))}
        </ul>
      ) : null}
      {!!reasons.length && (
        <p className="muted infra-meta infra-refs">Active references: {reasons.join(" · ")}</p>
      )}
      {detachable && (
        <p className="muted infra-meta">Detaching removes the unused Zone Card. DNS stays in Cloudflare.</p>
      )}
    </li>
  );
}

function HostList({ zone, hosts }: { zone: string; hosts: string[] }) {
  const [query, setQuery] = useState("");
  // The filter goes away at FILTER_HOSTS or fewer, so must its query: nothing could clear it.
  const term = hosts.length > FILTER_HOSTS ? query.trim().toLowerCase() : "";
  const shown = term ? hosts.filter((host) => host.toLowerCase().includes(term)) : hosts;
  return (
    <details className="infra-details infra-hosts">
      <summary>Show {plural(hosts.length, "address", "addresses")}</summary>
      <div className="infra-details-body">
        {hosts.length > FILTER_HOSTS && (
          <div className="infra-filter">
            <input
              className="field"
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="Filter addresses"
              aria-label={"Filter addresses for " + zone}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <span role="status">{term ? `Showing ${shown.length} of ${hosts.length}` : ""}</span>
          </div>
        )}
        {shown.length ? (
          // Focusable so a keyboard can scroll it in Safari too.
          <ul className="infra-chips infra-host-scroll" aria-label={"Addresses on " + zone} tabIndex={0}>
            {shown.map((host) => (
              <li key={host} className="infra-host-chip">
                {host}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted infra-meta">No addresses match.</p>
        )}
      </div>
    </details>
  );
}

function AffectedApps({ apps }: { apps: string[] }) {
  const chips = (
    <ul className="infra-chips" aria-label="Affected apps">
      {apps.map((app, index) => (
        // Card names can repeat.
        <li key={index} className="infra-app-chip">
          {app}
        </li>
      ))}
    </ul>
  );
  if (apps.length <= INLINE_APPS)
    return (
      <div className="infra-affected">
        <span className="label">Affected apps</span>
        {chips}
      </div>
    );
  return (
    <details className="infra-details infra-affected">
      <summary>Show {plural(apps.length, "affected app")}</summary>
      <div className="infra-details-body">{chips}</div>
    </details>
  );
}
