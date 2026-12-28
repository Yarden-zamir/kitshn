// The domains and the Site storage of kitshn: the same operations that an agent and the command line call. Whoever has
// no share for one asks an owner, here too.
import { useEffect, useEffectEvent, useState, type SubmitEvent } from "react";
import { HOSTNAME, isIncluded, type NextStep } from "@kitshn/core/client";
import type { DomainList, StorageCheck, StorageState } from "@kitshn/edge/reads";
import { dialogSends } from "../lib/map-requests.ts";
import { callPluginOp, pluginData, resultNotice, type ReadCall } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import "./infrastructure.css";
import { useHold } from "../lib/reload.ts";
import { plural } from "../lib/format.ts";
import { Loaded, messageOf, useLoad } from "./load.tsx";

const messages: Record<StorageState, string> = {
  permission: "Cloudflare denied access. Review the permissions below.",
  unavailable: "Cloudflare did not confirm the check. Try again before making changes.",
  unsupported: "This account or installation does not support this step.",
  conflict: "The Worker does not match this installation, or a deploy goes on. Check again.",
  "opt-in": "Cloudflare requires you to enable R2 for this account. Review its billing terms there.",
  missing: "The kitshn bucket is missing. Create it before connecting the Worker.",
  pending:
    "The running Worker and Cloudflare disagree about the binding. Wait for deployment and check again.",
  unbound: "The kitshn bucket exists. The Worker still needs its BUCKET binding.",
  readable: "The Worker can read the bucket. Uploads have not been verified recently.",
  verified: "The Worker uploaded, read and removed a test object.",
};
type Zone = DomainList["domains"][number];

/** Hostnames inside a zone, as the Worker matches them; every other dependent is a reason without an address. */
const within = (host: string, zone: string) => host === zone || host.endsWith("." + zone);
/** More addresses than this collapse behind a disclosure. */
const INLINE_HOSTS = 3;
/** More addresses than this get a filter. */
const FILTER_HOSTS = 8;
/** More affected apps than this collapse behind a disclosure. */
const INLINE_APPS = 6;

const readDomains = async (call: ReadCall) =>
  pluginData(await callPluginOp("domains.list", {}, null, call)) as DomainList;
const readStorage = async (call: ReadCall) =>
  pluginData(await callPluginOp("storage.check", {}, null, call)) as StorageCheck;

/** Cloudflare fills in the account of whoever opens it. */
const open = (path: string, text: string) => (
  <a href={"https://dash.cloudflare.com/?to=/:account" + path} target="_blank" rel="noreferrer">
    {text} ↗
  </a>
);

/** What a person has to do outside of kitshn. */
const Step = ({ needs }: { readonly needs: NextStep }) => (
  <div className="infra-note" role="status">
    <p>{needs.what}</p>
    <p>
      <a href={needs.where} target="_blank" rel="noreferrer">
        Open {new URL(needs.where).hostname} ↗
      </a>
    </p>
    <p className="muted">{needs.next}</p>
  </div>
);

/** How the last change ended, where it was started. */
interface Outcome {
  readonly at: "domains" | "storage";
  readonly text: string;
  readonly failed: boolean;
  readonly needs?: NextStep | undefined;
  /** The page of the request that it waits for. */
  readonly ask?: string;
}
const Ended = ({ outcome }: { readonly outcome: Outcome }) =>
  outcome.needs ? (
    <Step needs={outcome.needs} />
  ) : (
    <p role={outcome.failed ? "alert" : "status"}>
      {outcome.text}{" "}
      {outcome.ask && (
        <a href={outcome.ask} target="_blank" rel="noreferrer">
          See the request ↗
        </a>
      )}
    </p>
  );

