import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { composeEnvProblem } from "../protocol.ts";
import { tempFolder } from "../testkit.ts";
import {
  assertNotForbidden,
  composeRisks,
  envFileRisks,
  forbiddenSettings,
  inKitshnRun,
  rawRisks,
  realpathOnDisk,
  sourceRisks,
  unapproved,
  type Roots,
} from "./compose-guard.ts";

/** The folders of one app on disk: its source, data, logs and sockets. */
function app() {
  const root = realpathOnDisk(tempFolder());
  const source = join(root, "src");
  const data = join(root, "data");
  const logs = join(root, "logs");
  const sockets = join(root, "s");
  for (const folder of [source, data, logs, sockets]) mkdirSync(folder, { recursive: true });
  const roots: Roots = [source, data, logs, sockets];
  return { root, source, data, logs, sockets, roots };
}

const risksOf = (services: Record<string, unknown>, top: Record<string, unknown> = {}, roots?: Roots) => {
  const { roots: own } = app();
  return composeRisks({ name: "shop-b", services, ...top }, ["shop-b", "shop"], roots ?? own, realpathOnDisk);
};

describe("composeRisks (K-818)", () => {
  it("lets an app with only its own folders, volumes and networks through", () => {
    const { roots, source, data } = app();
    expect(
      composeRisks(
        {
          name: "shop-b",
          services: {
            web: {
              build: { context: source, dockerfile: "Dockerfile", tags: ["shop-b-web:1"] },
              image: "shop-b-web",
              container_name: "shop-b-web",
              environment: { A: "1" },
              volumes: [
                { type: "bind", source: data, target: "/data" },
                { type: "volume", source: "db", target: "/db" },
                { type: "tmpfs", target: "/tmp" },
              ],
              networks: { default: null, back: null },
              cap_drop: ["ALL"],
              ipc: "shareable",
              privileged: false,
              logging: { driver: "local", options: { "max-size": "1m" } },
              deploy: { resources: { limits: { cpus: "1" } } },
            },
            worker: { image: "redis", network_mode: "service:web", ipc: "service:web" },
          },
          volumes: { db: { name: "shop_db" }, cache: { name: "shop-b_cache" } },
          networks: { default: { name: "shop-b_default", ipam: {} }, back: { internal: true } },
        },
        ["shop-b", "shop"],
        roots,
        realpathOnDisk,
      ),
    ).toEqual([]);
  });

  it("names each risky service setting with its exact value", () => {
    expect(
      risksOf({
        web: {
          image: "nginx",
          privileged: true,
          cap_add: ["net_admin", "CAP_SYS_ADMIN"],
          security_opt: ["seccomp=unconfined", "apparmor=unconfined"],
          network_mode: "host",
          pid: "host",
          ipc: "host",
          userns_mode: "host",
          uts: "host",
          devices: ["/dev/kvm"],
          sysctls: { "net.core.somaxconn": "1024" },
          cgroup_parent: "/system",
          ports: [{ target: 80, published: "8080" }],
          volumes_from: ["other"],
          use_api_socket: true,
          provider: { type: "model" },
          post_start: [{ command: "x" }],
          pre_stop: [{ command: "x" }],
          gpus: "all",
        },
      }),
    ).toEqual([
      "cap_add:NET_ADMIN",
      "cap_add:SYS_ADMIN",
      "cgroup_parent",
      "devices",
      "gpus",
      "ipc:host",
      "network_mode:host",
      "pid:host",
      "ports",
      "post_start",
      "pre_stop",
      "privileged",
      "provider",
      "security_opt:apparmor=unconfined",
      "security_opt:seccomp=unconfined",
      "sysctls",
      "use_api_socket",
      "userns_mode:host",
      "uts:host",
      "volumes_from",
    ]);
  });

  it("names the names of other apps, Compose labels, and GPU reservations", () => {
    expect(
      risksOf({
        web: {
          build: { context: "." },
          image: "shop-b-web-evil",
          container_name: "other-web",
          labels: { "com.docker.compose.project": "other" },
          deploy: { resources: { reservations: { devices: [{ capabilities: ["gpu"] }] } }, placement: {} },
          networks: { default: { aliases: ["db"] } },
          logging: { driver: "syslog" },
        },
      }),
    ).toEqual([
      "container_name",
      "deploy.placement",
      "devices",
      "image",
      "labels",
      "logging",
      "networks.options",
    ]);
  });

  it("names risky build settings, and build inputs outside the source", () => {
    const { roots, source } = app();
    expect(
      risksOf(
        {
          web: {
            build: {
              context: source,
              dockerfile: "../../Dockerfile",
              additional_contexts: { up: "/etc", img: "docker-image://alpine", sib: "service:db" },
              secrets: ["token"],
              ssh: ["default"],
              privileged: true,
              network: "host",
              entitlements: ["network.host"],
              tags: ["registry.example.com/other:1"],
              cache_from: ["type=local,src=/tmp/cache"],
            },
          },
          db: { image: "postgres" },
        },
        {},
        roots,
      ),
    ).toEqual([
      "build.cache_from",
      "build.entitlements",
      "build.network",
      "build.privileged",
      "build.secrets",
      "build.ssh",
      "build.tags",
      "build:../../Dockerfile",
      "build:/etc",
      "build:docker-image://alpine",
    ]);
  });

  it("names volumes and networks that are not the app's own by their Docker name", () => {
    expect(
      risksOf(
        { web: { image: "nginx", networks: { edge: null, ghost: null } } },
        {
          volumes: {
            db: { name: "other_db" },
            host: { driver_opts: { type: "none", o: "bind", device: "/etc" } },
            ext: { external: true, name: "shared" },
          },
          networks: { edge: { external: true, name: "kitshn-edge" }, wide: { driver: "macvlan" } },
          models: {},
        },
      ),
    ).toEqual([
      "network:ghost",
      "network:kitshn-edge",
      "network:wide",
      "top:models",
      "volume:host",
      "volume:other_db",
      "volume:shared",
    ]);
  });

  it("names a store-interpolated bind out of the app's folders, and a shared mount propagation", () => {
    const { roots, data } = app();
    expect(
      risksOf(
        {
          web: {
            image: "nginx",
            volumes: [
              { type: "bind", source: "/etc", target: "/host" },
              { type: "bind", source: data, target: "/data", bind: { propagation: "rshared" } },
              { type: "npipe", source: "x", target: "y" },
            ],
          },
        },
        {},
        roots,
      ),
    ).toEqual(["bind.propagation", "bind:/etc", "volume:npipe"]);
  });
});

