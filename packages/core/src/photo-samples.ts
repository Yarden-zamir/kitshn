// For tests only: a small file of each format of `photo-place.ts`, with a place in every field that the format has for
// one. No picture is real. With `gone` the same code makes the file as it must look without its place, so a test can
// compare every byte.

const text = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));
const utf8 = (value: string) => new TextEncoder().encode(value);
export const join = (...parts: readonly (Uint8Array | string)[]): Uint8Array<ArrayBuffer> => {
  const all = parts.map((part) => (typeof part === "string" ? text(part) : part));
  const whole = new Uint8Array(all.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of all) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
};
/** `value` in `bytes` bytes, the highest one first. */
const big = (value: number, bytes = 4) =>
  Uint8Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** (bytes - 1 - i)) % 256);
const low = (value: number, bytes = 4) => big(value, bytes).reverse();

/** Oude Kerk in Amsterdam, as each format writes it. A test looks for these in the result. */
export const PLACE_TEXTS = ["52.3731", "4.8922", "52,22.386N", "4,53.532E", "2026:12:20", "Oude Kerk"];
/** The seconds of the latitude and of the longitude, and the height, as EXIF holds them. */
export const PLACE_NUMBERS = [2316, 3192, 1234];

// ── EXIF ─────────────────────────────────────────────────────────────────────

type Value = readonly [tag: number, type: 2 | 3 | 4 | 5 | 1, value: string | readonly number[]];
const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 4 } as const;

/** `order`: II counts from the lowest byte. The picture is turned (6), and has a camera and a time. */
export function exif(order: "II" | "MM", gone: boolean, more = 0): Uint8Array<ArrayBuffer> {
  const num = order === "II" ? low : big;
  const directory = (at: number, values: readonly Value[], next: number) => {
    const entries: Uint8Array[] = [];
    const rest: Uint8Array[] = [];
    let free = at + 2 + values.length * 12 + 4;
    for (const [tag, type, value] of values) {
      const list = typeof value === "string" ? [...text(value + "\0")] : value;
      const data = join(...list.map((each) => num(each, SIZE[type])));
      const count = type === 5 ? list.length / 2 : list.length;
      const here = data.length <= 4;
      entries.push(
        join(
          num(tag, 2),
          num(type, 2),
          num(count),
          here ? join(data, new Uint8Array(4 - data.length)) : num(free),
        ),
      );
      if (!here) {
        rest.push(data);
        free += data.length;
      }
    }
    return join(num(values.length, 2), ...entries, num(next), ...rest);
  };
  const inner = (at: number) => directory(at, [[0x9003, 2, "2026:12:23 10:00:00"]], 0);
  const place = (at: number) =>
    directory(
      at,
      [
        [0, 1, [2, 3, 0, 0]],
        [1, 2, "N"],
        [2, 5, [52, 1, 22, 1, 2316, 100]],
        [3, 2, "E"],
        [4, 5, [4, 1, 53, 1, 3192, 100]],
        [6, 5, [1234, 100]],
        [29, 2, "2026:12:20"],
      ],
      0,
    );
  const outer = (innerAt: number, gpsAt: number) =>
    directory(
      8,
      [
        [0x010f, 2, "Camera"],
        [0x0112, 3, [6]],
        [0x8769, 4, [innerAt]],
        [0x8825, 4, [gpsAt]],
      ],
      0,
    );
  const innerAt = 8 + outer(0, 0).length;
  const gpsAt = innerAt + inner(0).length;
  return join(
    order,
    num(42, 2),
    num(8),
    outer(innerAt, gpsAt),
    inner(innerAt),
    gone ? new Uint8Array(place(gpsAt).length) : place(gpsAt),
    new Uint8Array(more),
  );
}

// ── XMP ──────────────────────────────────────────────────────────────────────

export function xmp(gone: boolean, title = "Hello"): Uint8Array<ArrayBuffer> {
  const place = (value: string) => (gone ? " ".repeat(value.length) : value);
  return join(
    utf8(`<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:GPSInfo="http://example.com/gps/"
 tiff:Orientation="6" exif:GPSLatitude="${place("52,22.386N")}" drone:GpsLongtitude='${place("+4.8922")}'>
<!-- it's a > comment --><exif:GPSLongitude>${place("4,53.532E")}</exif:GPSLongitude>
<exif:GPSDestination rdf:parseType="Resource">${place("\n")}<my:Name my:near="${place("Oude Kerk")}">${place("Oude Kerk")}</my:Name></exif:GPSDestination>
<dc:title>${title}</dc:title></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`),
  );
}

// ── The formats ──────────────────────────────────────────────────────────────

