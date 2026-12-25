import { describe, expect, it, onTestFinished, vi } from "vitest";
import { removePlace } from "./photo-place.ts";
import { Reader } from "./photo-stream.ts";
import {
  LOOKS,
  PLACE_NUMBERS,
  PLACE_TEXTS,
  PNG_START,
  SAMPLES,
  box,
  chunk,
  exif,
  indexed,
  join,
  jpeg,
  metadata,
  riff,
  segment,
  webp,
  wide,
  xmp,
} from "./photo-samples.ts";

/** Sends `file` through in chunks of `size` bytes, and checks that at most `most` bytes wait, which is a look. */
function through(
  file: Uint8Array,
  size: number | (() => number) = 65_536,
  most = 256 * 1024,
): Uint8Array<ArrayBuffer> {
  const remover = removePlace();
  const parts: Uint8Array[] = [];
  let waits = 0;
  for (let at = 0; at < file.length;) {
    const next = Math.min(file.length, at + (typeof size === "number" ? size : size()));
    const out = remover.change(new Uint8Array(file.subarray(at, next)));
    waits += next - at - out.length;
    if (waits < 0 || waits > most + (next - at)) throw new Error(`${waits} bytes wait`);
    parts.push(out);
    at = next;
  }
  return join(...parts, remover.end());
}
const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const u32 = (value: number) => Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, at) => byte === b[at]);
function random(seed: number) {
  return (below: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (seed >>> 8) % below;
  };
}

/** A segment of EXIF that costs as much as it can: directories that lead to each other, with long values in all of them. */
function slowExif() {
  const word = (value: number) => Uint8Array.of(value & 255, value >> 8);
  const entry = (tag: number, to: number) =>
    join(word(tag), word(1), word(60_000), word(0), word(to), word(0));
  const directory = join(
    word(5000),
    ...Array.from({ length: 5000 }, (_, n) => entry(n % 9 ? n % 32 : 0x8825, 8 + n)),
  );
  return segment(0xe1, join("Exif\0\0II*\0", word(8), word(0), directory));
}

describe.each(Object.entries(SAMPLES))("the place in a file of the format %s", (_, make) => {
  const file = make(false);
  const gone = make(true);

  it("goes, and no other byte changes", () => {
    expect(same(file, gone)).toBe(false);
    expect(latin1(through(file))).toBe(latin1(gone));
    expect(latin1(through(gone))).toBe(latin1(gone));
  });

  it("goes in the same way however the bytes arrive", () => {
    expect(latin1(through(file, 1))).toBe(latin1(gone));
    for (let seed = 1; seed < 40; seed++) {
      const next = random(seed);
      expect(
        same(
          through(file, () => 1 + next(400)),
          gone,
        ),
        String(seed),
      ).toBe(true);
    }
  });

  it("is not in the result as a text or a number, outside of the picture itself", () => {
    // The picture of the samples looks like EXIF with a place, because nothing may read or change it there.
    const left = latin1(through(file)).replaceAll(latin1(LOOKS), "");
    expect(PLACE_TEXTS.some((text) => latin1(file).replaceAll(latin1(LOOKS), "").includes(text))).toBe(true);
    for (const text of PLACE_TEXTS) expect(left).not.toContain(text);
    for (const number of PLACE_NUMBERS) {
      expect(left).not.toContain(latin1(u32(number)));
      expect(left).not.toContain(latin1(u32(number).reverse()));
    }
  });

  it("goes or stays in a file that ends anywhere, and nothing else changes", () => {
    for (let end = 0; end <= file.length; end++) {
      const cut = file.subarray(0, end);
      const out = through(cut, 97);
      if (out.length !== end || !out.every((byte, at) => byte === cut[at] || byte === gone[at]))
        throw new Error(`cut at ${end}`);
    }
  });

  it("never breaks the length, and depends on no chunk, when any byte of the file is wrong", () => {
    const next = random(file.length);
    for (let at = 0; at < file.length; at++)
      for (const value of [0, 0xff, next(256)]) {
        const wrong = new Uint8Array(file);
        wrong[at] = value;
        const out = through(wrong);
        if (
          out.length !== file.length ||
          (at % 7 === 0 &&
            !same(
              out,
              through(wrong, () => 1 + next(60)),
            ))
        )
          throw new Error(`byte ${at} as ${value}`);
      }
  });
});

