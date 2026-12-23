// Takes the place out of a photo or video while it streams through. Only bytes of the place change, so the file keeps
// its length and nothing is decoded: the GPS directory of EXIF becomes empty, a box of a video becomes free space, and
// XMP becomes spaces, so its XML stays valid. Whatever this file cannot read for sure passes as it came. It never throws
// and never asks for more bytes.
//
// `walk` reads the file with two moves: `look` waits for the next bytes, and `pass` lets them go. The rest of the file,
// such as the picture itself, passes without a look at it.

import {
  XmpPlaces,
  boxesIn,
  exifPlaces,
  has,
  moved,
  picturePlaces,
  placeKeys,
  u16,
  u32,
  u32le,
  u64,
  type Part,
  type Range,
} from "./photo-fields.ts";
import { Reader, streamOf, type PlaceRemover, type Walk } from "./photo-stream.ts";

export type { PlaceRemover };

/** No look at metadata holds more. A photo keeps its EXIF in 64 KB, and the index of a HEIC file in about 10 KB. */
const HOLD = 256 * 1024;
const PIECE = 64 * 1024;
/** How much of a picture waits for an index that comes behind it. */
const TAIL = 1024 * 1024;
const ZERO = 0;
const SPACE = 0x20;

// ── The checksum of PNG ──────────────────────────────────────────────────────

let table: Uint32Array | undefined;
/**
 * How the CRC-32 of data changes when `before` becomes `after`. `crc` is the change of what came before them. A checksum
 * that was wrong stays wrong.
 */
function crcChange(crc: number, before: Uint8Array, after: Uint8Array) {
  table ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  for (let i = 0; i < before.length; i++) crc = table[(crc ^ before[i]! ^ after[i]!) & 255]! ^ (crc >>> 8);
  return crc;
}

// ── The walker ───────────────────────────────────────────────────────────────

const PNG = "\x89PNG\r\n\x1a\n";
const EXIF_SEGMENT = "Exif\0";
const XMP_SEGMENT = "http://ns.adobe.com/xap/1.0/\0";
/** A long XMP goes on in segments with an ID, a length and an offset, which are 40 bytes. */
const MORE_XMP_SEGMENT = "http://ns.adobe.com/xmp/extension/\0";
const PNG_XMP = "XML:com.adobe.xmp\0\0\0";
const XMP_BOX = "\xbe\x7a\xcf\xcb\x97\xa9\x42\xe8\x9c\x71\x99\x94\x91\xe3\xaf\xac";
/** The four letters of a type as a number, which is faster to compare than text. */
const code = (type: string) =>
  u32(
    Uint8Array.from(type, (letter) => letter.charCodeAt(0)),
    0,
  );
const codes = (...types: string[]) => new Set(types.map(code));
const EXIF = code("eXIf");
const ILST = code("ilst");
const IEND = code("IEND");
const ITXT = code("iTXt");
const MDAT = code("mdat");
const META = code("meta");
const MOOV = code("moov");
const TRAK = code("trak");
const UDTA = code("udta");
const UUID = code("uuid");
const XMP = code("XMP_");
/** How a file of boxes can begin. An old MOV has no `ftyp`. */
const FIRST_BOXES = codes("ftyp", "moov", "mdat", "wide", "free", "skip", "pnot");
/** The first brand in the `ftyp` of a HEIC or AVIF file. */
const PICTURES = codes("heic", "heix", "heif", "hevc", "mif1", "msf1", "avif", "avis");
const PLACE_BOXES = codes("\xa9xyz", "loci", "gps ", "gps0");
/** A box that every reader skips. */
const FREE = "free";
const FILE = 0;
/** The boxes with boxes of interest in them, by the box around them. */
const INNER: ReadonlyMap<number, ReadonlySet<number>> = new Map([
  [FILE, codes("moov", "meta")],
  [MOOV, codes("trak", "udta", "meta")],
  [TRAK, codes("udta", "meta")],
  [UDTA, codes("meta")],
]);

class Walker extends Reader {
  /** What a HEIC file said about parts that come later, in order. */
  #parts: Part[] = [];

  /** This file is a HEIC or AVIF, and its index did not come yet. */
  #unindexed = false;

  /** Lets bytes go, but looks at the parts among them that the index of a picture named. */
  *pass(length: number): Walk {
    const to = this.at + length;
    while (this.#parts.length > 0 && this.#parts[0]!.at < to) {
      const { at, size, xmp } = this.#parts.shift()!;
      // It overlaps what passed.
      if (at < this.at) continue;
      this.at = at;
      if (xmp === null) yield* this.exif(size);
      else yield* this.xmp(size, xmp);
    }
    if (this.at < to) this.at = to;
  }

