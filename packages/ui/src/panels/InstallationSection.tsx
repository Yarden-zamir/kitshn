// "This installation" in Settings (admin): the version, the address, and what kitshn does by itself. Each line is a
// state in words, by its effect. The variables of the Worker behind it stay in the details of the line.
import type { CardId } from "@kitshn/core/client";
import { useState, type ReactNode } from "react";
import { plural } from "../lib/format.ts";
import { Button } from "../primitives/Button.tsx";
import type { IconName } from "../primitives/Icons.tsx";
import type { TagTone } from "../primitives/Tag.tsx";
import { Facts, Row } from "../views/Row.tsx";
import { ago, fullTime } from "./history.ts";
import { HistoryKeptRow } from "./HistoryKept.tsx";
import { Loaded, useLoad, type Load } from "./load.tsx";
import type { InstallationRead, PanelsSource, RuntimeInfo } from "./source.ts";

const DAY = 24 * 60 * 60_000;
/** A daily backup that is older than this missed a day. */
const LATE_BACKUP = 2 * DAY;
/** A version of a published build. A build from source has another name, so nothing can compare it. */
const PUBLISHED = /^[0-9a-f]{12}$/;

export interface InstallationSectionProps {
  readonly source: PanelsSource;
  readonly read: Load<InstallationRead>;
  readonly now: number;
  readonly cardName: (cardId: CardId) => string;
  readonly onBackups: () => void;
  readonly onInspectPlugins: () => void;
  /** Something of this section changed. */
  readonly onReload: () => void;
}

interface State {
  readonly id: string;
  readonly icon: IconName;
  readonly tone: TagTone;
  readonly name: string;
  readonly text?: string;
  readonly facts: readonly (readonly [string, string])[];
  readonly action?: ReactNode;
}

const flag = (on: boolean) => (on ? "on" : "off");

function versionState(version: string | null, read: Load<InstallationRead>): State {
  const newest = read.status === "ready" ? read.data.newest : null;
  const base = {
    id: "version",
    icon: "box",
    text: version ?? "Unknown version",
    facts: [
      ["Version", version ?? "unknown"],
      ["Supported version", newest ?? "unknown"],
    ],
  } as const;
  if (read.status === "loading") return { ...base, tone: "stone", name: "Checking for a newer version…" };
  if (version !== null && version === newest) return { ...base, tone: "green", name: "Up to date" };
  if (version === null || newest === null)
    return { ...base, tone: "stone", name: "Could not check for a newer version" };
  if (!PUBLISHED.test(version)) return { ...base, tone: "stone", name: "Your own build" };
  if (read.status === "ready" && read.data.ahead)
    return { ...base, tone: "green", name: "Newer than the supported version" };
  return {
    ...base,
    tone: "info",
    name: "Not the newest version",
    action: (
      <a
        className="btn sm"
        href="https://github.com/Yarden-zamir/kitshn/blob/main/CHANGELOG.md"
        target="_blank"
        rel="noreferrer"
      >
        What changed ↗
      </a>
    ),
  };
}

function backupState(
  on: boolean,
  read: Load<InstallationRead>,
  { now, cardName, onBackups }: InstallationSectionProps,
): State {
  const variables = [["KITSHN_V3_BACKUP and KITSHN_BACKUP_KEY", flag(on)]] as const;
  const base = { id: "backups", icon: "database", facts: variables } as const;
  if (!on)
    return { ...base, tone: "stone", name: "Backups are off", text: "Apps on your machines have no copy." };
  if (read.status === "loading") return { ...base, tone: "stone", name: "Checking the backups…" };
  if (read.status === "failed")
    return { ...base, tone: "stone", name: "Could not check the backups", text: read.message };
  const apps = read.data.backups.map(({ cardId, at }) => ({ name: cardName(cardId as CardId), at }));
  if (apps.length === 0)
    return { ...base, tone: "green", name: "Backups are on", text: "No app on a machine needs one yet." };
  const facts = [
    ...apps.map(({ name, at }) => [name, at === null ? "No good backup" : fullTime(at)] as const),
    ...variables,
  ];
  const action = (
    <Button size="sm" onClick={onBackups}>
      Backups →
    </Button>
  );
  const missing = apps.filter(({ at }) => at === null);
  if (missing.length > 0)
    return {
      ...base,
      facts,
      action,
      tone: "warning",
      name:
        missing.length === apps.length
          ? "No backups yet"
          : `${plural(missing.length, "app")} without a backup`,
      text: missing.map(({ name }) => name).join(", "),
    };
  // The app that waits longest decides: a fresh copy of another app does not help it.
  const oldest = Math.min(...apps.map(({ at }) => at ?? 0));
  const late = now - oldest > LATE_BACKUP;
  return {
    ...base,
    facts,
    tone: late ? "warning" : "green",
    name: `Last good backup: ${ago(oldest, now)}`,
    ...(late && {
      action,
      text: apps
        .filter(({ at }) => at === oldest)
        .map(({ name }) => name)
        .join(", "),
    }),
  };
}