describe("a file that it cannot read", () => {
  it("passes a file of another kind chunk by chunk, without a copy", () => {
    for (const start of [
      "GIF89a",
      "%PDF-1.7",
      "",
      "RIFF\0\0\0\0WAVE",
      "II*\0",
      "12345678 moov",
      "\xff\xd8",
    ]) {
      const file = join(start, exif("II", false), xmp(false));
      const remover = removePlace();
      const first = file.subarray(0, 40);
      const second = file.subarray(40);
      expect(remover.change(first)).toEqual(first);
      expect(remover.change(second)).toBe(second);
      expect(remover.end()).toHaveLength(0);
    }
  });

  it("stores a part that ends in the middle as it came", () => {
    for (const make of [jpeg, webp]) {
      const file = make(false);
      const end = latin1(file).indexOf("II*\0") + 150;
      expect(through(file.subarray(0, end))).toEqual(file.subarray(0, end));
    }
  });

  it("changes nothing for a size that no file has, and waits for nothing", () => {
    const big = Uint8Array.of(0xff, 0xff, 0xff, 0xff);
    const rest = join(exif("II", false), new Uint8Array(600_000));
    const files = [
      join(PNG_START, big, "eXIf", rest),
      join("RIFF", big, "WEBP", "ICCP", big, rest),
      join(box("ftyp", "isom"), big, "moov", big, "udta", big, "\xa9xyz", rest),
      join(box("ftyp", "isom"), u32(1), "\xa9xyz", big, big, rest),
      join(box("ftyp", "heic"), big, "meta", rest),
    ];
    for (const file of files)
      for (const size of [1000, 65_536]) expect(same(through(file, size), file)).toBe(true);
  });

  /** The index of a HEIC whose XMP lies in as many parts of one byte as it can name. */
  function longIndex() {
    const word = (value: number) => u32(value).subarray(2);
    const list = <T>(count: number, make: (n: number) => T) =>
      Array.from({ length: count }, (_, n) => make(n));
    const xmpItem = box("infe", u32(2 << 24), word(1), word(0), "mime", "\0application/rdf+xml\0");
    const parts = (n: number) => list(16, (i) => join(u32(300_000 + n * 16 + i), u32(1)));
    const items = list(1900, (n) => join(word(1), word(0), word(0), word(16), ...parts(n)));
    return box(
      "meta",
      u32(0),
      box("iinf", u32(0), word(1), xmpItem),
      box("iloc", u32(1 << 24), Uint8Array.of(0x44, 0), word(items.length), ...items),
    );
  }

  it("ends for a million small parts", () => {
    const many = (part: Uint8Array) =>
      join(...Array<Uint8Array>(1000).fill(join(...Array<Uint8Array>(1000).fill(part))));
    const files = [
      join(Uint8Array.of(0xff, 0xd8), ...Array<Uint8Array>(300).fill(slowExif())),
      join(
        Uint8Array.of(0xff, 0xd8),
        ...Array<Uint8Array>(300).fill(
          segment(0xe1, "http://ns.adobe.com/xap/1.0/\0" + `<a ${"b".repeat(200)}'c'>`.repeat(310)),
        ),
      ),
      join(box("ftyp", "heic"), longIndex(), box("mdat", new Uint8Array(1_000_000).fill(0x3c))),
      join(box("ftyp", "isom"), many(box("free"))),
      join(box("ftyp", "heic"), many(box("mdat"))),
      join(Uint8Array.of(0xff, 0xd8), many(segment(0xe1, ""))),
      join(Uint8Array.of(0xff, 0xd8), many(Uint8Array.of(0xff))),
      join(PNG_START, many(chunk("tEXt", ""))),
      join("RIFF", Uint8Array.of(0, 0, 0, 0x7f), "WEBP", many(riff("ALPH", new Uint8Array(0)))),
      join(webp(false).subarray(0, 12), "XMP ", Uint8Array.of(0, 0, 0, 1), many(join("<a b='c'>"))),
    ];
    // The work, and not the time, which says more about the machine. Each file has a million parts or long lists in few.
    const [looks, spends] = [vi.spyOn(Reader.prototype, "look"), vi.spyOn(Reader.prototype, "spend")];
    onTestFinished(() => void vi.restoreAllMocks());
    for (const [n, file] of files.entries()) {
      looks.mockClear();
      spends.mockClear();
      if (n > 0) expect(same(through(file), file)).toBe(true);
      else expect(through(file)).toHaveLength(file.length);
      // It gave up long before the end, so a place behind them stays. No camera makes such a file.
      const last = join(file, box("moov", box("gps ", "+52.3731")), chunk("eXIf", exif("MM", false)));
      expect(latin1(through(last)).endsWith(latin1(last.subarray(file.length)))).toBe(true);
      // Two walks of at most 20,000 steps each. Without a limit, each of these files takes a million.
      for (const { mock } of [looks, spends]) expect(mock.calls.length).toBeLessThan(100_000);
    }
  });
});