  *exif(size: number): Walk {
    const held = Math.min(size, HOLD);
    const exif = yield* this.read(held);
    if (exif.length === held) this.wipe(exifPlaces(exif, this.step), ZERO);
    this.at += size;
  }

  /**
   * The data of a picture whose index comes behind it. Samsung phones write such files, with the EXIF behind the picture,
   * so the end of the data waits until the index says what lies there.
   */
  *late(end: number): Walk {
    yield* this.pass(Math.max(0, end - TAIL - this.at));
    const size = end - this.at;
    const behind = (yield* this.look(size + HOLD)).subarray(size);
    for (const { type, at, end: to } of boxesIn(behind, 0, behind.length, this.step)) {
      if (type !== "meta") continue;
      // Its version comes first.
      this.#parts = picturePlaces(behind.subarray(at + 4, to), end + at + 4, this.step);
      this.#unindexed = false;
      return;
    }
  }

  *xmp(size: number, xmp: XmpPlaces): Walk {
    for (let left = size; left > 0; left -= PIECE) {
      const held = Math.min(left, PIECE);
      const piece = yield* this.read(held);
      if (piece.length < held) return;
      this.wipe(xmp.find(piece, this.step), SPACE);
      this.at += held;
    }
  }

  *walk(): Walk {
    const start = yield* this.look(12);
    if (has(start, 0, "\xff\xd8\xff")) yield* this.jpeg();
    else if (has(start, 0, PNG)) yield* this.png();
    else if (has(start, 0, "RIFF") && has(start, 8, "WEBP")) yield* this.webp(u32le(start, 4) + 8);
    else if (start.length === 12 && FIRST_BOXES.has(u32(start, 4))) {
      this.#unindexed = PICTURES.has(u32(start, 8));
      yield* this.boxes(FILE, Infinity);
      yield* this.pass(Infinity);
    }
  }

