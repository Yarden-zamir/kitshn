const define = await Bun.stdin.json();
for (const [entry, naming] of [
  ["src/v3/bin.ts", "kitshn.mjs"],
  ["src/v3/ssh-bin.ts", "kitshn-ssh.mjs"],
] as const) {
  const result = await Bun.build({ entrypoints: [entry], target: "node", outdir: "dist", naming, define });
  for (const log of result.logs) console.error(String(log));
  if (!result.success) process.exit(1);
}
