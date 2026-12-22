// The small text readers of the drop matchers: `.env` lines, the entry of a wrangler config and the
// published port of a Compose file. Each reads the few shapes that a drop needs; anything else falls back to the CLI.

import { parseEnv } from "@kitshn/core/dotenv";

export { parseEnv, type EnvParse } from "@kitshn/core/dotenv";

/** Text that reads as `.env`: at least two `KEY=VALUE` lines and nothing else but comments. */
export const isEnvText = (text: string) => {
  const parsed = parseEnv(text);
  return parsed.entries.length >= 2 && parsed.invalid === 0;
};

export interface WranglerEntry {
  /** The `main` module, relative to the config. */
  readonly main: string | null;
  /** The static assets folder (`[assets] directory`), relative to the config. */
  readonly assets: string | null;
}

const stripDotSlash = (path: string) => (path.startsWith("./") ? path.slice(2) : path).replace(/\/+$/, "");

/** `main` and the assets folder of `wrangler.toml`, `wrangler.json` or `wrangler.jsonc`. Other keys need the CLI. */
export function parseWrangler(name: string, text: string): WranglerEntry {
  if (name.endsWith(".toml")) {
    let section = "";
    let main: string | null = null;
    let assets: string | null = null;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("[")) section = line;
      const match = /^(main|directory)\s*=\s*["']([^"']+)["']/.exec(line);
      if (match?.[1] === "main" && section === "") main = stripDotSlash(match[2] ?? "");
      if (match?.[1] === "directory" && section === "[assets]") assets = stripDotSlash(match[2] ?? "");
    }
    return { main, assets };
  }
  // JSONC: drop line comments that start a line; a config with block comments or trailing commas needs the CLI.
  const json = text
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  try {
    const parsed = JSON.parse(json) as { main?: unknown; assets?: { directory?: unknown } };
    return {
      main: typeof parsed.main === "string" ? stripDotSlash(parsed.main) : null,
      assets: typeof parsed.assets?.directory === "string" ? stripDotSlash(parsed.assets.directory) : null,
    };
  } catch {
    return { main: null, assets: null };
  }
}

/**
 * The host port of each `ports:` block of a Compose file (`"8080:80"`, `127.0.0.1:8080:80`): the first one of each
 * block, so one entry per service that publishes ports. Two or more mean that the drop cannot tell the web one.
 */
export function composePorts(text: string): number[] {
  const ports: number[] = [];
  let inPorts = false;
  let found = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("ports:")) {
      inPorts = true;
      found = false;
      continue;
    }
    if (!inPorts) continue;
    if (!line.startsWith("-")) {
      if (line !== "" && !line.startsWith("#")) inPorts = false;
      continue;
    }
    const spec = line.slice(1).trim().replaceAll('"', "").replaceAll("'", "");
    const parts = spec.split("/")[0]?.split(":") ?? [];
    const host = parts.length >= 2 ? Number(parts[parts.length - 2]) : Number.NaN;
    if (!found && Number.isInteger(host) && host > 0 && host < 65536) {
      ports.push(host);
      found = true;
    }
  }
  return ports;
}

/** Whether a Compose file builds from local files (`build:`), which needs the folder. */
export const composeBuilds = (text: string) =>
  text.split(/\r?\n/).some((line) => line.trim().startsWith("build:"));
export const composeHasServices = (text: string) =>
  text.split(/\r?\n/).some((line) => line.trimEnd() === "services:");