it("lets the end of a picture wait for an index that comes last, and changes only what the index names", () => {
  const shot = join(LOOKS, new Uint8Array(20_000_000).fill(0x45), LOOKS);
  // A phone can put a short video behind them.
  const file = (gone: boolean) =>
    join(indexed("heic", gone, true, shot), box("mpvd", LOOKS, new Uint8Array(300_000)));
  for (const size of [65_536, 1_000_003])
    expect(same(through(file(false), size, 1280 * 1024), file(true))).toBe(true);
});

it("finds the first index behind a picture, with a long size and behind a part with one", () => {
  const files = (gone: boolean) => {
    const file = indexed("heic", gone, true);
    const at = latin1(file).lastIndexOf("meta") - 4;
    const [data, index] = [file.subarray(0, at), file.subarray(at + 8)];
    return [
      join(data, wide("meta", index)),
      join(data, wide("free", new Uint8Array(9)), box("meta", index)),
      join(file, box("meta", u32(0), box("free"))),
    ];
  };
  const gone = files(true);
  for (const [n, file] of files(false).entries())
    for (const size of [1, 65_536]) expect(latin1(through(file, size))).toBe(latin1(gone[n]!));
});

it("changes nothing in the data of a picture without an index, and of a video", () => {
  const data = box("mdat", LOOKS, new Uint8Array(1_100_000), LOOKS);
  for (const kind of ["heic", "isom"]) {
    const file = join(box("ftyp", kind), data);
    expect(same(through(file, 65_536, 1280 * 1024), file)).toBe(true);
  }
});

it("finds the place in a movie behind a cover that is longer than a look", () => {
  const file = (place: string) =>
    join(
      box("ftyp", "isom"),
      box(
        "moov",
        metadata(
          [
            ["cover", "c".repeat(400_000)],
            ["location", place],
          ],
          false,
        ),
      ),
    );
  expect(same(through(file("+52.3731+004.8922/")), file("\0".repeat(18)))).toBe(true);
});

it("changes no value of a movie for a name outside of the list", () => {
  const file = join(box("ftyp", "isom"), box("moov", metadata([["location", "Hello"]], false)));
  const list = latin1(file).indexOf("keys");
  // How many names there are, and how long the first is.
  for (const [at, value] of [
    [list + 11, 0],
    [list + 15, 99],
  ] as const) {
    const wrong = new Uint8Array(file);
    wrong[at] = value;
    expect(latin1(through(wrong))).toBe(latin1(wrong));
  }
  expect(latin1(through(file))).not.toContain("Hello");
});