export function Infrastructure({
  onReturn,
  onBack,
  onStorageReady,
  storageBound = false,
  focus,
}: {
  onReturn?: () => void;
  /** Shows `← Settings` at the start of the toolbar. */
  onBack?: () => void;
  onStorageReady?: () => void;
  /** The map says that the Worker has its bucket. */
  storageBound?: boolean;
  focus?: "storage" | "domains";
}) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  useHold(busy);
  const domainRead = useLoad(readDomains);
  const storageRead = useLoad(readStorage);
  const refresh = useEffectEvent(() => {
    domainRead.reload();
    storageRead.reload();
  });
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);
  const check = storageRead.state.status === "ready" ? storageRead.state.data : undefined;
  const ready = check ? check.storage === "verified" : storageBound;
  const told = useEffectEvent(() => onStorageReady?.());
  useEffect(() => {
    if (ready) told();
  }, [ready]);

  const send = async (at: Outcome["at"], name: `${string}.${string}`, input: object, done: string) => {
    setBusy(true);
    setOutcome(null);
    try {
      const result = await dialogSends(callPluginOp(name, input), resultNotice);
      const text = resultNotice(result);
      setOutcome({
        at,
        text: text ?? done,
        failed: !result.ok && "error" in result,
        ...(!result.ok && "error" in result ? { needs: result.error.needs } : {}),
        ...(!result.ok && "askId" in result
          ? { ask: `/ask/${result.askId}${"identityRequest" in result ? "?request=1" : ""}` }
          : {}),
      });
      if (result.ok) refresh();
      return result.ok;
    } catch (error) {
      setOutcome({ at, text: messageOf(error), failed: true });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = (input: { readonly name: string } | { readonly hostname: string }) =>
    send("domains", "domains.add", input, "The domain is added.");
  const ended = (at: Outcome["at"]) => outcome?.at === at && <Ended outcome={outcome} />;

  const domains = (
    <section className="infra-section" aria-label="Publishing domains">
      <h3>Publishing domains</h3>
      {ended("domains")}
      <Loaded
        state={domainRead.state}
        what="the list of domains"
        load={domainRead}
        onRetry={domainRead.reload}
        onUnlock={domainRead.unlock}
        why={domainRead.why}
      >
        {(data) => (
          <Domains
            data={data}
            disabled={busy}
            onAdd={(name) => void add({ name })}
            onRemove={(name) =>
              void send("domains", "domains.remove", { name }, `kitshn does not publish at ${name} any more.`)
            }
          />
        )}
      </Loaded>
      <AddDomain disabled={busy} onAdd={(hostname) => add({ hostname })} />
    </section>
  );
  const storage = (
    <section className="infra-section" aria-label="Site storage">
      <div className="infra-head">
        <h3>Site storage</h3>
        {(check || storageBound) && (
          <Tag tone={ready ? "green" : "warning"}>
            {check?.storage === "verified"
              ? "Verified"
              : !check
                ? "Connected"
                : check.storage === "readable"
                  ? "Read checked"
                  : "Needs attention"}
          </Tag>
        )}
      </div>
      {!check && storageBound && <p className="infra-lead">Storage is connected.</p>}
      {ended("storage")}
      <Loaded
        state={storageRead.state}
        what="the state of the Site storage"
        load={storageRead}
        onRetry={storageRead.reload}
        onUnlock={storageRead.unlock}
        why={storageRead.why}
      >
        {(data) => (
          <Storage
            data={data}
            disabled={busy}
            onCreate={() =>
              void send(
                "storage",
                "storage.create_bucket",
                {},
                "The bucket is there. Connect the Worker next.",
              )
            }
            onTest={() => void send("storage", "storage.test", {}, "The test upload worked.")}
          />
        )}
      </Loaded>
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
          <span role="status">{busy ? "Working…" : ""}</span>
          <Button size="sm" onClick={refresh} disabled={busy}>
            Check again
          </Button>
          {onReturn && (
            <Button size="sm" variant={ready ? "primary" : "default"} disabled={busy} onClick={onReturn}>
              {ready || focus === "domains" ? "Return to draft" : "Keep draft"}
            </Button>
          )}
        </div>
      </div>
      {focus === "storage" ? storage : domains}
      {focus === "storage" ? domains : storage}
      {check && (
        <Permissions
          check={check}
          zones={domainRead.state.status === "ready" ? domainRead.state.data.problem : null}
        />
      )}
    </div>
  );
}

function Domains({
  data,
  disabled,
  onAdd,
  onRemove,
}: {
  readonly data: DomainList;
  readonly disabled: boolean;
  readonly onAdd: (name: string) => void;
  readonly onRemove: (name: string) => void;
}) {
  return (
    <>
      {data.domains.length === 0 ? (
        <p className="muted">No domains yet. Adding one keeps your map address and sign-in unchanged.</p>
      ) : (
        <ul className="ops-list" aria-label="Domains">
          {data.domains.map((zone) => (
            <ZoneItem key={zone.name} zone={zone} disabled={disabled} onRemove={() => onRemove(zone.name)} />
          ))}
        </ul>
      )}
      {data.problem === "partial" && (
        <p className="infra-note">
          Cloudflare returned the first 50 domains. Type the name of any other one below.
        </p>
      )}
      {data.needs && <Step needs={data.needs} />}
      {data.available.length > 0 && (
        <div className="infra-sub">
          <h4>Available in Cloudflare</h4>
          <p className="muted">
            Adding one makes a Zone Card in Private. People need Use on that Card for a new address. This
            changes no DNS records.
          </p>
          <ul className="ops-list" aria-label="Available in Cloudflare">
            {data.available.map(({ name, active }) => (
              <li key={name} className="ops-item infra-available" aria-label={name}>
                <div className="ops-item-main">
                  <span className="infra-zone-line">
                    <strong className="infra-zone-name">{name}</strong>
                    {!active && <Tag tone="warning">Waits for its name servers</Tag>}
                  </span>
                </div>
                <Button size="sm" aria-label={"Add " + name} disabled={disabled} onClick={() => onAdd(name)}>
                  Add
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!data.available.length && !data.problem && open("/domains", "Manage domains in Cloudflare")}
    </>
  );
}

/** Any domain, by its name or by the address that somebody needs. Also for whoever may not see the list. */
function AddDomain({
  disabled,
  onAdd,
}: {
  readonly disabled: boolean;
  readonly onAdd: (hostname: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const wanted = text.trim().toLowerCase();
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (await onAdd(wanted)) setText("");
  };
  return (
    <form className="infra-sub" onSubmit={(event) => void submit(event)}>
      <h4>Add by name or address</h4>
      <div className="infra-filter">
        <input
          className="field"
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="app.example.com"
          aria-label="Domain or address"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Button size="sm" type="submit" disabled={disabled || !HOSTNAME.test(wanted)}>
          Add domain
        </Button>
      </div>
      <p className="muted infra-meta">
        If you may not add it, an owner is asked. After the yes you may use the domain for a day.
      </p>
    </form>
  );
}

function Storage({
  data,
  disabled,
  onCreate,
  onTest,
}: {
  readonly data: StorageCheck;
  readonly disabled: boolean;
  readonly onCreate: () => void;
  readonly onTest: () => void;
}) {
  return (
    <>
      <p className="infra-lead">{messages[data.storage]}</p>
      {data.storage === "verified" && data.verifiedAt && (
        <p className="muted infra-meta">Upload checked {new Date(data.verifiedAt).toLocaleString()}</p>
      )}
      {data.storage === "opt-in" && open("/r2/overview", "Enable R2 in Cloudflare")}
      {(data.storage === "missing" || data.storage === "unbound") && (
        <>
          <div className="infra-note">
            <p>
              Edge Sites, files and configured backups share this bucket. R2 can cost money. Free each month:
              10 GB of storage, 1 million writes and 10 million reads.{" "}
              <a href="https://developers.cloudflare.com/r2/pricing/" target="_blank" rel="noreferrer">
                Prices ↗
              </a>
            </p>
            {data.storage === "missing" && (
              <p>An empty bucket cannot restore lost files. Check backups first if you expected data.</p>
            )}
          </div>
          {!!data.affected.length && <AffectedApps apps={data.affected} />}
          {data.storage === "missing" ? (
            <Button variant="primary" disabled={disabled} onClick={onCreate}>
              Create kitshn bucket
            </Button>
          ) : data.bindingVersion ? (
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
            <p className="infra-note">
              Could not confirm a single active version matching the latest upload. Review{" "}
              {open("/workers/services/view/kitshn/production/deployments", "Deployments")} before changing
              bindings.
            </p>
          )}
        </>
      )}
      {data.storage === "readable" && (
        <>
          <p className="muted">Write, read and delete one small test object. Normal R2 rates apply.</p>
          <Button variant="primary" disabled={disabled} onClick={onTest}>
            Test upload
          </Button>
        </>
      )}
    </>
  );
}

function Permissions({
  check,
  zones,
}: {
  readonly check: StorageCheck;
  readonly zones: DomainList["problem"];
}) {
  return (
    <section className="infra-section" aria-label="Cloudflare permissions">
      <h3>Cloudflare permissions</h3>
      <ul className="ops-list" aria-label="Permission checks">
        <li className="ops-item" aria-label="Worker settings">
          <div className="ops-item-main">
            <strong>Worker settings</strong>
            {check.worker !== "readable" && <span className="muted ops-meta">{messages[check.worker]}</span>}
          </div>
          <Tag tone={check.worker === "readable" ? "green" : "coral"}>
            {check.worker === "readable" ? "Read confirmed" : "Needs attention"}
          </Tag>
        </li>
        <li className="ops-item" aria-label="R2 bucket">
          <div className="ops-item-main">
            <strong>R2 bucket</strong>
            {check.bucket !== "present" && check.bucket !== "missing" && (
              <span className="muted ops-meta">{messages[check.bucket]}</span>
            )}
          </div>
          <Tag tone={check.bucket === "present" ? "green" : check.bucket === "missing" ? "warning" : "coral"}>
            {check.bucket === "present"
              ? "Found"
              : check.bucket === "missing"
                ? "Missing"
                : "Needs attention"}
          </Tag>
        </li>
      </ul>
      <p className="muted infra-meta">Read access does not prove permission to change resources.</p>
      <details
        className="infra-details"
        open={check.worker === "permission" || check.bucket === "permission" || zones === "permission"}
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
          {check.worker === "permission" && (
            <p>
              If the stored token is missing or expired, update only the CLOUDFLARE_API_TOKEN secret in{" "}
              {open("/workers/services/view/kitshn/production/settings", "Worker settings")}. Keep credentials
              out of chat.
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
  );
}

/** One attached or installed domain: its addresses stay compact however many the zone holds. */
function ZoneItem({ zone, disabled, onRemove }: { zone: Zone; disabled: boolean; onRemove: () => void }) {
  const hosts = zone.dependents
    .filter((each) => within(each, zone.name))
    .sort((a, b) => (a === zone.name ? -1 : b === zone.name ? 1 : a.localeCompare(b)));
  const reasons = zone.dependents.filter((each) => !within(each, zone.name));
  const removable = !zone.installed && !zone.dependents.length;
  return (
    <li className="ops-item ops-item-wide infra-zone" aria-label={zone.name}>
      <div className="infra-zone-head">
        <span className="infra-zone-line">
          <strong className="infra-zone-name">{zone.name}</strong>
          <Tag tone={zone.installed ? "info" : "plain"}>
            {isIncluded(zone.name) ? "Included" : zone.installed ? "Installed" : "Added"}
          </Tag>
          {zone.observed !== true && (
            <Tag tone="warning">{zone.observed === null ? "Unconfirmed" : "Not active"}</Tag>
          )}
        </span>
        {removable ? (
          <Button size="sm" aria-label={"Remove " + zone.name} disabled={disabled} onClick={onRemove}>
            Remove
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
      {removable && (
        <p className="muted infra-meta">Nothing uses it. Removing it changes nothing at Cloudflare.</p>
      )}
    </li>
  );
}

function HostList({ zone, hosts }: { zone: string; hosts: readonly string[] }) {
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

function AffectedApps({ apps }: { apps: readonly string[] }) {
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
