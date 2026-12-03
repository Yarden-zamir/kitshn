import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appSocketFolder } from "../sockets.ts";
import { legacySites } from "./legacy-sites.ts";
import { PluginHost, type MachinePlugin } from "./plugin.ts";
import { C, tempFolder } from "./testkit.ts";

/** A v2 data folder: `sites.json` and the folder of each Compose project. */
function v2Data(sites: unknown, projects: readonly string[] = []) {
  const data = tempFolder();
  for (const project of projects) mkdirSync(join(data, "apps", project), { recursive: true });
  writeFileSync(join(data, "sites.json"), typeof sites === "string" ? sites : JSON.stringify(sites));
  return data;
}

describe("legacySites (#348)", () => {
  it("reports Compose apps under their project, and other sites as the live site cards of the machine", () => {
    const data = tempFolder();
    const sites = [
      { name: "money", target: `unix:${join(appSocketFolder(data, "money-card"), "app.sock")}`, dev: false },
      { name: "old", target: `unix:${join(data, "apps", "old-card", "sockets", "app.sock")}`, dev: false },
      { name: "atuin", target: "http://localhost:8888", dev: false },
      { name: "vite", target: "http://localhost:5173", dev: true },
      { name: "sock", target: "unix:/run/other.sock", dev: false },
    ];
    for (const project of ["money-card", "old-card"])
      mkdirSync(join(data, "apps", project), { recursive: true });
    writeFileSync(join(data, "sites.json"), JSON.stringify(sites));
    const read = legacySites({ data, machineId: "vps", zone: () => "example.com", log: () => {} });
    expect(read()).toEqual([
      {
        kind: "tunnel",
        cardId: "money-card",
        hostname: "money.example.com",
        service: { kind: "unix", path: join(appSocketFolder(data, "money-card"), "app.sock") },
      },
      {
        kind: "tunnel",
        cardId: "old-card",
        hostname: "old.example.com",
        service: { kind: "unix", path: join(data, "apps", "old-card", "sockets", "app.sock") },
      },
      {
        kind: "tunnel",
        cardId: "live-vps-atuin",
        hostname: "atuin.example.com",
        service: { kind: "port", port: 8888 },
      },
      {
        kind: "tunnel",
        cardId: "live-vps-vite",
        hostname: "vite.example.com",
        service: { kind: "port", port: 5173 },
        httpHostHeader: "localhost",
      },
      {
        kind: "tunnel",
        cardId: "live-vps-sock",
        hostname: "sock.example.com",
        service: { kind: "unix", path: "/run/other.sock" },
      },
    ]);
  });

  it("reports nothing before the zone is known or with no sites.json", () => {
    const data = v2Data([{ name: "atuin", target: "http://localhost:8888" }]);
    expect(legacySites({ data, machineId: "vps", zone: () => null, log: () => {} })()).toEqual([]);
    const empty = tempFolder();
    expect(
      legacySites({ data: empty, machineId: "vps", zone: () => "example.com", log: () => {} })(),
    ).toEqual([]);
  });

  it("reports nothing for a broken sites.json and says so once", () => {
    const logs: string[] = [];
    const read = legacySites({
      data: v2Data("{not json"),
      machineId: "vps",
      zone: () => "example.com",
      log: (text) => logs.push(text),
    });
    expect(read()).toEqual([]);
    expect(read()).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("skips a target that names no port, says so once, and reports the other sites", () => {
    const logs: string[] = [];
    const read = legacySites({
      data: v2Data([
        { name: "bad", target: "http://localhost:bad" },
        { name: "high", target: "http://localhost:70000" },
        { name: "atuin", target: "http://localhost:8888" },
      ]),
      machineId: "vps",
      zone: () => "example.com",
      log: (text) => logs.push(text),
    });
    expect(read().map((exposure) => exposure.cardId)).toEqual(["live-vps-atuin"]);
    expect(read()).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("bad, high");
  });

  it("yields to a plugin exposure of the same card or hostname", () => {
    const data = v2Data(
      [
        { name: "app", target: `unix:${join(tempFolder(), "x.sock")}` },
        { name: "taken", target: "http://localhost:9000" },
        { name: "kept", target: "http://localhost:9001" },
      ],
      [],
    );
    const plugin: MachinePlugin = {
      name: "demo",
      version: "1.0.0",
      ops: {},
      exposures: () => [
        {
          kind: "tunnel",
          cardId: C("live-vps-app"),
          hostname: "new.example.com",
          service: { kind: "port", port: 1 },
        },
        {
          kind: "tunnel",
          cardId: C("other"),
          hostname: "taken.example.com",
          service: { kind: "port", port: 2 },
        },
      ],
    };
    const host = new PluginHost(
      [plugin],
      legacySites({ data, machineId: "vps", zone: () => "example.com", log: () => {} }),
    );
    expect(host.exposures().map((exposure) => exposure.cardId)).toEqual([
      "live-vps-app",
      "other",
      "live-vps-kept",
    ]);
  });

  it("tells the listeners when sites.json changes", () => {
    const data = v2Data([]);
    const host = new PluginHost(
      [],
      legacySites({ data, machineId: "vps", zone: () => "example.com", log: () => {} }),
    );
    const changes: string[] = [];
    host.onChange((change) => changes.push(change));
    host.refreshExposures();
    writeFileSync(
      join(data, "sites.json"),
      JSON.stringify([{ name: "atuin", target: "http://localhost:8888" }]),
    );
    host.refreshExposures();
    expect(changes).toEqual(["exposures"]);
  });
});