it("reaches the end of a PNG of 100 MB, whose place can come after the picture", () => {
  const picture = chunk("IDAT", new Uint8Array(8192));
  const remover = removePlace();
  // The first look waits for 12 bytes.
  expect(remover.change(join(PNG_START, picture))).toHaveLength(8 + picture.length);
  for (let n = 1; n < 12_200; n++)
    if (remover.change(picture).length !== picture.length) throw new Error(`${n}`);
  expect(join(remover.change(chunk("eXIf", exif("MM", false))), remover.end())).toEqual(
    chunk("eXIf", exif("MM", true)),
  );
});

describe("EXIF", () => {
  const image = (data: Uint8Array) => join(Uint8Array.of(0xff, 0xd8), segment(0xe1, join("Exif\0\0", data)));
  /** The entry of `tag` in the first directory of EXIF in the order II, with another value. */
  const pointed = (tag: number, to: number) => {
    const data = exif("II", false);
    for (let at = 10; ; at += 12)
      if (data[at] === (tag & 255) && data[at + 1] === tag >> 8) {
        data[at + 8] = to;
        data[at + 9] = 0;
        return data;
      }
  };

  it("keeps the turn and the camera when the place points back to them, and ends in a loop", () => {
    for (const data of [pointed(0x8825, 8), pointed(0x8769, 8), pointed(0x8825, 0), pointed(0x8825, 250)]) {
      const out = latin1(through(image(data)));
      const entry = latin1(Uint8Array.of(0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0));
      expect(out).toContain(`II*\0\x08\0\0\0\x04\0`);
      expect(out).toContain(entry);
      expect(out).toContain("Camera");
    }
    const loop = exif("II", false);
    loop[10 + 4 * 12] = 8;
    expect(latin1(through(image(loop)))).not.toContain("2026:12:20");
  });

  it("gives up in a file that is made to cost time, and leaves the rest as it came", () => {
    const place = segment(0xe1, join("Exif\0\0", exif("II", false)));
    const end = (count: number) =>
      latin1(
        through(join(Uint8Array.of(0xff, 0xd8), ...Array<Uint8Array>(count).fill(slowExif()), place)).slice(
          -place.length,
        ),
      );
    expect(end(0)).toBe(latin1(segment(0xe1, join("Exif\0\0", exif("II", true)))));
    expect(end(5)).toBe(latin1(place));
  });

  it("leaves a value that another field uses too", () => {
    const data = exif("II", false);
    const at = latin1(data).indexOf("2026:12:23 10:00:00");
    data[latin1(data).indexOf("\x06\0\x05\0\x01\0\0\0") + 8] = at;
    expect(latin1(through(image(data)))).toContain("2026:12:23 10:00:00");
  });

  it("leaves a value alone that would lie in a directory or outside of the EXIF", () => {
    const data = exif("II", false);
    const latitude = latin1(data).indexOf("\x02\0\x05\0\x03\0\0\0");
    for (const [low, high] of [
      [8, 0],
      [0, 0],
      [0xf0, 0xff],
    ] as const) {
      const wrong = new Uint8Array(data);
      wrong.set([low, high], latitude + 8);
      const out = through(image(wrong));
      const outside = [...out.keys()].filter((at) => out[at] !== image(wrong)[at]);
      // The rest of the place goes. The latitude is what no pointer leads to any more.
      expect(outside.length).toBeGreaterThan(20);
      expect(latin1(out)).toContain("Camera");
      expect(latin1(out)).toContain(latin1(data.subarray(8, 8 + 2 + 48)));
    }
  });

  it("finds the place at the start of a part that is longer than a look", () => {
    expect(same(through(webp(false, 400_000)), webp(true, 400_000))).toBe(true);
    expect(same(through(webp(false, 400_000), 999), webp(true, 400_000))).toBe(true);
  });
});

