# Ports

A port card shares the ports of a service on one machine, such as a game server. A door opens the ports for one address of a person. This file holds those rules (K-20xx). The `ports` machine plugin is `packages/daemon/src/v3/plugins/ports.ts`.

- **K-2003** A machine gates ports only on Linux with nftables and with a public address. A public address is an address on an interface, or a declared one for a cloud machine whose provider translates the address. The daemon reports its public addresses in its status, for the DNS records of its port cards. Known limits: kitshn cannot see a cloud firewall, such as an Oracle security list or an AWS security group. Daemon v3 does not use the doors helper of kitshn 2 yet (`kitshn doors install`): its `ports` plugin runs `sudo -n nft -f -`. Revisit with the v3 doors helper.
- **K-2005** A public port card has its ports open to every address, with no door: such a card is a public server. Lockdown closes it like a private one (K-1504). Otherwise a door opens the ports for one address until its end: an IPv4 address, or the `/64` of an IPv6 address, because a home gets one `/64` and its devices change address in it. kitshn refuses private, loopback and link-local addresses. Only a person with reach on the card opens a door, and the nftables set ends each door on its own. A door opens an address, so everyone behind the same NAT (a café, mobile CGNAT) reaches the ports while it is open, and the service's own login stays the second wall.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

- **K-2007** The owner reads each port card with its doors and problems (`GET /api/ports`), closes any door, and removes the card. An agent whose circle controls the port machine does the same for that machine's cards, and needs "destroys" to remove a card. Only a direct card reports which ports listen, because the relay's own listener always answers.
- **K-2009** A relayed card goes through a relay machine with `doors`, TCP only. The port machine's tunnel serves `<name>-relay.<zone>` to `tcp://localhost:<port>`, behind an Access application that lets in only the relay machine's service token. The relay runs `cloudflared access tcp` on that port, so its door table gates the listener like a direct port. Rules:
  - kitshn refuses a port that another card holds on the same door machine when either card is relayed, because two listeners cannot share a port and a door of one card would open the other.
  - A new relayed card shows a progress sticker until the relay has held its port for 10 seconds, so the owner sees when players can connect.
  - The owner picks a relay machine near the players and near the data centers of the port machine's tunnel (K-632), because each byte takes that path.
  - Known limit: UDP behind NAT needs another way, such as WireGuard from the relay machine to the port machine. Revisit when a UDP service needs it.
