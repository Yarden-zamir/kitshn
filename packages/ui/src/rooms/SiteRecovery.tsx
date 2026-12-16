import { ReadinessCheck, type CheckReadiness } from "./ReadinessCheck.tsx";
import { useRef, useState } from "react";
import { type CardId, type ReleaseProgress, RECEIPT_TTL } from "@kitshn/core/client";
import { OpTransportError, callOp } from "../lib/op.ts";
import { messageOf, useLoad } from "../panels/load.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Button } from "../primitives/Button.tsx";
import {
  dataOf,
  inspect,
  missing,
  pendingKey,
  PendingSite,
  resumeSite,
  reviseSite,
  selectedPages,
  type Missing,
} from "./drop/static-site.ts";
import { checkSiteLink } from "./AutomaticLink.tsx";
import type { DropResult, DropOps } from "./drop/types.ts";
import type { callPluginOpWithPasskey } from "../lib/op-passkey.ts";
import "./site-recovery.css";

type Props = Pick<DropOps, "kernel"> & {
  plugin: typeof callPluginOpWithPasskey;
  reviewStorage?: boolean;
  readiness?: CheckReadiness | undefined;
  viewer: string;
  cardId: CardId | null;
  liveTick: number;
  onRelease?: (id: CardId) => void;
};

async function localReferences(viewer: string, rows: ReleaseProgress[], checked: Set<string>) {
  const unknown: string[] = [];
  try {
    const prefix = pendingKey(viewer);
    for (const key of Object.keys(localStorage).filter((key) => key.startsWith(prefix))) {
      const requestId = key.slice(prefix.length);
      if (rows.some((row) => row.requestId === requestId)) {
        localStorage.removeItem(key);
        continue;
      }
      if (!checked.has(key) && Date.now() - Number(localStorage.getItem(key)) < RECEIPT_TTL) {
        checked.add(key);
        const receipt = await callOp("command.status", { requestId }).catch(() => null);
        if (
          receipt?.ok &&
          receipt.data.op === "card.create" &&
          (receipt.data.outcome === "confirmed" || receipt.data.outcome === "ask")
        ) {
          localStorage.removeItem(key);
          continue;
        }
      }
      unknown.push(key);
    }
  } catch {
    /* The worker can list accepted work even if local storage is unavailable. */
  }
  return unknown;
}

export function SiteRecovery(props: Props) {
  const { viewer, cardId, liveTick } = props;
  const checked = useRef(new Set<string>());
  const unlocked = useRef(false);
  const { state, reload } = useLoad(
    async () => {
      const query = cardId ? { cardId } : {};
      if (unlocked.current) {
        try {
          const rows = dataOf<ReleaseProgress[]>(
            await props.plugin("release.inspect", query, null, {
              passkey: true,
              interactive: false,
              silent: true,
            }),
          );
          return { rows, unknown: cardId ? [] : await localReferences(viewer, rows, checked.current) };
        } catch (e) {
          if (!(e instanceof OpTransportError) || e.status !== 401) throw e;
          unlocked.current = false;
        }
      }
      const rows = await inspect(props, query);
      return { rows, unknown: cardId ? [] : await localReferences(viewer, rows, checked.current) };
    },
    viewer + "/" + cardId,
    liveTick,
  );
  const [notice, setNotice] = useState<{ message: string; requestId?: string }>({ message: "" });
  if (state.status === "loading") return null;
  if (state.status === "failed")
    return (
      <div className="panel-note" role="alert">
        Could not check Site releases.
        <Button
          size="sm"
          onClick={() => {
            checked.current.clear();
            reload();
          }}
        >
          Check again
        </Button>
      </div>
    );
  const { rows, unknown } = state.data;
  const message =
    notice.requestId && !rows.some((r) => r.requestId === notice.requestId && r.state !== "locked")
      ? ""
      : notice.message;
  if (!message && !rows.length && !unknown.length) return null;
  return (
    <section className="site-recovery" aria-label="Site deployments">
      {message && <p role="status">{message}</p>}
      {unknown.map((key) => (
        <div className="panel-note" key={key}>
          <strong>Card creation unconfirmed</strong>
          <p>
            There is no current receipt for this drop. Check the Room before creating another Site. Receipts
            last seven days.
          </p>
          <div className="recovery-actions">
            <Button
              size="sm"
              onClick={() => {
                checked.current.clear();
                reload();
              }}
            >
              Check again
            </Button>
            <Button
              size="sm"
              onClick={() => {
                localStorage.removeItem(key);
                reload();
              }}
            >
              Dismiss on this device
            </Button>
          </div>
        </div>
      ))}
      {rows.map((row) => (
        <ReleaseRow
          key={row.requestId + "/" + row.revision + "/" + row.state}
          row={row}
          unlock={() => {
            unlocked.current = true;
            reload();
          }}
          {...props}
          done={(message, transient) => {
            setNotice(transient ? { message, requestId: row.requestId } : { message });
            reload();
          }}
        />
      ))}
    </section>
  );
}