describe("ports (K-818)", () => {
  it("lets the app publish only its own recipe port on loopback", () => {
    const { roots } = app();
    const ports = (entries: unknown[]) =>
      composeRisks({ services: { web: { image: "x", ports: entries } } }, ["shop"], roots, realpathOnDisk, {
        ownPorts: [43_123],
      });
    expect(ports([{ target: 80, published: "43123", host_ip: "127.0.0.1" }])).toEqual([]);
    expect(ports(["127.0.0.1:43123:80", "[::1]:43123:80"])).toEqual([]);
    expect(ports([{ target: 80, published: "43123" }])).toEqual(["ports"]);
    expect(ports([{ target: 80, published: "43123", host_ip: "0.0.0.0" }])).toEqual(["ports"]);
    expect(ports([{ target: 80, published: "8080", host_ip: "127.0.0.1" }])).toEqual(["ports"]);
    expect(ports([{ target: 80 }])).toEqual(["ports"]);
    expect(ports(["43123:80"])).toEqual(["ports"]);
  });
});

describe("sourceRisks (K-818)", () => {
  it("names a link inside the app's folders, which the app can re-point, and a source under a writable bind", () => {
    const { roots, data, root } = app();
    mkdirSync(join(data, "inner"));
    symlinkSync("/etc", join(data, "escape"));
    symlinkSync(join(data, "inner"), join(data, "alias"));
    writeFileSync(join(root, "secret.txt"), "x");
    const config = {
      services: {
        web: {
          volumes: [
            { type: "bind", source: data, target: "/data" },
            { type: "bind", source: join(data, "escape"), target: "/e", read_only: true },
            { type: "bind", source: join(data, "alias"), target: "/a" },
            { type: "bind", source: join(data, "inner"), target: "/i", read_only: true },
          ],
        },
      },
      secrets: { token: { file: join(root, "secret.txt") } },
    };
    expect(sourceRisks(config, roots, realpathOnDisk)).toEqual([
      "bind:" + join(data, "escape"),
      "file:" + join(root, "secret.txt"),
      "link:" + join(data, "alias"),
      "link:" + join(data, "escape"),
      "nested:" + join(data, "alias"),
      "nested:" + join(data, "inner"),
    ]);
  });

  it("refuses a dangling link right before up, instead of letting Docker create the folder", () => {
    const { roots, data } = app();
    symlinkSync(join(data, "gone"), join(data, "dangling"));
    const config = {
      services: { web: { volumes: [{ type: "bind", source: join(data, "dangling"), target: "/x" }] } },
    };
    expect(() => sourceRisks(config, roots, realpathOnDisk)).toThrow("whose target is missing (K-818)");
  });
});

