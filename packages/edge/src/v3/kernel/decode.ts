import { OpFailure } from "./op.ts";

/** What `decode` answers. An input that it refuses fails the op as `invalid`, with the text of the schema. */
export function decodeOr<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    throw new OpFailure("invalid", error instanceof Error ? error.message : String(error));
  }
}