/** What a picture begins with here. It looks like EXIF and XMP with a place, which must not matter there. */
export const LOOKS = join("Exif\0\0", exif("II", false), `<x:xmpmeta GPSLatitude="52.3731"><GPSLatitude>`);
const picture = (size = 300) => join(LOOKS, new Uint8Array(size).fill(0x5a));

export const segment = (marker: number, data: Uint8Array | string) => {
  const body = join(data);
  return join(Uint8Array.of(0xff, marker), big(body.length + 2, 2), body);
};
export function jpeg(gone: boolean): Uint8Array<ArrayBuffer> {
  const long = xmp(gone, "Second");
  // The second segment begins in the middle of the first value.
  const cut = new TextDecoder("latin1").decode(xmp(false, "Second")).indexOf("22.386N");
  const more = (part: Uint8Array, at: number) =>
    segment(
      0xe1,
      join("http://ns.adobe.com/xmp/extension/\0", "0".repeat(32), big(long.length), big(at), part),
    );
  return join(
    Uint8Array.of(0xff, 0xd8),
    segment(0xe0, "JFIF\0\x01\x02\0\0\x01\0\x01\0\0"),
    segment(0xe1, join("Exif\0\0", exif("II", gone))),
    Uint8Array.of(0xff),
    segment(0xe1, join("http://ns.adobe.com/xap/1.0/\0", xmp(gone))),
    more(long.subarray(0, cut), 0),
    more(long.subarray(cut), cut),
    segment(0xe2, join("ICC_PROFILE\0\x01\x01", new Uint8Array(64).fill(3))),
    segment(0xda, "\x01\x01\0\0\x3f\0"),
    picture(),
    Uint8Array.of(0xff, 0xd9),
  );
}

/** CRC-32, one bit at a time, so that it is not the code under test. */
function crc(data: Uint8Array) {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return ~value >>> 0;
}
export const chunk = (type: string, data: Uint8Array | string, checksum = 0) => {
  const body = join(type, data);
  return join(big(body.length - 4), body, big((crc(body) ^ checksum) >>> 0));
};
export const PNG_START = "\x89PNG\r\n\x1a\n";
export const png = (gone: boolean): Uint8Array<ArrayBuffer> =>
  join(
    PNG_START,
    chunk("IHDR", join(big(1), big(1), Uint8Array.of(8, 2, 0, 0, 0))),
    chunk("iTXt", join("XML:com.adobe.xmp\0\0\0en\0XMP\0", xmp(gone))),
    chunk("iTXt", 'Comment\0\0\0\0\0GPSLatitude="none"'),
    chunk("IDAT", picture(90)),
    chunk("IDAT", picture(91)),
    chunk("eXIf", exif("MM", gone)),
    chunk("IEND", ""),
  );

export const riff = (type: string, data: Uint8Array) =>
  join(type, low(data.length), data, new Uint8Array(data.length % 2));
export function webp(gone: boolean, more = 0): Uint8Array<ArrayBuffer> {
  const body = join(
    "WEBP",
    riff("VP8X", Uint8Array.of(0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0)),
    riff("VP8 ", picture(91)),
    riff("EXIF", join("Exif\0\0", exif("II", gone, more), "\x01")),
    riff("XMP ", xmp(gone)),
  );
  return join("RIFF", low(body.length), body);
}

export const box = (type: string, ...data: readonly (Uint8Array | string)[]) => {
  const body = join(...data);
  return join(big(body.length + 8), type, body);
};
export const wide = (type: string, data: Uint8Array) => join(big(1), type, big(data.length + 16, 8), data);
const NO_FLAGS = new Uint8Array(4);

/**
 * HEIC keeps the EXIF and the XMP beside the picture, and AVIF here keeps the XMP in the index. `last`: the index comes
 * after the picture, as Samsung phones write it.
 */
