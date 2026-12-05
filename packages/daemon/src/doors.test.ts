import { describe, expect, it } from "vitest";
import { doorAddress, publicAddresses } from "./doors.ts";

describe("doorAddress (K-2005)", () => {
  it.each([
    ["203.0.113.9", "203.0.113.9"],
    ["2001:DB8:1:2:aaaa::1", "2001:db8:1:2::/64"],
    ["2602:ff16:6:105c::1", "2602:ff16:6:105c::/64"],
    ["10.1.2.3", null],
    ["100.64.0.1", null],
    ["172.31.0.1", null],
    ["192.168.1.1", null],
    ["127.0.0.1", null],
    ["fe80::1", null],
    ["fd00::1", null],
    ["::1", null],
    ["256.1.1.1", null],
    ["1.2.3", null],
    ["::ffff:1.2.3.4", null],
  ])("%s opens %s", (seen, address) => {
    const door = doorAddress(seen);
    expect("error" in door ? null : door.address).toBe(address);
  });
});

describe("publicAddresses (K-2003)", () => {
  it("takes the declared address only when no interface has a public one", () => {
    expect(publicAddresses({}, "203.0.113.9").v4).toBe("203.0.113.9");
    expect(publicAddresses({}, null)).toEqual({ v4: null, v6: null });
  });
});
