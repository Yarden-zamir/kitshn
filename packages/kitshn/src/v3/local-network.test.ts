import { describe, expect, it } from "vitest";
import { localAddresses, onOwnNetwork } from "./local-network.ts";

describe("localAddresses", () => {
  const at = (address: string, extra = {}) => [
    { address, family: "IPv4", internal: false, netmask: "", mac: "", cidr: null, ...extra },
  ];
  it("names Wi-Fi and Ethernet, and no VPN, container, public or loopback address", () => {
    expect(
      localAddresses({
        lo0: at("127.0.0.1", { internal: true }),
        en0: [...at("192.168.1.20"), ...at("fe80::1", { family: "IPv6" })],
        eth1: at("10.0.0.5"),
        utun4: at("10.8.0.2"),
        docker0: at("172.17.0.1"),
        "vEthernet (WSL)": at("172.20.0.1"),
        tailscale0: at("100.90.1.1"),
        en7: at("203.0.113.4"),
      } as never),
    ).toEqual(["192.168.1.20", "10.0.0.5"]);
  });
});

describe("onOwnNetwork", () => {
  const on = (address: string, netmask = "255.255.255.0") => [
    { address, netmask, family: "IPv4", internal: false, mac: "", cidr: null },
  ];
  const dials = (address: string, interfaces: object) => onOwnNetwork(address, interfaces as never);

  it("takes an address in the same network, by the netmask of the interface", () => {
    expect(dials("192.168.1.77", { en0: on("192.168.1.20") })).toBe(true);
    expect(dials("10.62.79.4", { en0: on("10.62.63.20") })).toBe(false);
    expect(dials("10.62.79.4", { en0: on("10.62.70.20", "255.255.240.0") })).toBe(true);
    // The highest bit of an address must not change the sign of the comparison.
    expect(dials("192.168.255.1", { en0: on("192.168.0.9", "255.255.0.0") })).toBe(true);
  });

  it("takes no address of another private network", () => {
    expect(dials("10.62.63.20", { en0: on("192.168.1.20") })).toBe(false);
    expect(dials("192.168.2.20", { en0: on("192.168.1.20") })).toBe(false);
  });

  it("takes no address that only a VPN covers", () => {
    const interfaces = { en0: on("192.168.1.20"), utun4: on("10.8.0.2", "255.0.0.0") };
    expect(dials("10.62.63.20", interfaces)).toBe(false);
    expect(dials("10.62.63.20", { gpd0: on("10.8.0.2", "255.0.0.0") })).toBe(false);
  });

  it("takes an address that fits one of two interfaces", () => {
    const interfaces = { en0: on("192.168.1.20"), en7: on("10.62.63.9") };
    expect(dials("10.62.63.20", interfaces)).toBe(true);
    expect(dials("172.16.0.4", interfaces)).toBe(false);
  });

  it("takes nothing but a private IPv4 address", () => {
    const interfaces = { en0: on("192.168.1.20", "0.0.0.0"), lo0: on("127.0.0.1", "255.0.0.0") };
    for (const address of ["203.0.113.4", "127.0.0.1", "fe80::1", "", "box.example.com"])
      expect(dials(address, interfaces), address).toBe(false);
  });
});
