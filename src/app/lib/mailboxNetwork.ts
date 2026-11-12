import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export function parseMailboxAllowedHosts(value: string | undefined): Set<string> {
    return new Set(
        (value ?? "")
            .split(",")
            .map((host) => host.trim().toLowerCase())
            .filter(Boolean),
    );
}

export function isPublicMailboxAddress(address: string): boolean {
    if (!isIP(address)) return false;
    return ipaddr.process(address).range() === "unicast";
}

export async function resolvePublicMailboxAddresses(host: string): Promise<string[]> {
    return isIP(host)
        ? [host]
        : (await lookup(host, { all: true, verbatim: true })).map(({ address }) => address);
}
