// K-701: the OS-user check of the loopback mesh.
import { request } from "node:http";
import { describe, expect, it, onTestFinished } from "vitest";
import { ReachTable } from "./link.ts";
import {
  type ProcNet,
  clientRowUids,
  peerUidProblem,
  procAddress,
  serveMesh,
  uidCheckStatus,
} from "./mesh.ts";

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
/** One row of `/proc/net/tcp[6]`, as the kernel writes it. */
const row = (local: string, remote: string, state: string, uid: number) =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1 0000000000000000 20 4 30 10 -1\n`;

const DAEMON = 1000;
const OTHER = 1001;
/** 127.0.0.1:40000 calls the mesh on 127.0.0.1:4783 (0x12AF). */
const V4_CLIENT = "0100007F:9C40";
const V4_SERVER = "0100007F:12AF";
const V6_LOOPBACK = "00000000000000000000000001000000";
const V6_MAPPED = "0000000000000000FFFF00000100007F";

function proc(
  files: Record<string, string | NodeJS.ErrnoException>,
  platform: NodeJS.Platform = "linux",
): ProcNet {
  return {
    platform,
    littleEndian: true,
    uid: () => DAEMON,
    read: (path) => {
      const file = files[path];
      if (file === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      if (typeof file !== "string") throw file;
      return file;
    },
  };
}

const v4Connection = {
  remoteAddress: "127.0.0.1",
  remotePort: 40_000,
  localAddress: "127.0.0.1",
  localPort: 4783,
};

describe("procAddress", () => {
  it("writes IPv4, IPv6 and IPv4-mapped addresses as /proc/net/tcp[6] does, in the byte order of the CPU", () => {
    expect(procAddress("127.0.0.1", true)).toEqual({ v4: "0100007F", v6: V6_MAPPED });
    expect(procAddress("127.0.0.1", false)).toEqual({
      v4: "7F000001",
      v6: "00000000000000000000FFFF7F000001",
    });
    expect(procAddress("::1", true)).toEqual({ v4: null, v6: V6_LOOPBACK });
    expect(procAddress("::ffff:127.0.0.1", true)).toEqual({ v4: "0100007F", v6: V6_MAPPED });
    expect(procAddress("fe80::1%lo", true)?.v6).toBe("000080FE000000000000000001000000");
    expect(procAddress("not-an-ip", true)).toBeNull();
    expect(procAddress("1:2:3", true)).toBeNull();
  });
});

describe("peerUidProblem (K-701)", () => {
  it("lets the daemon's own OS user through by the client-side row of an IPv4 connection", () => {
    const tcp =
      HEADER + row(V4_SERVER, "00000000:0000", "0A", DAEMON) + row(V4_CLIENT, V4_SERVER, "01", DAEMON);
    expect(peerUidProblem(v4Connection, proc({ "/proc/net/tcp": tcp, "/proc/net/tcp6": HEADER }))).toBeNull();
    // FIN_WAIT1 and FIN_WAIT2 are client states too.
    for (const state of ["04", "05"])
      expect(
        peerUidProblem(
          v4Connection,
          proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, state, DAEMON) }),
        ),
      ).toBeNull();
  });

  it("never takes the daemon's own reversed row for the caller's", () => {
    // The listener's accepted socket: local = the mesh, remote = the caller, owned by the daemon.
    const reversed = row(V4_SERVER, V4_CLIENT, "01", DAEMON);
    expect(peerUidProblem(v4Connection, proc({ "/proc/net/tcp": HEADER + reversed }))).toContain("not in");
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + reversed + row(V4_CLIENT, V4_SERVER, "01", OTHER) }),
      ),
    ).toContain("only the OS user of the daemon");
  });

  it("refuses another OS user, and ignores rows in other states", () => {
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "01", OTHER) }),
      ),
    ).toContain("K-701");
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "06", DAEMON) }),
      ),
    ).toContain("not in");
  });

  it("reads IPv6 and IPv4-mapped clients from /proc/net/tcp6", () => {
    const v6 = { remoteAddress: "::1", remotePort: 40_000, localAddress: "::1", localPort: 4783 };
    const tcp6 = HEADER + row(`${V6_LOOPBACK}:9C40`, `${V6_LOOPBACK}:12AF`, "01", DAEMON);
    expect(peerUidProblem(v6, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": tcp6 }))).toBeNull();
    const otherTcp6 = HEADER + row(`${V6_LOOPBACK}:9C40`, `${V6_LOOPBACK}:12AF`, "01", OTHER);
    expect(peerUidProblem(v6, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": otherTcp6 }))).toContain(
      "K-701",
    );
    // An IPv6 client socket that dialed ::ffff:127.0.0.1 has its row in tcp6; the listener sees plain IPv4.
    const mapped = HEADER + row(`${V6_MAPPED}:9C40`, `${V6_MAPPED}:12AF`, "01", DAEMON);
    expect(
      peerUidProblem(v4Connection, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": mapped })),
    ).toBeNull();
    const dual = { ...v4Connection, remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" };
    expect(
      peerUidProblem(dual, proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "01", DAEMON) })),
    ).toBeNull();
  });

  it("fails closed when Linux gives no table, and checks nothing where the OS has none", () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    expect(peerUidProblem(v4Connection, proc({}))).toContain("cannot read /proc/net/tcp");
    expect(
      peerUidProblem(v4Connection, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": denied })),
    ).toContain("tcp6");
    const v6 = { remoteAddress: "::1", remotePort: 40_000, localAddress: "::1", localPort: 4783 };
    expect(peerUidProblem(v6, proc({ "/proc/net/tcp": HEADER }))).toContain("tcp6");
    // A kernel with IPv6 off has no tcp6, and no IPv6 caller either.
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "01", DAEMON) }),
      ),
    ).toBeNull();
    expect(peerUidProblem({ ...v4Connection, remotePort: undefined }, proc({}))).toContain("no addresses");
    expect(peerUidProblem(v4Connection, proc({}, "darwin"))).toBeNull();
    expect(peerUidProblem(v4Connection, proc({}, "win32"))).toBeNull();
  });

  it("reads only rows with both addresses and a client state", () => {
    const text =
      HEADER + row(V4_CLIENT, V4_SERVER, "01", 7) + row(V4_CLIENT, V4_SERVER, "0A", 8) + "garbage\n";
    expect(clientRowUids(text, V4_CLIENT, V4_SERVER)).toEqual([7]);
    expect(clientRowUids(text, V4_SERVER, V4_CLIENT)).toEqual([]);
  });
});

describe("uidCheckStatus", () => {
  it("is off with the mesh off, enforced on Linux with procfs, and unsupported elsewhere", () => {
    expect(uidCheckStatus(false, proc({ "/proc/net/tcp": HEADER }))).toBe("off");
    expect(uidCheckStatus(true, proc({ "/proc/net/tcp": HEADER }))).toBe("enforced");
    expect(uidCheckStatus(true, proc({}))).toBe("unsupported");
    expect(uidCheckStatus(true, proc({ "/proc/net/tcp": HEADER }, "darwin"))).toBe("unsupported");
  });
});

const get = (port: number, host: string, path = "/") =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const call = request({ host: "127.0.0.1", port, path, headers: { host } }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    call.on("error", reject);
    call.end();
  });

describe("serveMesh with the OS-user check", () => {
  const options = (procNet: ProcNet) => ({
    reach: new ReachTable(() => true),
    token: () => ({ clientId: "id", clientSecret: "secret" }),
    log: () => {},
    scheme: "http" as const,
    procNet,
  });

  it("answers 403 before reading a request when Linux shows the caller as no client of the daemon's user", async () => {
    const mesh = await serveMesh(0, options(proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": HEADER })));
    onTestFinished(() => mesh.stop());
    expect(mesh.uidCheck).toBe("enforced");
    const answer = await get(mesh.port!, "kitshn.localhost");
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("not in /proc/net/tcp");
  });

  it("fails closed when procfs cannot be read, and reports the check as unsupported", async () => {
    const mesh = await serveMesh(0, options(proc({})));
    onTestFinished(() => mesh.stop());
    expect(mesh.uidCheck).toBe("unsupported");
    expect((await get(mesh.port!, "kitshn.localhost")).status).toBe(403);
  });

  it("serves the index where the OS has no table", async () => {
    const mesh = await serveMesh(0, options(proc({}, "darwin")));
    onTestFinished(() => mesh.stop());
    expect(mesh.uidCheck).toBe("unsupported");
    expect(await get(mesh.port!, "kitshn.localhost")).toEqual({ status: 200, body: '{"routes":[]}' });
  });

  it.runIf(process.platform === "linux")(
    "lets this test's own OS user through the real /proc/net/tcp",
    async () => {
      const mesh = await serveMesh(0, {
        reach: new ReachTable(() => true),
        token: () => null,
        log: () => {},
        scheme: "http",
      });
      onTestFinished(() => mesh.stop());
      expect(mesh.uidCheck).toBe("enforced");
      expect((await get(mesh.port!, "kitshn.localhost")).status).toBe(200);
    },
  );
});
