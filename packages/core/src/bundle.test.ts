import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { bundleFiles, checkBundle, OTHER_FILES, readTarGz } from "./bundle.ts";

const work: string[] = [];
const folder = () => {
  const path = mkdtempSync(join(tmpdir(), "kitshn-files-"));
  work.push(path);
  return path;
};
afterEach(() => {
  for (const path of work.splice(0)) rmSync(path, { recursive: true, force: true });
});

function checkout() {
  const root = folder();
  mkdirSync(join(root, "src/empty"), { recursive: true });
  writeFileSync(join(root, "compose.yml"), "services: {}\n");
  writeFileSync(join(root, "src/start.sh"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(root, "src/naïve name.txt"), "x".repeat(2000));
  symlinkSync("../compose.yml", join(root, "src/link"));
  return root;
}
const pack = (root: string) => {
  const archive = join(folder(), "a.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", root, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return archive;
};
const unpack = (archive: string) => {
  const root = folder();
  execFileSync("tar", ["-xzf", archive, "-C", root]);
  return root;
};
const named = (root: string) => bundleFiles(readTarGz(readFileSync(pack(root))));

describe("the files of a bundle", () => {
  it("are the same for the client that packs them and the machine that unpacks them", () => {
    const root = checkout();
    const files = named(root);
    expect(files.count).toBe(4);
    expect(() => checkBundle(unpack(pack(root)), files)).not.toThrow();
    // An older client names none.
    expect(() => checkBundle(root, undefined)).not.toThrow();
  });

  it("are the same for two checkouts, whatever their times, their order and the umask", () => {
    const [one, two] = [checkout(), checkout()];
    utimesSync(join(two, "compose.yml"), 1, 1);
    chmodSync(join(two, "compose.yml"), 0o600);
    rmSync(join(two, "src/link"));
    symlinkSync("../compose.yml", join(two, "src/link"));
    expect(named(two)).toEqual(named(one));
  });

  it.each<[string, (root: string) => void]>([
    ["another content", (root) => writeFileSync(join(root, "compose.yml"), "services: {a: {}}\n")],
    ["one file more", (root) => writeFileSync(join(root, "src/more"), "")],
    ["one file less", (root) => rmSync(join(root, "compose.yml"))],
    ["another name", (root) => writeFileSync(join(root, "src/Start.sh2"), "#!/bin/sh\n")],
    ["an empty folder more", (root) => mkdirSync(join(root, "src/new"))],
    ["an empty folder less", (root) => rmSync(join(root, "src/empty"), { recursive: true })],
    ["a file that is executable now", (root) => chmodSync(join(root, "compose.yml"), 0o755)],
    ["a file that is not executable any more", (root) => chmodSync(join(root, "src/start.sh"), 0o644)],
    [
      "a link to something else",
      (root) => {
        rmSync(join(root, "src/link"));
        symlinkSync("start.sh", join(root, "src/link"));
      },
    ],
    [
      "a file in place of a link",
      (root) => {
        rmSync(join(root, "src/link"));
        writeFileSync(join(root, "src/link"), "../compose.yml");
      },
    ],
  ])("are not the ones of the request with %s", (_, change) => {
    const root = checkout();
    const files = named(root);
    change(root);
    expect(() => checkBundle(root, files)).toThrow(OTHER_FILES);
  });

  it("are refused with an entry of a kind that the digest does not know", () => {
    const root = checkout();
    const files = named(root);
    execFileSync("mkfifo", [join(root, "pipe")]);
    expect(() => checkBundle(root, files)).toThrow("which is no file, folder or link");
  });

  it("hold no path twice, and a crafted archive with two never matches the disk", () => {
    const entry = (name: string, body: string) => {
      const header = Buffer.alloc(512);
      header.write(name, 0);
      header.write("0000644\0", 100);
      header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
      header.write("0", 156);
      header.write("ustar\0", 257);
      header.write("        ", 148);
      const sum = header.reduce((total, byte) => total + byte, 0);
      header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
      const data = Buffer.alloc(512);
      data.write(body);
      return Buffer.concat([header, data]);
    };
    const archive = gzipSync(
      Buffer.concat([entry("app.js", "good"), entry("app.js", "evil"), Buffer.alloc(1024)]),
    );
    const file = join(folder(), "twice.tar.gz");
    writeFileSync(file, archive);
    expect(() => bundleFiles(readTarGz(archive))).toThrow("'app.js' twice");
    const approved = folder();
    writeFileSync(join(approved, "app.js"), "good");
    expect(() => checkBundle(unpack(file), named(approved))).toThrow(OTHER_FILES);
    // One name in two Unicode forms: a Mac keeps one file.
    const forms = ["caf\u00e9", "cafe\u0301"].map((path) => ({ path, sha256: "0" }));
    expect(() => bundleFiles(forms)).toThrow("twice");
    expect(bundleFiles([forms[0]!])).toEqual(bundleFiles([forms[1]!]));
  });

  it("leave the executable files out of the check on Windows, whose disk does not keep that", () => {
    const root = checkout();
    const files = named(root);
    chmodSync(join(root, "src/start.sh"), 0o644);
    expect(() => checkBundle(root, files, true)).not.toThrow();
  });
});
