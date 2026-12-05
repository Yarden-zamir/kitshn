import { describe, expect, it } from "vitest";
import { machineFacts, machineOs } from "./facts.ts";

const labelsOf = (os: string, arch: string) => machineFacts({ os, arch }).map((fact) => fact.label);

describe("fact labels (K-635)", () => {
  it("derives the labels from a daemon report", () => {
    expect(labelsOf("linux 6.8.0-45-generic", "x64")).toEqual(["os:linux", "unix", "arch:x64"]);
    expect(labelsOf("darwin 25.6.0", "arm64")).toEqual(["os:darwin", "unix", "arch:arm64"]);
    expect(labelsOf("win32 10.0.26100", "x64")).toEqual(["os:windows", "arch:x64"]);
    expect(labelsOf("freebsd 14.1", "ia32")).toEqual([]);
    expect(machineFacts(null)).toEqual([]);
    expect(machineFacts({ os: "linux 6.8.0", arch: "arm64" })[0]).toEqual({
      label: "os:linux",
      from: "os linux 6.8.0",
    });
  });
});

describe("the system of a machine (K-524)", () => {
  it("reads the system from the daemon status, and has none for an unknown or missing one", () => {
    expect(machineOs("darwin 25.6.0")).toBe("macos");
    expect(machineOs("linux 6.8.0-1015-oracle")).toBe("linux");
    expect(machineOs("win32 10.0.26100")).toBe("windows");
    expect(machineOs("freebsd 14.1")).toBeNull();
    // A daemon without `os` sends nothing; the Worker reads it as the text "undefined".
    expect(machineOs("undefined")).toBeNull();
  });
});