function states(
  runtime: RuntimeInfo,
  read: Load<InstallationRead>,
  props: InstallationSectionProps,
): readonly State[] {
  const applies = runtime.reconcileEnabled && runtime.cloudflareApiConfigured;
  const { connectedMachines: connected, totalMachines: machines } = runtime;
  const old = read.status === "ready" ? read.data.oldAddress : null;
  return [
    versionState(runtime.version, read),
    {
      id: "address",
      icon: "globe",
      tone: "stone",
      name: runtime.host ?? "Unknown address",
      ...(old && {
        text: `${old.host} works too. ${old.usedAt === null ? "Nobody has used it since kitshn counts." : `Last used ${ago(old.usedAt, props.now)}.`}`,
      }),
      facts: [
        ...(old
          ? ([["Old address last used", old.usedAt === null ? "never" : fullTime(old.usedAt)]] as const)
          : []),
        ["Address", runtime.host ?? "unknown"],
        ["Domain", runtime.zone ?? (runtime.host?.endsWith(".workers.dev") ? "No custom domain" : "unknown")],
      ],
    },
    {
      id: "cloudflare",
      icon: "cloud",
      tone: applies ? "green" : "warning",
      name: applies ? "Applies map changes to Cloudflare" : "Map changes do not reach Cloudflare",
      facts: [
        ["KITSHN_V3_RECONCILE", flag(runtime.reconcileEnabled)],
        ["CLOUDFLARE_API_TOKEN", flag(runtime.cloudflareApiConfigured)],
      ],
    },
    {
      id: "machines",
      icon: "machine",
      tone: runtime.daemonUpgradeEnabled ? "green" : "stone",
      name: runtime.daemonUpgradeEnabled ? "Machines update themselves" : "Machines do not update themselves",
      text: machines === 0 ? "No machine yet" : `${connected} of ${machines} connected`,
      facts: [["KITSHN_V3_DAEMON_UPGRADE", flag(runtime.daemonUpgradeEnabled)]],
    },
    {
      id: "secrets",
      icon: "lock",
      tone: runtime.storesConfigured ? "green" : "warning",
      name: runtime.storesConfigured ? "Secrets are encrypted" : "No card can keep a secret",
      facts: [["KITSHN_STORES_KEY", flag(runtime.storesConfigured)]],
    },
    backupState(runtime.backupConfigured, read, props),
    {
      id: "github",
      icon: "branch",
      tone: runtime.githubAppConfigured ? "green" : "stone",
      name: runtime.githubAppConfigured ? "Connected to GitHub" : "Not connected to GitHub",
      ...(!runtime.githubAppConfigured && { text: "No repo can deploy by itself." }),
      facts: [["GITHUB_APP_ID", flag(runtime.githubAppConfigured)]],
    },
  ];
}

export function InstallationSection(props: InstallationSectionProps) {
  const { source, read, now, onInspectPlugins } = props;
  const plugins = useLoad(source.plugins);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="ops-group" aria-label="This installation">
      <h3>This installation</h3>
      <Loaded state={plugins.state} what="the installation" onRetry={plugins.reload}>
        {({ runtime }) => (
          <ul className="rows">
            {states(runtime, read, props).map(({ id, facts, text = "", ...row }) => (
              <Row
                key={id}
                {...row}
                text={text}
                now={now}
                open={open === id}
                onToggle={() => setOpen(open === id ? null : id)}
              >
                <Facts facts={facts} />
              </Row>
            ))}
            {read.status === "ready" && (
              <HistoryKeptRow
                history={read.data.history}
                set={source.setHistory}
                onSaved={props.onReload}
                now={now}
                open={open === "history"}
                onToggle={() => setOpen(open === "history" ? null : "history")}
              />
            )}
          </ul>
        )}
      </Loaded>
      <div className="ops-row">
        <Button size="sm" onClick={onInspectPlugins}>
          Inspect plugins →
        </Button>
      </div>
    </section>
  );
}