describe("a PNG", () => {
  const image = (part: Uint8Array) => join(PNG_START, part, chunk("IEND", ""));
  it("keeps a wrong checksum wrong, so a part that browsers ignored does not count now", () => {
    expect(through(image(chunk("eXIf", exif("MM", false), 77)))).toEqual(
      image(chunk("eXIf", exif("MM", true), 77)),
    );
  });

  const XMP = "XML:com.adobe.xmp\0\0\0\0\0";
  it("can hold a part that is longer than a look", () => {
    const long = (gone: boolean, wrong = 0) =>
      image(chunk("iTXt", join(XMP, xmp(gone, "a".repeat(300_000)), xmp(gone)), wrong));
    expect(same(through(long(false)), long(true))).toBe(true);
    expect(same(through(long(false, 77), 999), long(true, 77))).toBe(true);
  });

  it("has a right checksum when a part costs too much in its middle", () => {
    const place = `<a GPSx="1"/>`;
    const out = through(
      image(chunk("iTXt", join(XMP, place, " ".repeat(70_000), "<b/>".repeat(20_000), place))),
    );
    const data = out.subarray(PNG_START.length + 8, -12 - 4);
    expect(latin1(data)).toMatch(/^[^<]*<a GPSx=" "\/> +(<b\/>)+<a GPSx="1"\/>$/);
    expect(same(out, image(chunk("iTXt", data)))).toBe(true);
  });
});

describe("XMP", () => {
  const image = (text: string) =>
    join(Uint8Array.of(0xff, 0xd8), segment(0xe1, join("http://ns.adobe.com/xap/1.0/\0", text)));
  it.each([
    ["an attribute", `<a exif:GPSLatitude="1.5" b="1.5"/>`, `<a exif:GPSLatitude="   " b="1.5"/>`],
    ["quotes and spaces", `<a x:latitude = '1.5"' b="2"/>`, `<a x:latitude = '    ' b="2"/>`],
    ["an element", `<x:Longitude>1.5</x:Longitude><b>1.5</b>`, `<x:Longitude>   </x:Longitude><b>1.5</b>`],
    ["an empty element", `<x:GPSLatitude/><b>1.5</b>`, `<x:GPSLatitude/><b>1.5</b>`],
    [
      "an element with parts",
      `<GPS><a b="1">2</a>3</GPS><a b="1">2</a>`,
      `<GPS><a b=" "> </a> </GPS><a b="1">2</a>`,
    ],
    ["the name of a space", `<a xmlns:GPS="http://x"/>`, `<a xmlns:GPS="http://x"/>`],
    ["a comment", `<!-- don't --><a GPSx="1"/>`, `<!-- don't --><a GPSx=" "/>`],
    ["a short comment", `<!----><!x><!--a--><a GPSx="1"/>`, `<!----><!x><!--a--><a GPSx=" "/>`],
    ["a tag in a comment", `<!-- > <GPSx> --><b>1.5</b>`, `<!-- > <GPSx> --><b>1.5</b>`],
    ["a comment without a space", `<!--a> <GPSx>--><b>1.5</b>`, `<!--a> <GPSx>--><b>1.5</b>`],
    ["arrows in a comment", `<!-- ->-> <GPSx> --><b>1.5</b>`, `<!-- ->-> <GPSx> --><b>1.5</b>`],
    [
      "a long word in a comment",
      `<!--${"a".repeat(300)}--><a GPSx="1"/>`,
      `<!--${"a".repeat(300)}--><a GPSx=" "/>`,
    ],
    ["text about it", `<b>GPSLatitude="1.5"</b>`, `<b>GPSLatitude="1.5"</b>`],
    ["an open end", `<a GPSLatitude="1.5`, `<a GPSLatitude="   `],
  ])("handles %s", (_, before, after) => {
    expect(latin1(through(image(before)))).toBe(latin1(image(after)));
  });
});

it("does not change the bytes of the caller, also when they are a Buffer of Node", () => {
  for (const make of Object.values(SAMPLES)) {
    const file = Buffer.from(make(false));
    const remover = removePlace();
    expect(same(join(remover.change(file), remover.end()), make(true))).toBe(true);
    expect(same(file, make(false))).toBe(true);
  }
});
