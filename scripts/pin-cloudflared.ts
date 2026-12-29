// The version of cloudflared that machines run, with the SHA-256 of each download. `--check`: the pin has the version of
// `packages/daemon/cloudflared/Dockerfile`, which Dependabot raises. Without it: writes the pin of that version.
import { readFileSync, writeFileSync } from "node:fs";
import { CLOUDFLARED } from "../packages/daemon/src/cloudflared-pin.ts";

const file = "packages/daemon/cloudflared/Dockerfile";
const version = /^FROM cloudflare\/cloudflared:([\d.]+)$/m.exec(readFileSync(file, "utf8"))?.[1];
if (version === undefined) throw new Error(`${file} names no version of cloudflared.`);
if (process.argv.includes("--check")) {
  if (version !== CLOUDFLARED.version)
    throw new Error(
      `Machines would get cloudflared ${CLOUDFLARED.version}, and ${file} names ${version}. Run: node scripts/pin-cloudflared.ts`,
    );
} else {
  const url = `https://api.github.com/repos/cloudflare/cloudflared/releases/tags/${version}`;
  const response = await fetch(url, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${url}`);
  const { assets } = (await response.json()) as { assets: { name: string; digest?: string }[] };
  const sums = await Promise.all(
    Object.keys(CLOUDFLARED.sha256).map(async (name) => {
      const said = /^sha256:([0-9a-f]{64})$/.exec(
        assets.find((each) => each.name === name)?.digest ?? "",
      )?.[1];
      const download = await fetch(
        `https://github.com/cloudflare/cloudflared/releases/download/${version}/${name}`,
      );
      if (!download.ok) throw new Error(`GitHub answered ${download.status} for ${name}`);
      const hash = await crypto.subtle.digest("SHA-256", await download.arrayBuffer());
      const sum = Buffer.from(hash).toString("hex");
      if (sum !== said) throw new Error(`The download of ${name} has not the SHA-256 that GitHub names.`);
      return `    "${name}": "${sum}",\n`;
    }),
  );
  writeFileSync(
    "packages/daemon/src/cloudflared-pin.ts",
    `// Written by scripts/pin-cloudflared.ts.
export const CLOUDFLARED = {
  version: "${version}",
  /** The SHA-256 of each download of this version. */
  sha256: {
${sums.join("")}  },
} as const;
`,
  );
  console.log(`Pinned cloudflared ${version}.`);
}