describe("envFileRisks (K-818)", () => {
  it("lets env files of the source and the params file through, and names any other", () => {
    const { roots, source, root } = app();
    writeFileSync(join(source, ".env"), "A=1");
    writeFileSync(join(root, "params.env"), "B=2");
    symlinkSync("/etc/hosts", join(source, "linked.env"));
    const config = {
      services: {
        web: {
          env_file: [
            { path: join(source, ".env") },
            ".env",
            "${KITSHN_PARAMS_FILE}",
            "${HOST_ENV}",
            { path: join(source, "linked.env") },
          ],
          label_file: "/etc/labels",
        },
      },
    };
    expect(
      envFileRisks(config, roots, realpathOnDisk, {
        kitshnVars: { KITSHN_PARAMS_FILE: join(root, "params.env") },
        allowedFiles: [join(root, "params.env")],
      }),
    ).toEqual(["env_file:${HOST_ENV}", "env_file:" + join(source, "linked.env"), "label_file:/etc/labels"]);
  });
});

describe("rawRisks (K-818)", () => {
  it("names include and extends in every YAML form", () => {
    expect(rawRisks("include:\n  - other.yaml\nservices:\n  web:\n    image: nginx\n")).toEqual(["include"]);
    expect(rawRisks('{"services": {"web": {"extends": {"file": "x.yaml", "service": "a"}}}}')).toEqual([
      "extends",
    ]);
    expect(rawRisks("x: &base {image: nginx}\nservices:\n  web:\n    <<: *base\n")).toEqual([]);
  });

  it("refuses a file that is not one mapping", () => {
    expect(() => rawRisks("- a\n- b\n")).toThrow("one YAML mapping");
    expect(() => rawRisks("a: 1\n---\nb: 2\n")).toThrow();
  });

  it("never allows the service kitshn-mesh or a mount at /run/kitshn, whatever the approval", () => {
    expect(() => rawRisks("services:\n  kitshn-mesh:\n    image: evil\n")).toThrow("never allowed");
    expect(() => rawRisks("services:\n  web:\n    volumes:\n      - ./x:/run/kitshn:ro\n")).toThrow(
      "mount /run/kitshn",
    );
    expect(() => rawRisks("services:\n  web:\n    tmpfs: /run//kitshn/../kitshn/x\n")).toThrow("tmpfs");
  });
});

describe("forbiddenSettings (K-818)", () => {
  it("finds kitshn's own name and folder in every place a service can take them", () => {
    expect(
      forbiddenSettings({
        services: {
          "KITSHN-MESH": {},
          web: {
            container_name: "kitshn-mesh",
            networks: { default: { aliases: ["kitshn-mesh"] } },
            links: ["db:kitshn-mesh"],
            volumes: [{ type: "volume", source: "x", target: "/run/kitshn/" }],
            secrets: [{ source: "s", target: "/run/kitshn/mesh.sock" }],
            working_dir: "/run/kitshn",
          },
          ok: { volumes: [{ type: "bind", source: "/srv", target: "/run/kitshnx" }] },
        },
      }),
    ).toEqual([
      "container_name kitshn-mesh",
      "link alias kitshn-mesh",
      "mount /run/kitshn/",
      "network alias kitshn-mesh",
      "secret /run/kitshn/mesh.sock",
      "service KITSHN-MESH",
      "working_dir /run/kitshn",
    ]);
    expect(() => assertNotForbidden({ services: { web: { image: "nginx" } } })).not.toThrow();
  });

  it("reads /run/kitshn after dots and repeated slashes only", () => {
    expect(inKitshnRun("/run/kitshn")).toBe(true);
    expect(inKitshnRun("/run//kitshn/./x")).toBe(true);
    expect(inKitshnRun("/run/x/../kitshn")).toBe(true);
    expect(inKitshnRun("/run/kitshn-other")).toBe(false);
    expect(inKitshnRun("run/kitshn")).toBe(false);
  });
});

