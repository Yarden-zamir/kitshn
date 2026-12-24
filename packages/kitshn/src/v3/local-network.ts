// Which local addresses count for the direct route of a Session (#930). One rule for both sides: a machine names only
// its addresses on a real interface, and a caller dials only an address in the network of one of its own.
import { networkInterfaces } from "node:os";

/** Interfaces of a VPN, a container or a virtual machine: a caller on the same Wi-Fi reaches none of them. */
const VIRTUAL =
  /^(utun|tun|tap|ppp|ipsec|gpd|wg|tailscale|zt|docker|br-|bridge|veth|virbr|vmnet|vmenet|vboxnet|cni|flannel|awdl|llw|ap\d)|vEthernet|VPN|WSL|VMware|VirtualBox/i;
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

const real = (interfaces = networkInterfaces()) =>
  Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter(({ family, internal, address }) => family === "IPv4" && !internal && PRIVATE.test(address));

/** The addresses of this computer on its Wi-Fi and Ethernet. */
export const localAddresses = (interfaces?: ReturnType<typeof networkInterfaces>): string[] =>
  real(interfaces)
    .map(({ address }) => address)
    .slice(0, 3);

const bits = (address: string) => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);

/**
 * Whether `address` lies in the network of a real interface of this computer. The same public address does not prove
 * that: behind a company VPN or in another Wi-Fi of the building, a private address can belong to a stranger's machine.
 */
export const onOwnNetwork = (address: string, interfaces?: ReturnType<typeof networkInterfaces>): boolean =>
  PRIVATE.test(address) &&
  real(interfaces).some(
    ({ address: own, netmask }) => (bits(own) & bits(netmask)) === (bits(address) & bits(netmask)),
  );
