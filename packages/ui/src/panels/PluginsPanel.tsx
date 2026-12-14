// Plugins (admin): what `plugins.list` (`GET /api/plugins`) reports. The edge plugins with the reason of each one that is
// off, and each machine with its protocol, daemon version and the built-in and external plugins that it loaded.
import { useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { Loaded, useLoad } from "./load.tsx";
import type { EdgePluginInfo, MachinePluginsInfo, PanelsSource } from "./source.ts";

type Op = EdgePluginInfo["ops"][number];
type Protocol = MachinePluginsInfo["protocol"];

/** null: an Ask record gates the op, not a level on the graph. */
const LEVEL_TONE: Record<NonNullable<Op["level"]>, TagTone> = {
  view: "stone",
  use: "info",
  control: "warning",
};
const PROTOCOL_TEXT: Record<Protocol, string> = { v3: "V3", legacy: "LEGACY", offline: "OFFLINE" };
const PROTOCOL_TONE: Record<Protocol, TagTone> = { v3: "green", legacy: "warning", offline: "coral" };

export interface PluginsPanelProps {
  readonly source: PanelsSource;
  readonly onClose: () => void;
}

export function PluginsPanel({ source, onClose }: PluginsPanelProps) {
  const { state, reload } = useLoad(source.plugins);
  return (
    <OverlayPanel heading="Plugins" onClose={onClose}>
      <div className="ops-panel">
        <div className="ops-row">
          <span className="grow muted ops-meta">
            {state.status === "ready" &&
              `${state.data.runtime.connectedMachines} of ${state.data.runtime.totalMachines} machines connected`}
          </span>
          <Button size="sm" onClick={reload}>
            Refresh
          </Button>
        </div>
        <Loaded state={state} what="the plugins" onRetry={reload}>
          {({ edgePlugins, machines }) => (
            <>
              <section className="ops-group" aria-label="Edge plugins">
                <h3>Edge plugins</h3>
                <ul className="ops-list" aria-label="Edge plugin list">
                  {edgePlugins.map((plugin) => (
                    <PluginItem
                      key={plugin.name}
                      name={plugin.name}
                      ops={plugin.ops}
                      tags={
                        <>
                          <Tag tone={plugin.enabled ? "green" : "coral"}>{plugin.enabled ? "ON" : "OFF"}</Tag>
                          {plugin.looks.map((kind: string) => (
                            <Tag key={kind}>{kind}</Tag>
                          ))}
                        </>
                      }
                    >
                      {!plugin.enabled && (
                        <span className="muted ops-meta">Off: {plugin.reason ?? "no reason given."}</span>
                      )}
                    </PluginItem>
                  ))}
                </ul>
              </section>
              <section className="ops-group" aria-label="Machine plugins">
                <h3>Machine plugins</h3>
                {machines.length === 0 ? (
                  <p className="muted">No machine has joined yet.</p>
                ) : (
                  machines.map((machine) => <MachineGroup key={machine.placeId} machine={machine} />)
                )}
              </section>
            </>
          )}
        </Loaded>
      </div>
    </OverlayPanel>
  );
}

function MachineGroup({ machine }: { readonly machine: MachinePluginsInfo }) {
  const status = machine.connected ? "online" : "offline";
  return (
    <div className="plugin-machine" role="group" aria-label={`Machine ${machine.name}`}>
      <div className="ops-row">
        <Dot state={status} label={status} />
        <strong className="clip grow">{machine.name}</strong>
        <Tag tone={PROTOCOL_TONE[machine.protocol]}>{PROTOCOL_TEXT[machine.protocol]}</Tag>
        {machine.version !== null && <Tag>daemon {machine.version}</Tag>}
      </div>
      {machine.plugins.length === 0 ? (
        <p className="muted ops-meta">
          {machine.connected ? "This machine loaded no plugin." : "Offline: the daemon reports no plugin."}
        </p>
      ) : (
        <ul className="ops-list" aria-label={`Plugins of ${machine.name}`}>
          {machine.plugins.map((plugin) => (
            <PluginItem
              key={plugin.name}
              name={plugin.name}
              ops={plugin.ops}
              tags={
                <>
                  <Tag tone={plugin.scope === "external" ? "violet" : "plain"}>
                    {plugin.scope === "external" ? "EXTERNAL" : "BUILT-IN"}
                  </Tag>
                  {plugin.presentation && <Tag>{plugin.presentation.label}</Tag>}
                  <Tag>{plugin.version}</Tag>
                </>
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** One plugin: its name and tags, and its ops behind a `Show ops` toggle so a long list stays compact. */
function PluginItem({
  name,
  tags,
  ops,
  children,
}: {
  readonly name: string;
  readonly tags: ReactNode;
  readonly ops: readonly Op[];
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li className="ops-item ops-item-wide" aria-label={name}>
      <div className="ops-row">
        <strong className="mono clip">{name}</strong>
        {tags}
        <span className="grow" />
        {ops.length > 0 && (
          <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide ops" : `${ops.length} ops`}
          </Button>
        )}
      </div>
      {children}
      {open && (
        <ul className="plugin-ops" aria-label={`Ops of ${name}`}>
          {ops.map((op) => (
            <li key={op.name} aria-label={op.name}>
              <span className="mono clip grow">{op.name}</span>
              <Tag tone={op.level === null ? "violet" : LEVEL_TONE[op.level]}>{op.level ?? "ask"}</Tag>
              <Tag tone={op.mode === "session" ? "info" : "plain"}>{op.mode}</Tag>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