  *jpeg(): Walk {
    const main = new XmpPlaces();
    const more = new XmpPlaces();
    this.at += 2;
    while (true) {
      this.step();
      const head = yield* this.look(4);
      const marker = head[1]!;
      // The picture begins, or this is no marker.
      if (head.length < 4 || head[0] !== 0xff || marker === 0xda || marker === 0xd9) return;
      // A marker can have more of these bytes before it.
      if (marker === 0xff) this.at += 1;
      // These have no length.
      else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) this.at += 2;
      else {
        const size = 2 + u16(head, 2);
        if (size < 4) return;
        if (marker === 0xe1) {
          const segment = yield* this.read(size);
          if (segment.length < size) return;
          const xml = (count: number, xmp: XmpPlaces) => {
            this.wipe(moved(xmp.find(segment.subarray(count), this.step), count), SPACE);
          };
          if (has(segment, 4, EXIF_SEGMENT)) this.wipe(exifPlaces(segment, this.step), ZERO);
          else if (has(segment, 4, XMP_SEGMENT)) xml(4 + XMP_SEGMENT.length, main);
          else if (has(segment, 4, MORE_XMP_SEGMENT) && size > 44 + MORE_XMP_SEGMENT.length)
            xml(44 + MORE_XMP_SEGMENT.length, more);
        }
        this.at += size;
      }
    }
  }

  *png(): Walk {
    this.at += 8;
    while (true) {
      this.step();
      const head = yield* this.look(8);
      if (head.length < 8) return;
      const size = u32(head, 0) + 12;
      const type = u32(head, 4);
      if (type === IEND || size > 2 ** 31) return;
      const next = this.at + size;
      if (type === EXIF && size <= HOLD)
        yield* this.checked(size - 12, HOLD, ZERO, (exif) => exifPlaces(exif, this.step));
      else if (type === ITXT && has(yield* this.look(8 + PNG_XMP.length), 8, PNG_XMP)) {
        const xmp = new XmpPlaces();
        yield* this.checked(size - 12, PIECE, SPACE, (piece) => xmp.find(piece, this.step));
      }
      this.at = next;
    }
  }

  /** The data of a chunk in pieces of `most` bytes, and its checksum, which is known only behind the last of them. */
  *checked(size: number, most: number, fill: number, find: (piece: Uint8Array) => readonly Range[]): Walk {
    this.spend(size / 1024);
    this.at += 8;
    let change = 0;
    for (let left = size; left > 0; left -= most) {
      const held = Math.min(left, most);
      const before = new Uint8Array(yield* this.look(held));
      if (before.length < held) return;
      try {
        this.wipe(find(before), fill);
      } catch {
        // It gave up, and does so for each piece from here on. What changed before still needs its checksum.
      }
      change = crcChange(change, before, yield* this.look(held));
      this.at += held;
    }
    if (change !== 0)
      (yield* this.look(4)).forEach((byte, at) =>
        this.wipe([[at, at + 1]], byte ^ (change >>> (24 - 8 * at))),
      );
  }

  *webp(end: number): Walk {
    this.at += 12;
    while (this.at < end) {
      this.step();
      const head = yield* this.look(8);
      if (head.length < 8) return;
      const size = u32le(head, 4);
      const next = this.at + 8 + size + (size & 1);
      this.at += 8;
      if (has(head, 0, "EXIF")) yield* this.exif(size);
      else if (has(head, 0, "XMP ")) yield* this.xmp(size, new XmpPlaces());
      this.at = next;
    }
  }

  /** The boxes up to `end`, which lie in a box of the type `parent`. `keys`: the numbers of those that name a place. */
  *boxes(parent: number, end: number, keys: ReadonlySet<number> = new Set()): Walk {
    while (this.at + 8 <= end) {
      this.step();
      let head = yield* this.look(8);
      if (head.length < 8) return;
      let size = u32(head, 0);
      const type = u32(head, 4);
      let begin = 8;
      if (size === 1) {
        head = yield* this.look(16);
        if (head.length < 16) return;
        size = u64(head, 8);
        begin = 16;
      } else if (size === 0) {
        // The last box of the file goes to its end. In another box it is only padding.
        if (parent !== FILE) break;
        size = Infinity;
      }
      const next = this.at + size;
      if (size < begin || next > end) break;
      if (PLACE_BOXES.has(type)) yield* this.free(size, begin);
      else if (parent === FILE && type === MDAT && this.#unindexed && next < Infinity) yield* this.late(next);
      else if (parent === META && type === ILST) yield* this.values(next, begin, keys);
      else if (type === XMP || (type === UUID && has(yield* this.look(begin + 16), begin, XMP_BOX))) {
        this.at += type === UUID ? begin + 16 : begin;
        if (size < Infinity) yield* this.xmp(next - this.at, new XmpPlaces());
      } else if (INNER.get(parent)?.has(type)) {
        yield* this.pass(begin);
        yield* this.boxes(type, next, type === META ? yield* this.meta(parent, next) : undefined);
      }
      // What lay in the box ended where the box ends, or a part of the picture lies across it.
      if (this.at > next) return;
      yield* this.pass(next - this.at);
    }
    yield* this.pass(Math.max(0, end - this.at));
  }

  /**
   * Looks ahead in `meta`, because its keys can come behind their values. Gives the numbers of those that name a place.
   * The outer one is the index of a picture. Only MP4 and HEIC put a version first.
   */
  *meta(parent: number, end: number): Walk<ReadonlySet<number>> {
    const version = yield* this.look(4);
    if (version.length === 4 && u32(version, 0) === 0) this.at += 4;
    const start = yield* this.read(Math.min(end - this.at, HOLD));
    if (parent === FILE) {
      this.#unindexed = false;
      if (this.#parts.length === 0) this.#parts = picturePlaces(start, this.at, this.step);
    }
    return placeKeys(start, this.step);
  }

  /** A box of a place becomes free space. With zeros in it, some of them would read as 0° north and 0° east. */
  *free(size: number, begin: number): Walk {
    if (size > HOLD || (yield* this.read(size)).length < size) return;
    this.wipe([[begin, size]], ZERO);
    for (let at = 0; at < FREE.length; at++) this.wipe([[4 + at, 5 + at]], FREE.charCodeAt(at));
  }

  /** The texts of a value of `ilst`, without what says how to read each: its type and its language. */
  *place(size: number): Walk {
    if (size > HOLD) return;
    const box = yield* this.read(size);
    if (box.length < size) return;
    const texts: Range[] = [];
    for (const { type, at, end } of boxesIn(box, 8, size, this.step))
      if (type === "data" && at + 8 <= end) texts.push([at + 8, end]);
    this.wipe(texts.length > 0 ? texts : [[8, size]], ZERO);
  }

  /** Each value of `ilst` is a box whose type is the number of its key. */
  *values(end: number, begin: number, keys: ReadonlySet<number>): Walk {
    yield* this.pass(begin);
    while (this.at + 8 <= end) {
      this.step();
      const head = yield* this.look(8);
      if (head.length < 8) return;
      const size = u32(head, 0);
      if (size < 8 || this.at + size > end) return;
      if (keys.has(u32(head, 4)) || PLACE_BOXES.has(u32(head, 4))) yield* this.place(size);
      yield* this.pass(size);
    }
  }
}

export function removePlace(): PlaceRemover {
  const walker = new Walker();
  return streamOf(walker, walker.walk());
}
