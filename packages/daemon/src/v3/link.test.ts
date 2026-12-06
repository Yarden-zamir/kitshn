import { describe, expect, it } from "vitest";
import { ReachTable, linkTarget } from "./link.ts";
import { C } from "./testkit.ts";

const reachOf = (address: string) => {
  const reach = new ReachTable();
  reach.replace([{ cardId: C("peer"), machineId: "m2", address }]);
  return reach;
};

describe("linkTarget (Path A)", () => {
  it("goes to the bare hostname of the peer, with the path and query of the request", () => {
    expect(linkTarget(reachOf("peer.example.com"), new URL("http://link/peer/api/x?y=1"), "https")).toEqual({
      cardId: "peer",
      target: new URL("https://peer.example.com/api/x?y=1"),
    });
  });

  it("refuses an address that is no bare hostname, and never throws", () => {
    for (const address of [
      "https://evil.example.com",
      "evil.example.com/steal",
      "user@evil.example.com",
      "evil.example.com:8443",
      "evil example.com",
      "[::1",
    ])
      expect(linkTarget(reachOf(address), new URL("http://link/peer/x"), "https"), address).toMatchObject({
        status: 502,
      });
  });
});

describe("linkTarget (Sessions)", () => {
  it("reaches the session path of a session host of the zone, and nothing else", () => {
    const reach = new ReachTable();
    const url = (path: string) => new URL(`http://link${path}`);
    expect(
      linkTarget(reach, url("/kitshn-s-m1.example.com/session?pass=abc"), "https", "example.com"),
    ).toEqual({
      cardId: null,
      target: new URL("https://kitshn-s-m1.example.com/session?pass=abc"),
    });
    for (const [path, zone] of [
      ["/kitshn-s-m1.example.com/session?pass=abc", null],
      ["/kitshn-s-m1.evil.com/session?pass=abc", "example.com"],
      ["/kitshn-s-m1.example.com/other", "example.com"],
      ["/kitshn-s-a.b.example.com/session", "example.com"],
      ["/kitshn-s-M1.example.com/session", "example.com"],
    ] as const)
      expect(linkTarget(reach, url(path), "https", zone), path).toHaveProperty("error");
  });
});
