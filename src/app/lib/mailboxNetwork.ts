import { lookup } from "node:dns/promises";
import { domainToASCII } from "node:url";
import ipaddr from "ipaddr.js";

const hostnamePattern =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/;
const numericFinalLabel = /^(?:0x[0-9a-f]+|0[0-7]*|[0-9]+)$/i;

export type MailboxProtocol = "IMAP" | "SMTP";

export class MailboxNetworkPolicyError extends Error {
    constructor(readonly category: "host_not_allowed" | "dns_failure") {
        super(category === "host_not_allowed" ? "Mailbox server host is not allowed." : "Mailbox server DNS lookup failed.");
        this.name = "MailboxNetworkPolicyError";
    }
}

export function normalizeMailboxHostname(input: string): string | null {
    if (
        typeof input !== "string" ||
        input.length === 0 ||
        input.length > 1024 ||
        input !== input.trim() ||
        /[\u0000-\u0020\u007f/:@\\?#]/.test(input)
    ) {
        return null;
    }

    const withoutTrailingDot = input.endsWith(".") ? input.slice(0, -1) : input;
    const hostname = domainToASCII(withoutTrailingDot).toLowerCase();
    if (
        !hostname ||
        hostname.length > 253 ||
        hostname.endsWith(".") ||
        !hostnamePattern.test(hostname) ||
        numericFinalLabel.test(hostname.split(".").at(-1) ?? "") ||
        [".localhost", ".local", ".internal"].some((suffix) =>
            hostname === suffix.slice(1) || hostname.endsWith(suffix),
        )
    ) {
        return null;
    }

    return hostname;
}

export function parseMailboxAllowedHosts(value: string | undefined): Set<string> {
    if (value === undefined) return new Set();
    const hosts = value.split(",").map((host) => normalizeMailboxHostname(host.trim()));
    return new Set(hosts.filter((host): host is string => host !== null));
}

export function isMailboxHostAllowed(host: string, allowlist: string | undefined): boolean {
    const normalized = normalizeMailboxHostname(host);
    if (!normalized) return false;
    return allowlist === undefined || parseMailboxAllowedHosts(allowlist).has(normalized);
}

export function isPublicMailboxAddress(address: string): boolean {
    try {
        return ipaddr.parse(address).range() === "unicast";
    } catch {
        return false;
    }
}

export async function resolveMailboxAddresses(host: string): Promise<string[]> {
    const normalized = normalizeMailboxHostname(host);
    if (!normalized) throw new MailboxNetworkPolicyError("host_not_allowed");
    try {
        const addresses = (await lookup(normalized, { all: true, verbatim: true }))
            .map(({ address }) => address);
        if (addresses.length === 0) throw new Error("empty_dns_response");
        return addresses;
    } catch {
        throw new MailboxNetworkPolicyError("dns_failure");
    }
}

export async function resolvePublicMailboxAddresses(host: string): Promise<string[]> {
    const addresses = await resolveMailboxAddresses(host);
    if (addresses.some((address) => !isPublicMailboxAddress(address))) {
        throw new MailboxNetworkPolicyError("host_not_allowed");
    }
    return addresses;
}

export function mailboxPortPolicy(protocol: MailboxProtocol, port: number, secure: boolean): boolean {
    return protocol === "IMAP"
        ? (port === 993 && secure) || (port === 143 && !secure)
        : (port === 465 && secure) || (port === 587 && !secure);
}