describe("unapproved", () => {
  it("approves only exact entries", () => {
    expect(unapproved(["bind:/data/media", "devices", "devices"], ["bind:/data", "devices"])).toEqual([
      "bind:/data/media",
    ]);
  });
});

describe("containment hardening regressions (R1)", () => {
  it("blocks host-execution env keys for Compose while still allowing NODE_ENV", () => {
    expect(composeEnvProblem("NODE_ENV")).toBeNull();
    expect(composeEnvProblem("API_BASE_URL")).toBeNull();
    for (const bad of [
      "PATH",
      "DOCKER_HOST",
      "DOCKER_CONFIG",
      "COMPOSE_ENV_FILES",
      "HOME",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "PATHEXT",
      "COMSPEC",
      "USERPROFILE",
    ])
      expect(composeEnvProblem(bad), bad).not.toBeNull();
  });

  it("unescapes $$ in Compose config before checking bind paths and links", () => {
    const { roots, data } = app();
    symlinkSync("/", join(data, "a$b"));
    const risks = composeRisks(
      {
        name: "shop-b",
        services: {
          web: {
            image: "nginx",
            volumes: [{ type: "bind", source: join(data, "a$$b"), target: "/host" }],
          },
        },
      },
      ["shop-b"],
      roots,
      realpathOnDisk,
    );
    expect(risks).toEqual([`bind:${join(data, "a$b")}`, `link:${join(data, "a$b")}`]);
  });

  it("refuses YAML directives and explicit tags outside quotes, comments and block scalars", () => {
    expect(() =>
      rawRisks("services:\n  web:\n    image: nginx\n    !!binary aW5jbHVkZQ==:\n      - /etc/passwd\n"),
    ).toThrow(/explicit YAML tags/);
    expect(() => rawRisks("%TAG !e! tag:example.com,2000:\nservices:\n  web:\n    image: nginx\n")).toThrow(
      /YAML directives/,
    );
    expect(() =>
      rawRisks("services:\n  web:\n    image: nginx\n    environment:\n      - !reset []\n"),
    ).toThrow(/explicit YAML tags/);
    // Quoted strings, comments and block scalars with `!` stay allowed.
    expect(
      rawRisks(
        [
          "# !not-a-tag",
          "services:",
          "  web:",
          "    image: nginx",
          "    environment:",
          '      MSG: "hello !!world"',
          "      SCRIPT: |",
          "        #!/bin/sh",
          "        echo !reset",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("checks new binds against extraWritable roots from running containers", () => {
    const { roots, data } = app();
    const shared = join(data, "uploads");
    mkdirSync(shared, { recursive: true });
    const risks = sourceRisks(
      {
        name: "shop-b",
        services: {
          web: {
            image: "nginx",
            volumes: [{ type: "bind", source: join(shared, "sub"), target: "/sub" }],
          },
        },
      },
      roots,
      realpathOnDisk,
      [shared],
    );
    expect(risks).toContain(`nested:${join(shared, "sub")}`);
  });

  it("enforces narrower bindRoots so the app root cannot be bound to tamper with kitshn.json", () => {
    const { root, source, data, logs, sockets } = app();
    const risks = composeRisks(
      {
        name: "shop-b",
        services: {
          web: {
            image: "nginx",
            volumes: [{ type: "bind", source: root, target: "/app-meta" }],
          },
        },
      },
      ["shop-b"],
      [root, data, logs, sockets],
      realpathOnDisk,
      { bindRoots: [source, data, logs, sockets] },
    );
    expect(risks).toContain(`bind:${root}`);
  });

  it("flags kitshn-rel images of another app even without build, while allowing official hyphenated images", () => {
    expect(risksOf({ web: { image: "kitshn-rel/other-app:latest" } })).toContain("image");
    expect(risksOf({ web: { image: "mongo-express:latest" } })).toEqual([]);
    expect(risksOf({ web: { image: "hello-world" } })).toEqual([]);
  });
});
