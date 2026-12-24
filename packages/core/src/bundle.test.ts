import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { bundleFiles, OTHER_FILES, readTarGz, unpackBundle, type BundleFiles } from "./bundle.ts";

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
  writeFileSync(join(root, "src/" + "long".repeat(40)), "");
  symlinkSync("../compose.yml", join(root, "src/link"));
  return root;
}
const pack = (root: string) =>
  execFileSync("tar", ["-czf", "-", "-C", root, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
const named = (bytes: Uint8Array) => bundleFiles(readTarGz(bytes));
async function unpack(bytes: Uint8Array, files?: BundleFiles) {
  const [root, archive] = [folder(), join(folder(), "bundle.tar.gz")];
  writeFileSync(archive, bytes);
  await unpackBundle(archive, root, files);
  expect(existsSync(archive)).toBe(false);
  return root;
}
const tree = (root: string) => (readdirSync(root, { recursive: true }) as string[]).sort();

/** One raw entry. `sum` breaks its checksum, so that tar skips the header and goes on inside the data. */
function entry(name: string, body = "", { type = "0", link = "", mode = "0000644", sum = 0 } = {}) {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(mode + "\0", 100);
  header.write(Buffer.byteLength(body).toString(8).padStart(11, "0") + "\0", 124);
  header.write("        ", 148);
  header.write(type, 156);
  header.write(link, 157);
  header.write("ustar\u000000", 257);
  const total = header.reduce((all, byte) => all + byte, sum);
  header.write(total.toString(8).padStart(6, "0") + "\0 ", 148);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  data.write(body, 0, "latin1");
  return Buffer.concat([header, data]);
}
const crafted = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const pax = (key: string, value: string) => {
  const rest = ` ${key}=${value}\n`;
  const length = rest.length + String(rest.length + 2).length;
  return `${length}${rest}`;
};

describe("the files of a bundle", () => {
  it("arrive as the client packed them, with one mode for programs and one for the rest", async () => {
    const root = checkout();
    chmodSync(join(root, "compose.yml"), 0o600);
    const bytes = pack(root);
    const files = named(bytes);
    expect(files.count).toBe(5);
    const there = await unpack(bytes, files);
    expect(tree(there)).toEqual(tree(root));
    expect(readFileSync(join(there, "src/naïve name.txt"), "utf8")).toBe("x".repeat(2000));
    expect(readlinkSync(join(there, "src/link"))).toBe("../compose.yml");
    expect(statSync(join(there, "compose.yml")).mode & 0o777).toBe(0o644);
    expect(statSync(join(there, "src/start.sh")).mode & 0o777).toBe(0o755);
    // An older client names none.
    expect(tree(await unpack(bytes))).toEqual(tree(root));
  });

  it("are the same for two checkouts, whatever their times, their order and the umask", () => {
    const [one, two] = [checkout(), checkout()];
    utimesSync(join(two, "compose.yml"), 1, 1);
    chmodSync(join(two, "compose.yml"), 0o600);
    rmSync(join(two, "src/link"));
    symlinkSync("../compose.yml", join(two, "src/link"));
    expect(named(pack(two))).toEqual(named(pack(one)));
  });

  it.each<[string, (root: string) => void]>([
    ["another content", (root) => writeFileSync(join(root, "compose.yml"), "services: {a: {}}\n")],
    ["one file more", (root) => writeFileSync(join(root, "src/more"), "")],
    ["one file less", (root) => rmSync(join(root, "compose.yml"))],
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
  ])("are not the ones of the request with %s", async (_, change) => {
    const root = checkout();
    const files = named(pack(root));
    change(root);
    await expect(unpack(pack(root), files)).rejects.toThrow(OTHER_FILES);
  });

  it("are not the ones of a request that says another number", async () => {
    const bytes = pack(checkout());
    const files = named(bytes);
    await expect(unpack(bytes, { ...files, count: files.count + 1 })).rejects.toThrow(OTHER_FILES);
  });
});

describe("a crafted bundle", () => {
  /** What the machine writes is what the digest names, or nothing. */
  async function written(bytes: Uint8Array) {
    const root = await unpack(bytes, named(bytes));
    return Object.fromEntries(
      tree(root)
        .filter((path) => statSync(join(root, path)).isFile())
        .map((path) => [path, readFileSync(join(root, path), "utf8")]),
    );
  }

  it("never overwrites a file, nor puts two things under one name", async () => {
    for (const twice of [
      [entry("app.js", "good"), entry("app.js", "evil")],
      [entry("app"), entry("app/main.js", "x")],
      [entry("app", "", { type: "2", link: "other" }), entry("app", "x")],
    ])
      await expect(unpack(crafted(...twice))).rejects.toThrow(/EEXIST|EISDIR/);
  });

  it.skipIf(process.platform !== "darwin")("is refused where a Mac treats two names as one", async () => {
    for (const same of [
      [entry("a.js", "good"), entry("A.js", "evil")],
      [entry("lib/a.js", "good"), entry("LIB/b.js", "evil")],
      // The second one would lead through the first, to a folder outside.
      [
        entry("a/B", "", { type: "2", link: "../c" }),
        entry("c/x", "x"),
        entry("a/b/y", "", { type: "2", link: "z" }),
      ],
      [entry("a/B", "", { type: "2", link: "../c" }), entry("c/x", "x"), entry("A/b/y", "evil")],
    ])
      await expect(unpack(crafted(...same))).rejects.toThrow(/EEXIST/);
  });

  it.each<[string, Buffer[], Record<string, string>]>([
    // GNU tar would write `real.sh` for this.
    [
      "a sparse name",
      [entry("x", pax("GNU.sparse.name", "real.sh"), { type: "x" }), entry("shown.txt", "text")],
      { "shown.txt": "text" },
    ],
    // For tar this path counts for every entry after it.
    [
      "a path in a global header",
      [entry("g", pax("path", "evil.sh"), { type: "g" }), entry("shown.txt", "text")],
      { "shown.txt": "text" },
    ],
    [
      "a long name and then a pax path",
      [
        entry("././@LongLink", "long.txt\0", { type: "L" }),
        entry("x", pax("path", "pax.txt"), { type: "x" }),
        entry("short", "text"),
      ],
      { "pax.txt": "text" },
    ],
    [
      "a pax path and then a long name",
      [
        entry("x", pax("path", "pax.txt"), { type: "x" }),
        entry("././@LongLink", "long.txt\0", { type: "L" }),
        entry("short", "text"),
      ],
      { "long.txt": "text" },
    ],
  ])("writes exactly what its digest names with %s", async (_, entries, files) => {
    expect(await written(crafted(...entries))).toEqual(files);
  });

  it("holds no hidden entry behind a header with a wrong sum", async () => {
    // tar skips such a header and finds the next one inside its data. Here that data stays the content of the file.
    const hidden = entry("evil.sh", "rm").toString("latin1");
    const bytes = crafted(entry("shown.bin", hidden, { sum: 1 }));
    const root = await unpack(bytes, named(bytes));
    expect(tree(root)).toEqual(["shown.bin"]);
    expect(readFileSync(join(root, "shown.bin"), "latin1")).toBe(hidden);
  });

  it("is refused with a link that leads out only on Windows, and with a path that no disk takes", async () => {
    for (const link of ["..\\..\\evil", "C:/evil", "c:evil"])
      await expect(unpack(crafted(entry("x", "", { type: "2", link })))).rejects.toThrow("unsafe symlink");
    const long = entry("././@LongLink", "a/".repeat(2_500) + "b\0", { type: "L" });
    await expect(unpack(crafted(long, entry("short", "x")))).rejects.toThrow("too long");
  });

  it("is refused with an entry of a kind that the digest does not know", async () => {
    for (const type of ["1", "3", "4", "6", "7", "S"])
      await expect(unpack(crafted(entry("x", "", { type })))).rejects.toThrow("disallowed tar entry type");
  });
});
