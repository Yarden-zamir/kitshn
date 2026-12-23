// Where the place lies in the metadata of a photo or video: in EXIF, in XMP, and in the index of a HEIC or AVIF file.
// These functions only read. `photo-place.ts` finds the metadata in the file and overwrites what they name.
// `step` counts what a file costs, and throws `Unsure` when it costs too much.

/** From the first byte to the byte after the last one. */
export type Range = readonly [from: number, to: number];
export const moved = (ranges: readonly Range[], by: number) =>
  ranges.map(([from, to]): Range => [from + by, to + by]);
export class Unsure extends Error {}

export const u16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
export const u32 = (b: Uint8Array, at: number) => u16(b, at) * 65_536 + u16(b, at + 2);
export const u64 = (b: Uint8Array, at: number) => u32(b, at) * 2 ** 32 + u32(b, at + 4);
export const u32le = (b: Uint8Array, at: number) =>
  (b[at + 3]! << 8) * 65_536 + b[at + 2]! * 65_536 + b[at + 1]! * 256 + b[at]!;
const latin1 = new TextDecoder("latin1");
export const textAt = (b: Uint8Array, at: number, length: number) =>
  latin1.decode(b.subarray(at, at + length));
/** Whether `b` holds the characters of `text` at `at`. */
export const has = (b: Uint8Array, at: number, text: string) => {
  if (at + text.length > b.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

// ── EXIF ─────────────────────────────────────────────────────────────────────

const GPS_DIRECTORY = 0x8825;
const EXIF_DIRECTORY = 0x8769;
/** The tags of a GPS directory. A pointer to any other directory finds higher tags there, which stay. */
const LAST_GPS_TAG = 0x1f;
const TYPE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const DIRECTORIES = 8;
const GPS_ENTRIES = 64;

/**
 * The GPS directory in the EXIF that `b` holds and its values, with whatever a format puts before it. With zeros in all
 * of them the directory is empty. An entry that stayed would read as a place at 0° north and 0° east.
 */
export function exifPlaces(b: Uint8Array, step: () => void): Range[] {
  let start = 0;
  while (!has(b, start, "II*\0") && !has(b, start, "MM\0*")) if (++start > 64) return [];
  const t = b.subarray(start);
  const little = t[0] === 0x49;
  const short = (at: number) => (little ? t[at]! | (t[at + 1]! << 8) : u16(t, at));
  const long = (at: number) => (little ? u32le(t, at) : u32(t, at));
  /** The entries that a directory has room for. */
  const entries = (at: number) =>
    at < 8 || at + 2 > t.length ? 0 : Math.min(short(at), Math.floor((t.length - at - 2) / 12));
  const lengthOf = (entry: number) => (TYPE_BYTES[short(entry + 2)] ?? 0) * long(entry + 4);

  const directories = [long(4)];
  const places: number[] = [];
  /** Where values of other fields lie. A writer can store one value once for two fields. */
  const others = new Set<number>();
  for (let i = 0; i < directories.length && i < DIRECTORIES; i++) {
    const at = directories[i]!;
    const count = entries(at);
    const follow = (next: number) => {
      if (!directories.includes(next)) directories.push(next);
    };
    for (let entry = at + 2; entry < at + 2 + count * 12; entry += 12) {
      step();
      const tag = short(entry);
      if (tag === GPS_DIRECTORY) places.push(long(entry + 8));
      else if (tag === EXIF_DIRECTORY) follow(long(entry + 8));
      else if (lengthOf(entry) > 4) others.add(long(entry + 8));
    }
    const next = at + 2 + count * 12;
    if (count > 0 && next + 4 <= t.length) follow(long(next));
  }
  const kept: Range[] = [[0, 8]];
  for (const at of [...directories, ...places]) kept.push([at, at + 2 + entries(at) * 12]);
  const found: Range[] = [];
  for (const at of new Set(places.slice(0, DIRECTORIES))) {
    const end = at + 2 + Math.min(entries(at), GPS_ENTRIES) * 12;
    // A pointer that leads to any other directory finds other tags there.
    let own = entries(at) > 0;
    for (let entry = at + 2; entry < end; entry += 12) {
      step();
      own &&= short(entry) <= LAST_GPS_TAG;
      const length = lengthOf(entry);
      if (short(entry) > LAST_GPS_TAG || length === 0) continue;
      const from = length <= 4 ? entry + 8 : long(entry + 8);
      const to = length <= 4 ? entry + 12 : from + length;
      // A value of its own, outside of the directories and inside of the EXIF. Anything else is damaged.
      if (length > 4 && (to > t.length || others.has(from) || kept.some(([a, z]) => from < z && to > a)))
        continue;
      found.push([start + from, start + to]);
    }
    if (own) found.push([start + at, start + end]);
  }
  return found;
}

// ── XMP ──────────────────────────────────────────────────────────────────────

const PLACE_NAME = /gps|latitude|longitude/i;
const isPlace = (name: string) => PLACE_NAME.test(name) && !name.startsWith("xmlns");

/**
 * Finds the values of names of a place in XML that comes in pieces: in an attribute, and the text and attributes inside
 * of an element. The state holds the place in the XML, because a JPEG can cut its XMP anywhere.
 */
export class XmpPlaces {
  #mode: "text" | "tag" | "attribute" | "value" | "comment" = "text";
  /** The name of the open tag, or the end of what came before the next value in it. */
  #word = "";
  #tag = "";
  #quote = "";
  #blank = false;
  /** The element of a place around this text, or "". */
  #inside = "";

  find(b: Uint8Array, step: () => void): Range[] {
    const text = latin1.decode(b);
    const found: Range[] = [];
    let at = 0;
    /** Moves behind the next `mark`, or to the end of the piece. Gives what lies before it, and whether it was there. */
    const until = (mark: RegExp | string) => {
      const from = at;
      let to =
        typeof mark === "string"
          ? text.indexOf(mark, at)
          : ((mark.lastIndex = at), mark.exec(text)?.index ?? -1);
      const met = to >= 0;
      if (!met) to = text.length;
      at = met ? to + 1 : to;
      return { from, to, met };
    };
    while (at < text.length) {
      step();
      if (this.#mode === "text") {
        const { from, to, met } = until("<");
        if (this.#inside !== "") found.push([from, to]);
        if (met) this.#open();
      } else if (this.#mode === "tag") {
        // A comment needs no space behind its start, and can hold anything.
        const start = "!--";
        while (this.#word.length < start.length && text[at] === start[this.#word.length])
          this.#word += text[at++]!;
        if (this.#word === start) {
          this.#mode = "comment";
          this.#tag = start;
          this.#word = "";
          continue;
        }
        const { from, to, met } = until(/[\s>]/g);
        this.#word = (this.#word + text.slice(from, to)).slice(0, 200);
        if (!met) break;
        this.#tag = this.#word;
        if (this.#tag.startsWith("!")) {
          this.#mode = text[to] === ">" ? "text" : "comment";
          continue;
        }
        if (text[to] === ">") this.#close(this.#tag.endsWith("/"));
        else {
          this.#mode = "attribute";
          this.#word = "";
        }
      } else if (this.#mode === "attribute") {
        const { from, to, met } = until(/["'>]/g);
        this.#word = (this.#word + text.slice(from, to)).slice(-200);
        if (!met) break;
        if (text[to] === ">") this.#close(this.#word.trimEnd().endsWith("/"));
        else {
          const before = this.#word.trimEnd();
          const name = before.endsWith("=") ? before.slice(0, -1).trimEnd().split(/[\s=]/).at(-1)! : "";
          this.#blank = isPlace(name) || (this.#inside !== "" && !/^(?:xmlns|xml:|rdf:)/.test(name));
          this.#quote = text[to]!;
          this.#mode = "value";
        }
      } else if (this.#mode === "comment") {
        const { from, met } = until(">");
        this.#word = (this.#word + text.slice(from, at)).slice(-3);
        // Something else that begins with `<!` ends at once.
        if (met && (this.#word === "-->" || this.#tag !== "!--")) this.#mode = "text";
      } else {
        const { from, to, met } = until(this.#quote);
        if (this.#blank) found.push([from, to]);
        if (!met) break;
        this.#mode = "attribute";
        this.#word = "";
      }
    }
    return found.filter(([from, to]) => to > from);
  }
  #open() {
    this.#mode = "tag";
    this.#word = "";
  }
  #close(empty: boolean) {
    const name = this.#tag.replace(/\/$/, "");
    if (name === `/${this.#inside}`) this.#inside = "";
    else if (this.#inside === "" && !empty && !/^[/?]/.test(name) && isPlace(name)) this.#inside = name;
    this.#mode = "text";
  }
}

// ── Boxes ────────────────────────────────────────────────────────────────────

/** The whole boxes in `b` from `at` to `end`. */
export function* boxesIn(b: Uint8Array, at: number, end: number, step: () => void) {
  while (at + 8 <= end) {
    step();
    // The size 1 says that a longer one follows.
    const begin = u32(b, at) === 1 ? 16 : 8;
    const size = begin === 8 ? u32(b, at) : at + 16 <= end ? u64(b, at + 8) : 0;
    if (size < begin || at + size > end) return;
    yield { type: textAt(b, at + 4, 4), at: at + begin, end: at + size };
    at += size;
  }
}

/** The names that phones, cameras and programs use. `allocation` is none of them. */
const PLACE_KEY = /(?:^|[^a-z]|geo)location|gps|latitude|longitude/i;

/** The numbers of the keys that name a place. `b` holds the children of the box `meta` of a video. */
export function placeKeys(b: Uint8Array, step: () => void): Set<number> {
  const found = new Set<number>();
  for (const { type, at, end } of boxesIn(b, 0, b.length, step)) {
    if (type !== "keys" || at + 8 > end) continue;
    const count = u32(b, at + 4);
    let next = at + 8;
    for (let number = 1; number <= count && next + 8 <= end; number++) {
      step();
      const key = next;
      next += u32(b, key);
      if (next < key + 8 || next > end) break;
      if (PLACE_KEY.test(textAt(b, key + 8, next - key - 8))) found.add(number);
    }
  }
  return found;
}

/** A part of the file that holds a place, by its position in the file. */
export interface Part {
  readonly at: number;
  readonly size: number;
  /** The XMP that goes on here, or null for EXIF. */
  readonly xmp: XmpPlaces | null;
}

/** Where the EXIF and XMP of a HEIC or AVIF file lie. `b` holds the children of the box `meta`, which begin at `base`. */
export function picturePlaces(b: Uint8Array, base: number, step: () => void): Part[] {
  const boxes = new Map([...boxesIn(b, 0, b.length, step)].map((box) => [box.type, box]));
  const [names, places, data] = [boxes.get("iinf"), boxes.get("iloc"), boxes.get("idat")];
  if (names === undefined || places === undefined) return [];
  const kinds = new Map<number, "exif" | "xmp">();
  for (const { type, at, end } of boxesIn(b, names.at + (b[names.at] === 0 ? 6 : 8), names.end, step)) {
    const version = b[at]!;
    if (type !== "infe" || version < 2 || at + 12 > end) continue;
    const item = version === 2 ? u16(b, at + 4) : u32(b, at + 4);
    const kind = at + (version === 2 ? 8 : 10);
    if (has(b, kind, "Exif")) kinds.set(item, "exif");
    // The name of the item, its type, and an encoding that must be empty.
    if (
      has(b, kind, "mime") &&
      /^[^\0]*\0application\/rdf\+xml\0(?:\0|$)/.test(textAt(b, kind + 4, end - kind - 4))
    )
      kinds.set(item, "xmp");
  }

  let at = places.at;
  const read = (bytes: number) => {
    if (at + bytes > places.end) throw new Unsure();
    at += bytes;
    switch (bytes) {
      case 0:
        return 0;
      case 2:
        return u16(b, at - 2);
      case 4:
        return u32(b, at - 4);
      case 8:
        return u64(b, at - 8);
      default:
        throw new Unsure();
    }
  };
  const version = read(4) >>> 24;
  const sizes = read(2);
  const [offset, length, from, index] = [
    sizes >> 12,
    (sizes >> 8) & 15,
    (sizes >> 4) & 15,
    version < 1 ? 0 : sizes & 15,
  ];
  const found: Part[] = [];
  for (let left = read(version < 2 ? 2 : 4); left > 0; left--) {
    step();
    const kind = kinds.get(read(version < 2 ? 2 : 4));
    const method = version < 1 ? 0 : read(2) & 15;
    const outside = read(2) !== 0;
    const start = read(from);
    const extents = read(2);
    if (kind === undefined || outside || extents > 16 || method > 1 || (method === 1 && data === undefined)) {
      at += extents * (index + offset + length);
      continue;
    }
    const xmp = kind === "xmp" ? new XmpPlaces() : null;
    for (let i = 0; i < extents; i++) {
      at += index;
      const position = start + read(offset);
      const size = read(length);
      // The EXIF of a camera is one part. A part of it alone does not say where its values lie.
      if (size > 0 && (xmp !== null || extents === 1))
        found.push({ at: position + (method === 1 ? base + data!.at : 0), size, xmp });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}
