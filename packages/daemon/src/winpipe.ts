// K-621: who serves a named pipe, and who this process is, as Windows account SIDs. Node has no call for either, so
// they go through `bun:ffi` to kernel32 and advapi32. Windows only; nothing loads the DLLs on another platform.
import { FFIType, dlopen, ptr, read } from "bun:ffi";
import { spawnSync } from "node:child_process";
const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;
type Calls = ReturnType<typeof load>;
let calls: Calls | null = null;

function load() {
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.i64,
    },
    GetLastError: { args: [], returns: FFIType.u32 },
    GetNamedPipeServerProcessId: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i64 },
    GetCurrentProcess: { args: [], returns: FFIType.i64 },
    CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
    LocalFree: { args: [FFIType.i64], returns: FFIType.i64 },
  }).symbols;
  const advapi = dlopen("advapi32.dll", {
    OpenProcessToken: { args: [FFIType.i64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    GetTokenInformation: {
      args: [FFIType.i64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    ConvertSidToStringSidW: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
  return { ...kernel, ...advapi };
}

const windows = () => (calls ??= load());

/** A UTF-16 string that Windows allocated, up to its terminating zero. */
function readWide(address: bigint): string {
  const base = Number(address);
  let text = "";
  for (let offset = 0; offset < 2048; offset += 2) {
    const unit = read.u16(base as never, offset);
    if (unit === 0) break;
    text += String.fromCharCode(unit);
  }
  return text;
}

/** The account SID of a process handle, such as `S-1-5-21-…-1000`, or null when Windows does not give it. */
function sidOf(process: bigint): string | null {
  const w = windows();
  const token = new BigInt64Array(1);
  if (!w.OpenProcessToken(process, TOKEN_QUERY, ptr(token))) return null;
  try {
    const buffer = new Uint8Array(512);
    const size = new Uint32Array(1);
    if (!w.GetTokenInformation(token[0]!, TOKEN_USER, ptr(buffer), buffer.length, ptr(size))) return null;
    // TOKEN_USER starts with the pointer to the SID, inside the same buffer.
    const sid = new DataView(buffer.buffer).getBigInt64(0, true);
    const text = new BigInt64Array(1);
    if (!w.ConvertSidToStringSidW(sid, ptr(text))) return null;
    try {
      return readWide(text[0]!);
    } finally {
      w.LocalFree(text[0]!);
    }
  } finally {
    w.CloseHandle(token[0]!);
  }
}

/** K-623: the account SID of this process. */
export const ownSid = (): string | null => sidOf(windows().GetCurrentProcess());

/**
 * K-623: Windows ignores file modes, so only the user and SYSTEM get the folder and what comes into it, with no
 * inherited access. SIDs, not names: SYSTEM has another name in some languages, and a bare user name can match a domain
 * account.
 */
export function onlyForThisUser(folder: string): void {
  const sid = ownSid();
  if (sid === null) throw new Error("kitshn cannot read the SID of this Windows account (K-623).");
  const grant = spawnSync(
    "icacls",
    [folder, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
    { encoding: "utf8", windowsHide: true },
  );
  if (grant.status !== 0)
    throw new Error(`icacls could not protect ${folder}: ${grant.stdout}${grant.stderr}`);
}
