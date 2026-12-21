// Release input only. Never execute an installer or discover a binary on PATH.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const version = "2026.12.2";
const artifacts = {
  "aarch64-apple-darwin": ["arm64.pkg", "0cfd127a2688dd277c7b27b17618ab7751f46695523b39adf41f9f978ee17bce"],
  "x86_64-apple-darwin": ["amd64.pkg", "6b88ba997b1cd51d8f1714c891f0db669cd554e70d7bd76d961248b3c412a244"],
  "x86_64-pc-windows-msvc": [
    "windows-amd64.exe",
    "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264",
  ],
};
const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)?.[1];
if (!Object.hasOwn(artifacts, host))
  throw Error("Build on an Apple Silicon Mac, Intel Mac or Windows x64 host.");
const [suffix, sha] = artifacts[host];
const mac = suffix.endsWith(".pkg");
const folder = fileURLToPath(new URL("../src-tauri/binaries/", import.meta.url));
const cache = mkdtempSync(join(tmpdir(), "kitshn-login-"));
mkdirSync(folder, { recursive: true });
const temp = mkdtempSync(join(folder, "stage-"));
try {
  const asset = "cloudflared-" + suffix;
  const source = join(cache, asset);
  if (process.argv[2]) copyFileSync(resolve(process.argv[2]), source);
  else
    execFileSync(
      mac ? "/usr/bin/curl" : "curl.exe",
      [
        "-fsSL",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-time",
        "600",
        "-o",
        source,
        "https://github.com/cloudflare/cloudflared/releases/download/" + version + "/" + asset,
      ],
      { stdio: "inherit" },
    );
  if (createHash("sha256").update(readFileSync(source)).digest("hex") !== sha)
    throw Error("Unexpected Cloudflare release digest.");
  const executable = mac ? join(cache, "expanded", "Payload", "cloudflared") : source;
  if (mac) {
    const signer = execFileSync("/usr/sbin/pkgutil", ["--check-signature", source], { encoding: "utf8" });
    if (!signer.includes("Developer ID Installer: Cloudflare Inc. (68WVV388M8)"))
      throw Error("Unexpected installer signer.");
    execFileSync("/usr/sbin/pkgutil", ["--expand-full", source, join(cache, "expanded")]);
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--strict",
      '-R=anchor apple generic and certificate leaf[subject.OU] = "68WVV388M8"',
      executable,
    ]);
  } else {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        '$sig = Get-AuthenticodeSignature -LiteralPath $env:KITSHN_BINARY; if ($sig.Status -ne "Valid" -or $sig.SignerCertificate.Subject -notmatch "Cloudflare") {exit 1}',
      ],
      { env: { ...process.env, KITSHN_BINARY: source } },
    );
  }
  const name = "cloudflared-" + host + (mac ? "" : ".exe");
  const staged = join(temp, name);
  copyFileSync(executable, staged);
  if (mac) chmodSync(staged, 0o755);
  renameSync(staged, join(folder, name));
  console.log("Verified cloudflared", version, "for", host);
} finally {
  rmSync(cache, { recursive: true, force: true });
  rmSync(temp, { recursive: true, force: true });
}
