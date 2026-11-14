import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

const hostnamePattern =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*\.?$/;

export function parseMailboxAllowedHosts(value: string | undefined): Set<string> {
    const hosts = (value ?? "")
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host && !host.includes("*"))
        .filter((host) => isIP(host) !== 0 || hostnamePattern.test(host));
    return new Set(hosts);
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
