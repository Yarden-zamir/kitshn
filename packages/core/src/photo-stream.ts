// Reads a file that comes in chunks of any size, and hands it on with some of its bytes changed. It holds only what the
// reader asked to see. `photo-place.ts` says what to look at and what to change.
import { Unsure, type Range } from "./photo-fields.ts";

/** `change` gives back the bytes that are ready, and `end` the last of them. Together they are as long as the input. */
export interface PlaceRemover {
  change(chunk: Uint8Array): Uint8Array;
  end(): Uint8Array;
}

/** Code that waits for bytes: it goes on when they came, or when the file ended. */
export type Walk<T = void> = Generator<undefined, T, undefined>;

/** Boxes, chunks, entries, XML tags and KB of metadata that one file may cost. A PNG of 100 MB has 12,000 chunks. */
const STEPS = 20_000;
const EMPTY = new Uint8Array(0);
export class Reader {
  /** The next byte to look at or pass, counted from the start of the file. It can lie beyond the bytes that came. */
  at = 0;
  ended = false;
  /** The bytes that came and are not handed on. `bytes[0]` is byte `from` of the file, and `size` of them count. */
  bytes: Uint8Array = EMPTY;
  from = 0;
  size = 0;
  /** `bytes` belongs to this walker and not to whoever sent the chunk. */
  own = false;
  wanted = 0;
  #steps = STEPS;

  readonly step = () => this.#spend(1);
  #spend(steps: number) {
    this.#steps -= steps;
    if (this.#steps < 0) throw new Unsure();
  }
  /** Metadata to read. It costs the more, the longer it is. */
  *read(length: number): Walk<Uint8Array> {
    this.#spend(length / 1024);
    return yield* this.look(length);
  }

  /** The next `length` bytes, or fewer at the end of the file. */
  *look(length: number): Walk<Uint8Array> {
    this.wanted = length;
    while (this.at + length > this.from + this.size && !this.ended) yield;
    const start = Math.min(this.at - this.from, this.size);
    return this.bytes.subarray(start, Math.min(start + length, this.size));
  }

  /** Overwrites these ranges, which count from the next byte. Only bytes of the last look can change. */
  wipe(ranges: readonly Range[], fill: number) {
    if (ranges.length === 0) return;
    // A Buffer of Node shares its bytes with a `slice` of it, so this copies.
    if (!this.own) this.bytes = new Uint8Array(this.bytes.subarray(0, this.size));
    this.own = true;
    const start = this.at - this.from;
    for (const [from, to] of ranges) this.bytes.fill(fill, start + from, Math.min(start + to, this.size));
  }
}

/** Runs `start`, which moves `walker` through the file, on the chunks as they come. */
export function streamOf(walker: Reader, start: Walk): PlaceRemover {
  let walk: Walk | null = start;
  /** Runs the walk as far as the bytes go, and hands on what it passed. */
  function run(): Uint8Array {
    try {
      if (walk?.next().done === true) walk = null;
    } catch {
      walk = null;
    }
    const { bytes, from, size } = walker;
    if (walk === null) walker.at = Infinity;
    const ready = Math.min(Math.max(walker.at - from, 0), size);
    if (ready === 0) return EMPTY;
    const kept = bytes.subarray(ready, size);
    walker.from += ready;
    walker.size = 0;
    walker.bytes = EMPTY;
    walker.own = false;
    if (kept.length > 0) keep(kept);
    return bytes.subarray(0, ready);
  }
  /** Adds bytes to those that wait, in a buffer with room for what the walk wants to see. */
  function keep(more: Uint8Array) {
    const size = walker.size + more.length;
    if (!walker.own || size > walker.bytes.length) {
      const room = new Uint8Array(Math.max(size, walker.wanted));
      room.set(walker.bytes.subarray(0, walker.size));
      walker.bytes = room;
      walker.own = true;
    }
    walker.bytes.set(more, walker.size);
    walker.size = size;
  }
  return {
    change(chunk) {
      if (walker.size === 0 && walker.at >= walker.from + chunk.length) {
        walker.from += chunk.length;
        return chunk;
      }
      if (walker.size === 0) {
        walker.bytes = chunk;
        walker.size = chunk.length;
        walker.own = false;
      } else keep(chunk);
      return run();
    },
    end() {
      walker.ended = true;
      return run();
    },
  };
}