export function indexed(
  brand: "heic" | "avif",
  gone: boolean,
  last = false,
  shot = picture(),
): Uint8Array<ArrayBuffer> {
  const heic = brand === "heic";
  const place = join(big(heic ? 6 : 0), heic ? "Exif\0\0" : "", exif("MM", gone));
  const info = xmp(gone);
  // The second part begins in the middle of a name.
  const cut = new TextDecoder("latin1").decode(info).indexOf("Latitude=");
  const entry = (id: number, type: string, more = "") =>
    box("infe", Uint8Array.of(heic ? 2 : 3, 0, 0, 0), big(id, heic ? 2 : 4), big(0, 2), type, "\0", more);
  const start = box("ftyp", brand, big(0), "mif1", brand);
  const pictures = box("mdat", shot, place, heic ? info : "");
  const build = (indexSize: number) => {
    const data = start.length + (last ? 0 : indexSize) + 8;
    const at = (id: number, method: number, base: number, ...parts: readonly [at: number, size: number][]) =>
      join(
        big(id, heic ? 2 : 4),
        big(method, 2),
        big(0, 2),
        big(base),
        big(parts.length, 2),
        ...parts.flat().map((value) => big(value)),
      );
    const behind = shot.length + place.length;
    return box(
      "meta",
      NO_FLAGS,
      box("hdlr", NO_FLAGS, big(0), "pict", new Uint8Array(13)),
      box(
        "iinf",
        NO_FLAGS,
        big(3, 2),
        entry(1, "hvc1"),
        entry(2, "Exif"),
        entry(3, "mime", "application/rdf+xml\0"),
      ),
      box("iprp", box("ipco", box("irot", "\x01"), box("colr", "nclx", new Uint8Array(7)))),
      ...(heic ? [] : [box("idat", info)]),
      box(
        "iloc",
        Uint8Array.of(heic ? 1 : 2, 0, 0, 0, 0x44, 0x40),
        big(3, heic ? 2 : 4),
        at(1, 0, 0, [data, shot.length]),
        at(2, 0, data, [shot.length, place.length]),
        heic
          ? at(3, 0, data, [behind, cut], [behind + cut, info.length - cut])
          : at(3, 1, 0, [0, info.length]),
      ),
    );
  };
  const index = build(build(0).length);
  return last ? join(start, pictures, index) : join(start, index, pictures);
}

const ISO_PLACE = "+52.3731+004.8922+012.340/";
/** A value of `ilst`: a text. */
const dataBox = (value: string) => box("data", big(1), big(0), value);
const key = (name: string) => join(big(name.length + 8), "mdta", name);
const blank = (gone: boolean, value: string) => (gone ? "\0".repeat(value.length) : value);
const placeBox = (gone: boolean, type: string, value: string) =>
  box(gone ? "free" : type, blank(gone, value));

/** The names of a movie and the texts of each. `last`: the names come behind the texts. */
export function metadata(
  values: readonly (readonly [name: string, ...texts: string[]])[],
  quicktime: boolean,
  last = false,
) {
  const keys = box("keys", NO_FLAGS, big(values.length), ...values.map(([name]) => key(name)));
  const list = box(
    "ilst",
    ...values.map(([, ...texts], n) => {
      const data = join(...texts.map(dataBox));
      return join(big(data.length + 8), big(n + 1), data);
    }),
  );
  return box(
    "meta",
    quicktime ? "" : NO_FLAGS,
    box("hdlr", new Uint8Array(8), "mdta", new Uint8Array(12)),
    ...(last ? [list, keys] : [keys, list]),
  );
}

function movie(gone: boolean, quicktime: boolean): Uint8Array<ArrayBuffer> {
  const place = blank(gone, ISO_PLACE);
  const user = box(
    "udta",
    placeBox(gone, "\xa9xyz", `\0${String.fromCharCode(ISO_PLACE.length)}\x15\xc7${ISO_PLACE}`),
    box("\xa9too", "\0\x04\0\0Lavf"),
  );
  const values = [
    // This looks like a position, and is none.
    ["com.apple.quicktime.title", "+44-207-555-0100 (office)"],
    ["com.apple.quicktime.location.ISO6709", place, place],
    ["allocation", "Studio A"],
    ["com.apple.quicktime.location.name", blank(gone, "Oude Kerk")],
  ] as const;
  const meta = metadata(values, quicktime, quicktime);
  const loci = "\0\0\0\0\x15\xc7Oude Kerk\0\0\0\x04\xe4\x67\0\x34\x5f\x83\0\x0c\0\0earth\0\0";
  const track = box("trak", box("mdia", picture(20)), box("udta", placeBox(gone, "loci", loci)));
  return box("moov", box("mvhd", new Uint8Array(100)), track, user, meta, placeBox(gone, "gps ", ISO_PLACE));
}
const XMP_ID = "\xbe\x7a\xcf\xcb\x97\xa9\x42\xe8\x9c\x71\x99\x94\x91\xe3\xaf\xac";

export const SAMPLES: Readonly<Record<string, (gone: boolean) => Uint8Array<ArrayBuffer>>> = {
  jpeg,
  png,
  webp,
  heic: (gone) => indexed("heic", gone),
  "heic-index-last": (gone) => indexed("heic", gone, true),
  avif: (gone) => indexed("avif", gone),
  mp4: (gone) =>
    join(
      box("ftyp", "isom", big(0)),
      movie(gone, false),
      box("mdat", picture()),
      box("uuid", XMP_ID, xmp(gone)),
    ),
  // The index comes last, after a picture part with a long size. In it the values come before their keys.
  mov: (gone) => join(box("ftyp", "qt  ", big(0)), box("wide"), wide("mdat", picture()), movie(gone, true)),
};