function ReleaseRow({
  row,
  unlock,
  done,
  onRelease,
  ...props
}: Props & { row: ReleaseProgress; unlock: () => void; done: (text: string, transient?: boolean) => void }) {
  const [left, setLeft] = useState<Missing>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");

  const chooser = useRef<HTMLInputElement>(null);
  const { cardId, revision, requestId, state, source, askId } = row;
  const ops = { ...props, progress: setProgress };
  const [review, setReview] = useState<Awaited<ReturnType<typeof selectedPages>>>();
  const folder = source === "folder" || source === "dist";
  const map = folder || source === "html" || source === "markdown";
  const stopped = state === "denied" || state === "changed" || state === "expired" || state === "superseded";
  const waiting = !revision && askId && !stopped;
  const needFiles = (left && left.count > 0) || (map && state === "deploy" && !waiting);
  const staged = state === "staging";
  const routing = state === "routing" || state === "cleanup";
  const renew = state === "expired" && map && !!cardId;
  const actionable = renew || (!stopped && (map || (routing && source !== "workflow")));
  const [headline, explanation, label] = copy();
  function copy(): [string, string, string] {
    if (review) return ["Review changes", "No changed files have been sent.", ""];
    if (renew)
      return [
        "Approval expired",
        "A new release needs fresh permission and the original files.",
        "Request fresh approval",
      ];
    if (state === "denied")
      return ["Approval declined", "Review the Ask before starting a different deployment.", ""];
    if (stopped)
      return [
        state === "expired" ? "Approval expired" : "Release changed",
        "Review the current Site and permissions before starting a new release.",
        "",
      ];
    if (source === "workflow")
      return ["Repository deployment", "Continue in the original repository workflow.", ""];
    if (state === "cleanup")
      return [
        "Cleanup pending",
        "Keep this Site active. Only the recorded predecessor can be retired.",
        "Retry cleanup",
      ];
    if (state === "routing")
      return [
        "Routing unconfirmed",
        "The Site switched revisions. Check which version visitors can reach.",
        "Check routing",
      ];
    if (source === "machine")
      return [
        state === "activating" ? "Activation unconfirmed" : "Check machine bundle",
        "Continue in the original machine client. It may need the entire bundle again.",
        "",
      ];
    if (source === "client")
      return ["Staged release", "Continue with the original deployment client and manifest.", ""];
    if (waiting)
      return [
        "Approval required",
        "Open the Ask to review it. Check approval here to continue the same drop.",
        "Check approval",
      ];
    if (!staged)
      return [
        "Ready to continue",
        "The Card is saved. Kitshn checks the original files before uploading.",
        folder ? "Choose the same folder" : "Choose the same file",
      ];
    if (!left)
      return ["Upload in progress", "Check which files reached storage before continuing.", "Check upload"];
    if (!left.count)
      return [
        "Ready to activate",
        "All files are present. Activation checks the manifest again.",
        "Activate Site",
      ];
    return [
      row.total === 1 ? "1 file missing" : left.count + " of " + row.total + " files missing",
      "Kitshn checks the original files and sends only missing ones.",
      folder ? "Choose the same folder" : "Choose the same file",
    ];
  }
  async function complete(result: DropResult) {
    if (result.route && !result.route.confirmed && (await checkSiteLink(ops, result.route)))
      return done("Release confirmed.");
    done(result.notice ?? "", result.releaseState === "routing" || result.releaseState === "cleanup");
  }
  async function act(files?: File[], cancel = false) {
    if (busy) return;
    setBusy(true);
    setError("");
    setProgress("");
    try {
      if (cancel) {
        dataOf(await ops.plugin("release.cancel", { requestId }));
        done(cardId ? "Deployment cancelled. The Card and staged files remain." : "Deployment cancelled.");
        return;
      }
      if (staged && !left && cardId && revision) {
        setLeft(await missing(ops, cardId, revision));
        return;
      }
      if (renew || review) {
        const result = await reviseSite(ops, row, review);
        await complete(result);
        return;
      }
      let pages;
      if (files) {
        const [current] = await inspect(ops, { requestId });
        if (!current?.draft || current.revision !== revision)
          throw new Error("This deployment changed. Check again.");
        setProgress("Checking file names and contents");
        const selection = await selectedPages(current.draft, files);
        if (selection.changed.length || selection.removed.length) {
          setReview(selection);
          return;
        }
        pages = selection.pages;
      }
      const result = await resumeSite(ops, row, pages);
      await complete(result);
    } catch (e) {
      if (e instanceof PendingSite || renew || review) done(messageOf(e), !renew && !review);
      else setError(messageOf(e));
    } finally {
      setBusy(false);
      setProgress("");
    }
  }
  if (row.state === "locked") {
    return (
      <article className="recovery-item">
        <strong>Site deployment</strong>
        <p>Use your passkey to see this deployment.</p>
        {error && <p role="alert">{error}</p>}
        <div className="recovery-actions">
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const [current] = await inspect(ops, { requestId });
                if (current && current.state !== "locked") unlock();
                else done("Check the current Site before continuing.");
              } catch (e) {
                setError(messageOf(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            Check with passkey
          </Button>
        </div>
      </article>
    );
  }
  return (
    <article className="recovery-item">
      <div className="recovery-actions">
        {onRelease && <strong>{row.name}</strong>}
        <Tag tone={stopped ? "coral" : left?.count === 0 ? "green" : "warning"}>{headline}</Tag>
      </div>
      <p>{explanation}</p>
      {row.destination && (
        <p>
          Reviewed for {row.destination.public ? "everyone" : "restricted access"} ·{" "}
          <span className="mono">{row.destination.host ?? "No web link"}</span>
        </p>
      )}
      {left && needFiles && !review && (
        <details>
          <summary>
            Missing files{left.count > left.files.length ? " (first " + left.files.length + ")" : ""}
          </summary>
          <ul>
            {left.files.map((file) => (
              <li key={file.path} className="mono">
                {file.path}
              </li>
            ))}
          </ul>
        </details>
      )}
      {revision && (
        <details>
          <summary>Release details</summary>
          <p className="mono">{revision}</p>
          {row.routedAt !== null && <p>Route observed {new Date(row.routedAt).toLocaleString()}</p>}
        </details>
      )}
      {props.readiness && revision && cardId && !stopped && !review && (
        <ReadinessCheck
          label="Activate release"
          reviewStorage={props.reviewStorage === true}
          check={props.readiness}
          call={{ op: "release.activate", input: { cardId, revision } }}
        />
      )}
      {progress && <p role="status">{progress}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="recovery-actions">
        {review && (
          <div className="panel-note">
            <strong>Files changed</strong>
            <p>
              A new revision will replace this pending upload on the same Card. Kitshn will check permissions
              again.
            </p>
            <ul>
              {review.changed.map((path) => (
                <li key={path}>New or changed · {path}</li>
              ))}
              {review.removed.map((path) => (
                <li key={path}>Removed · {path}</li>
              ))}
            </ul>
            <div className="recovery-actions">
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void act()}>
                {row.destination?.public ? "Publish changes for everyone" : "Start new revision"}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => setReview(undefined)}>
                Keep original
              </Button>
            </div>
          </div>
        )}
        {actionable && !review && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => (needFiles ? chooser.current?.click() : void act())}
          >
            {label}
          </Button>
        )}
        {needFiles && (
          <input
            hidden
            type="file"
            ref={chooser}
            multiple={folder}
            {...(folder ? { webkitdirectory: "" } : {})}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (files.length) void act(files);
            }}
          />
        )}
        {askId && !revision && (
          <a href={"/ask/" + encodeURIComponent(askId)} target="_blank" rel="noreferrer">
            Open Ask ↗
          </a>
        )}
        {!review && cardId && onRelease && revision && (
          <Button size="sm" onClick={() => onRelease(cardId)}>
            View release
          </Button>
        )}
        {error && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setLeft(undefined);
              setError("");
              done("");
            }}
          >
            Refresh status
          </Button>
        )}
        {map && !routing && !review && (
          <Button size="sm" disabled={busy} onClick={() => void act(undefined, true)}>
            {stopped ? "Dismiss deployment" : "Cancel deployment"}
          </Button>
        )}
      </div>
    </article>
  );
}
