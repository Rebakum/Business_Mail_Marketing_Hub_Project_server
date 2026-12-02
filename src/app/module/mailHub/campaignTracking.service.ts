import { createHash, createHmac, randomUUID } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";

const TRACKING_KEY_PURPOSE = "resurpass:campaign-tracking:v1";
const EARLY_SEND_EVENT_WINDOW_MS = 10_000;
const MAX_USER_AGENT_LENGTH = 256;
const TRACKING_ALLOWED_TAGS = [
    "p", "br", "strong", "em", "u", "ul", "ol", "li", "blockquote",
    "a", "img", "h1", "h2", "h3", "hr", "html", "head", "body",
];
const TRACKING_ALLOWED_ATTRIBUTES = {
    a: ["href", "rel"],
    img: ["src", "alt", "width", "height"],
};
const TRACKING_ALLOWED_SCHEMES = ["http", "https", "mailto", "tel"];

export type CampaignTrackingEventType = "OPEN" | "CLICK";

export interface CampaignTrackingRecipient {
    id: string;
    campaignId: string;
    organizationId: string;
    sentAt: Date | null;
}

interface TrackingEventInput {
    organizationId: string;
    campaignId: string;
    recipientId: string;
    tokenHash: string;
    type: CampaignTrackingEventType;
    linkRef: string | null;
    occurredAt: Date;
    isSuspectedBot: boolean;
    userAgent: string | null;
}

export interface CampaignTrackingStore {
    ensureRecipientTokenHash(
        organizationId: string,
        campaignId: string,
        recipientId: string,
        tokenHash: string,
    ): Promise<boolean>;
    upsertCampaignLink(
        organizationId: string,
        campaignId: string,
        originalUrl: string,
        urlHash: string,
    ): Promise<{ organizationId: string; campaignId: string; linkRef: string; originalUrl?: string }>;
    updateCampaignLinkOriginalUrl?(
        organizationId: string,
        campaignId: string,
        linkRef: string,
        expectedOriginalUrl: string,
        originalUrl: string,
    ): Promise<string>;
    findRecipientByTokenHash(tokenHash: string): Promise<CampaignTrackingRecipient | null>;
    findCampaignLink(
        organizationId: string,
        campaignId: string,
        linkRef: string,
    ): Promise<{ organizationId: string; campaignId: string; originalUrl: string } | null>;
    recordEvent(input: TrackingEventInput): Promise<void>;
}

export interface CampaignTrackingPreparationStore {
    ensureRecipientTokenHash(
        organizationId: string,
        campaignId: string,
        recipientId: string,
        tokenHash: string,
    ): Promise<boolean>;
    upsertCampaignLink(
        organizationId: string,
        campaignId: string,
        originalUrl: string,
        urlHash: string,
    ): Promise<{ organizationId: string; campaignId: string; linkRef: string; originalUrl?: string }>;
    updateCampaignLinkOriginalUrl?(
        organizationId: string,
        campaignId: string,
        linkRef: string,
        expectedOriginalUrl: string,
        originalUrl: string,
    ): Promise<string>;
}

export interface PrepareCampaignEmailInput {
    organizationId: string;
    campaignId: string;
    campaignName?: string;
    recipientId: string;
    html: string;
    unsubscribeUrls: string[];
    trackingOrigin: string;
}

interface TrackingService {
    prepareEmail(
        input: PrepareCampaignEmailInput,
        preparationStore?: CampaignTrackingPreparationStore,
    ): Promise<{ html: string }>;
    resolveRecipient(token: string): Promise<{
        recipient: CampaignTrackingRecipient;
        tokenHash: string;
    } | null>;
    resolveClick(token: string, linkRef: string): Promise<{
        recipient: CampaignTrackingRecipient;
        tokenHash: string;
        destination: string;
    } | null>;
    recordEvent(input: {
        token: string;
        tokenHash: string;
        recipient: CampaignTrackingRecipient;
        type: CampaignTrackingEventType;
        linkRef?: string;
        userAgent: string | undefined;
    }): Promise<void>;
}

function isTrackingTokenSecret(secretHex: string | undefined): secretHex is string {
    return typeof secretHex === "string" && /^[0-9a-f]{64}$/i.test(secretHex);
}

export function deriveCampaignTrackingToken(
    organizationId: string,
    recipientId: string,
    secretHex: string,
): string {
    if (!isTrackingTokenSecret(secretHex)) {
        throw new Error("Campaign tracking key is unavailable.");
    }
    const derivedKey = createHmac("sha256", Buffer.from(secretHex, "hex"))
        .update(TRACKING_KEY_PURPOSE, "utf8")
        .digest();
    return createHmac("sha256", derivedKey)
        .update(organizationId, "utf8")
        .update("\0", "utf8")
        .update(recipientId, "utf8")
        .digest("base64url");
}

export function hashCampaignTrackingToken(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isSuspectedCampaignTrackingBot(
    userAgent: string | undefined,
    sentAt: Date | null,
    occurredAt: Date,
    eventType?: "OPEN" | "CLICK",
): boolean {
    const agent = userAgent?.toLowerCase() ?? "";
    const isGoogleImageProxy = /googleimageproxy/i.test(agent);
    if (
        /(bot|crawler|spider|scanner|proofpoint|mimecast|barracuda|microsoft office|safelinks|urlscan|security)/i.test(agent) ||
        (isGoogleImageProxy && eventType !== "OPEN")
    ) {
        return true;
    }
    if (isGoogleImageProxy && eventType === "OPEN") return false;
    return sentAt === null ||
        (occurredAt.getTime() >= sentAt.getTime() &&
            occurredAt.getTime() - sentAt.getTime() <= EARLY_SEND_EVENT_WINDOW_MS);
}

function normalizedHttpUrl(value: string): string | null {
    try {
        const url = new URL(value);
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        return url.toString();
    } catch {
        return null;
    }
}

function hasCampaignUtmParameter(value: string): boolean {
    try {
        const url = new URL(value);
        let found = false;
        url.searchParams.forEach((_value, key) => {
            if (/^utm_/i.test(key)) found = true;
        });
        return found;
    } catch {
        return false;
    }
}

function campaignUtmSlug(name: string | undefined, campaignId: string): string {
    const slug = (name ?? "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60)
        .replace(/-+$/g, "");
    return slug || campaignId.slice(0, 8).toLowerCase();
}

function campaignUtmUrl(
    originalUrl: string,
    campaignId: string,
    campaignName: string | undefined,
    linkRef: string,
): string {
    try {
        const url = new URL(originalUrl);
        if (
            (url.protocol !== "http:" && url.protocol !== "https:") ||
            hasCampaignUtmParameter(originalUrl)
        ) return originalUrl;
        url.searchParams.set("utm_source", "resurpass");
        url.searchParams.set("utm_medium", "email");
        url.searchParams.set("utm_campaign", campaignUtmSlug(campaignName, campaignId));
        url.searchParams.set("utm_content", linkRef);
        return url.toString();
    } catch {
        return originalUrl;
    }
}

function buildSanitizerOptions(
    transformAnchor?: (tagName: string, attribs: Record<string, string>) => {
        tagName: string;
        attribs: Record<string, string>;
    },
    exclusiveFilter?: sanitizeHtml.IOptions["exclusiveFilter"],
): sanitizeHtml.IOptions {
    return {
        allowedTags: TRACKING_ALLOWED_TAGS,
        allowedAttributes: TRACKING_ALLOWED_ATTRIBUTES,
        allowedSchemes: TRACKING_ALLOWED_SCHEMES,
        allowedSchemesByTag: {
            a: TRACKING_ALLOWED_SCHEMES,
            img: ["https"],
        },
        transformTags: transformAnchor ? { a: transformAnchor } : undefined,
        exclusiveFilter,
    };
}

function trackingUrl(origin: string, path: string): string {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
        throw new Error("Campaign tracking origin is invalid.");
    }
    return new URL(path, parsedOrigin.origin).toString();
}

function insertPixelAtHtmlEnd(html: string, pixelHtml: string): string {
    const closingBodyIndex = html.toLowerCase().lastIndexOf("</body>");
    if (closingBodyIndex === -1) return `${html}${pixelHtml}`;
    return `${html.slice(0, closingBodyIndex)}${pixelHtml}${html.slice(closingBodyIndex)}`;
}

function isOpenTrackingPixelUrl(value: string | undefined, trackingOrigin: string): boolean {
    if (!value) return false;
    try {
        const pixelUrl = new URL(value);
        const expectedOrigin = new URL(trackingOrigin);
        return pixelUrl.protocol === "https:" &&
            pixelUrl.origin === expectedOrigin.origin &&
            /^\/api\/v1\/mail-hub\/t\/o\/[A-Za-z0-9_-]{43}$/.test(pixelUrl.pathname) &&
            !pixelUrl.username &&
            !pixelUrl.password &&
            !pixelUrl.search &&
            !pixelUrl.hash;
    } catch {
        return false;
    }
}

type CampaignTrackingPreparationClient = Pick<
    typeof prisma,
    "campaignRecipient" | "campaignTrackedLink"
>;

export function createCampaignTrackingPreparationStore(
    client: CampaignTrackingPreparationClient,
): CampaignTrackingPreparationStore {
    return {
        async ensureRecipientTokenHash(organizationId, campaignId, recipientId, tokenHash) {
            await client.campaignRecipient.updateMany({
                where: {
                    id: recipientId,
                    campaignId,
                    campaign: { organizationId },
                    trackingTokenHash: null,
                },
                data: { trackingTokenHash: tokenHash },
            });
            const recipient = await client.campaignRecipient.findFirst({
                where: {
                    id: recipientId,
                    campaignId,
                    campaign: { organizationId },
                    trackingTokenHash: tokenHash,
                },
                select: { id: true },
            });
            return recipient !== null;
        },
        async upsertCampaignLink(organizationId, campaignId, originalUrl, urlHash) {
            return client.campaignTrackedLink.upsert({
                where: { campaignId_urlHash: { campaignId, urlHash } },
                create: {
                    organizationId,
                    campaignId,
                    linkRef: randomUUID(),
                    originalUrl,
                    urlHash,
                },
                update: {},
                select: { organizationId: true, campaignId: true, linkRef: true, originalUrl: true },
            });
        },
        async updateCampaignLinkOriginalUrl(
            organizationId,
            campaignId,
            linkRef,
            expectedOriginalUrl,
            originalUrl,
        ) {
            await client.campaignTrackedLink.updateMany({
                where: {
                    organizationId,
                    campaignId,
                    linkRef,
                    originalUrl: expectedOriginalUrl,
                },
                data: { originalUrl },
            });
            const link = await client.campaignTrackedLink.findFirst({
                where: { organizationId, campaignId, linkRef },
                select: { originalUrl: true },
            });
            if (!link) throw new Error("Campaign tracked link could not be retrieved.");
            return link.originalUrl;
        },
    };
}

const prismaCampaignTrackingStore: CampaignTrackingStore = {
    ...createCampaignTrackingPreparationStore(prisma),
    async findRecipientByTokenHash(tokenHash) {
        const recipient = await prisma.campaignRecipient.findFirst({
            where: {
                trackingTokenHash: tokenHash,
                campaign: { organization: { isDeleted: false } },
            },
            select: {
                id: true,
                campaignId: true,
                sentAt: true,
                campaign: { select: { organizationId: true } },
            },
        });
        if (!recipient) return null;
        return {
            id: recipient.id,
            campaignId: recipient.campaignId,
            organizationId: recipient.campaign.organizationId,
            sentAt: recipient.sentAt,
        };
    },
    async findCampaignLink(organizationId, campaignId, linkRef) {
        const link = await prisma.campaignTrackedLink.findFirst({
            where: {
                organizationId,
                campaignId,
                linkRef,
                campaign: { organizationId },
            },
            select: { organizationId: true, campaignId: true, originalUrl: true },
        });
        return link;
    },
    async recordEvent(input) {
        await prisma.$transaction(async (transaction) => {
            const recipient = await transaction.campaignRecipient.findFirst({
                where: {
                    id: input.recipientId,
                    campaignId: input.campaignId,
                    campaign: { organizationId: input.organizationId },
                    trackingTokenHash: input.tokenHash,
                },
                select: { id: true },
            });
            if (!recipient) return;
            if (input.type === "CLICK") {
                const link = await transaction.campaignTrackedLink.findFirst({
                    where: {
                        organizationId: input.organizationId,
                        campaignId: input.campaignId,
                        linkRef: input.linkRef ?? "",
                        campaign: { organizationId: input.organizationId },
                    },
                    select: { id: true },
                });
                if (!link) return;
            }
            await transaction.campaignTrackingEvent.create({
                data: {
                    organizationId: input.organizationId,
                    campaignId: input.campaignId,
                    recipientId: input.recipientId,
                    type: input.type,
                    linkRef: input.linkRef,
                    occurredAt: input.occurredAt,
                    isSuspectedBot: input.isSuspectedBot,
                    userAgent: input.userAgent,
                },
            });
            if (input.type === "OPEN") {
                await transaction.campaignRecipient.updateMany({
                    where: {
                        id: input.recipientId,
                        campaignId: input.campaignId,
                        campaign: { organizationId: input.organizationId },
                        trackingTokenHash: input.tokenHash,
                        openedAt: null,
                    },
                    data: { openedAt: input.occurredAt },
                });
            }
        });
    },
};

export function createCampaignTrackingService(
    store: CampaignTrackingStore = prismaCampaignTrackingStore,
    secretProvider: () => string | undefined = () => envVars.MAILHUB_UNSUBSCRIBE_TOKEN_KEY,
    now: () => number = Date.now,
): TrackingService {
    async function resolveRecipient(token: string) {
        if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
        const tokenHash = hashCampaignTrackingToken(token);
        const recipient = await store.findRecipientByTokenHash(tokenHash);
        return recipient ? { recipient, tokenHash } : null;
    }

    return {
        async prepareEmail(input, preparationStore = store) {
            let failureCode: CampaignTrackingPreparationFailureCode = "token_generation_failed";
            try {
                const token = deriveCampaignTrackingToken(
                    input.organizationId,
                    input.recipientId,
                    secretProvider() ?? "",
                );
                const tokenHash = hashCampaignTrackingToken(token);
                failureCode = "recipient_token_persistence_failed";
                if (!await preparationStore.ensureRecipientTokenHash(
                    input.organizationId,
                    input.campaignId,
                    input.recipientId,
                    tokenHash,
                )) {
                    throw new Error("Campaign tracking token could not be persisted.");
                }

                const excludedUrls = new Set(
                    input.unsubscribeUrls
                        .map((url) => {
                            try {
                                return new URL(url).toString();
                            } catch {
                                return null;
                            }
                        })
                        .filter((url): url is string => url !== null),
                );
                const urls = new Set<string>();
                failureCode = "html_sanitization_failed";
                const sanitizedHtml = sanitizeHtml(
                    input.html,
                    buildSanitizerOptions(
                        (tagName, attribs) => {
                            const normalizedUrl = attribs.href ? normalizedHttpUrl(attribs.href) : null;
                            if (normalizedUrl && !excludedUrls.has(normalizedUrl)) urls.add(normalizedUrl);
                            return { tagName, attribs };
                        },
                        (frame) => frame.tag === "img" &&
                            isOpenTrackingPixelUrl(frame.attribs.src, input.trackingOrigin),
                    ),
                );

                const trackedUrls = new Map<string, string>();
                failureCode = "click_link_persistence_failed";
                const linkWrites = await Promise.allSettled([...urls].map(async (url) => {
                    const urlHash = createHash("sha256").update(url, "utf8").digest("hex");
                    const link = await preparationStore.upsertCampaignLink(
                        input.organizationId,
                        input.campaignId,
                        url,
                        urlHash,
                    );
                    if (
                        link.organizationId !== input.organizationId ||
                        link.campaignId !== input.campaignId
                    ) {
                        throw new Error("Campaign tracked link scope did not match.");
                    }
                    const storedOriginalUrl = link.originalUrl ?? url;
                    if (
                        preparationStore.updateCampaignLinkOriginalUrl &&
                        !hasCampaignUtmParameter(url) &&
                        !hasCampaignUtmParameter(storedOriginalUrl)
                    ) {
                        const destination = campaignUtmUrl(
                            url,
                            input.campaignId,
                            input.campaignName,
                            link.linkRef,
                        );
                        if (destination !== url) {
                            await preparationStore.updateCampaignLinkOriginalUrl(
                                input.organizationId,
                                input.campaignId,
                                link.linkRef,
                                storedOriginalUrl,
                                destination,
                            );
                        }
                    }
                    const clickPath = `/api/v1/mail-hub/t/c/${encodeURIComponent(token)}/${encodeURIComponent(link.linkRef)}`;
                    trackedUrls.set(url, trackingUrl(input.trackingOrigin, clickPath));
                }));
                const failedLinkWrite = linkWrites.find(
                    (result): result is PromiseRejectedResult => result.status === "rejected",
                );
                if (failedLinkWrite) throw failedLinkWrite.reason;

                failureCode = "html_sanitization_failed";
                const rewrittenHtml = sanitizeHtml(
                    sanitizedHtml,
                    buildSanitizerOptions((tagName, attribs) => {
                        const normalizedUrl = attribs.href ? normalizedHttpUrl(attribs.href) : null;
                        const trackedUrl = normalizedUrl ? trackedUrls.get(normalizedUrl) : undefined;
                        return {
                            tagName,
                            attribs: trackedUrl ? { ...attribs, href: trackedUrl } : attribs,
                        };
                    }),
                );
                failureCode = "tracking_url_generation_failed";
                const pixelUrl = trackingUrl(
                    input.trackingOrigin,
                    `/api/v1/mail-hub/t/o/${encodeURIComponent(token)}`,
                );
                const pixelHtml = `<img src="${pixelUrl}" width="1" height="1" alt="" />`;
                const withPixel = insertPixelAtHtmlEnd(rewrittenHtml, pixelHtml);
                return { html: sanitizeHtml(withPixel, buildSanitizerOptions()) };
            } catch {
                throw new CampaignTrackingPreparationError(failureCode);
            }
        },
        async resolveRecipient(token) {
            return resolveRecipient(token);
        },
        async resolveClick(token, linkRef) {
            const resolved = await resolveRecipient(token);
            if (!resolved) return null;
            const link = await store.findCampaignLink(
                resolved.recipient.organizationId,
                resolved.recipient.campaignId,
                linkRef,
            );
            if (
                !link ||
                link.organizationId !== resolved.recipient.organizationId ||
                link.campaignId !== resolved.recipient.campaignId
            ) {
                return null;
            }
            const destination = normalizedHttpUrl(link.originalUrl);
            if (!destination) return null;
            return { ...resolved, destination };
        },
        async recordEvent(input) {
            const occurredAt = new Date(now());
            const userAgent = input.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) || null;
            await store.recordEvent({
                organizationId: input.recipient.organizationId,
                campaignId: input.recipient.campaignId,
                recipientId: input.recipient.id,
                tokenHash: input.tokenHash,
                type: input.type,
                linkRef: input.type === "CLICK" ? input.linkRef ?? null : null,
                occurredAt,
                isSuspectedBot: isSuspectedCampaignTrackingBot(
                    input.userAgent,
                    input.recipient.sentAt,
                    occurredAt,
                    input.type,
                ),
                userAgent,
            });
        },
    };
}

export type CampaignTrackingPreparationFailureCode =
    | "token_generation_failed"
    | "recipient_token_persistence_failed"
    | "click_link_persistence_failed"
    | "html_sanitization_failed"
    | "tracking_url_generation_failed"
    | "unknown_preparation_failure";

class CampaignTrackingPreparationError extends Error {
    constructor(readonly failureCode: CampaignTrackingPreparationFailureCode) {
        super("Campaign tracking preparation failed.");
        this.name = "CampaignTrackingPreparationError";
    }
}

export async function prepareCampaignEmailTrackingSafely(
    service: Pick<TrackingService, "prepareEmail">,
    input: PrepareCampaignEmailInput,
    log: (
        message: string,
        metadata: { failureCode: CampaignTrackingPreparationFailureCode },
    ) => void = (message, metadata) => {
        console.error(message, metadata);
    },
): Promise<{ html: string; trackingApplied: boolean }> {
    try {
        const prepared = await service.prepareEmail(input);
        return { html: prepared.html, trackingApplied: true };
    } catch (error) {
        const failureCode = error instanceof CampaignTrackingPreparationError
            ? error.failureCode
            : "unknown_preparation_failure";
        log("Campaign tracking could not be prepared; sending without tracking.", { failureCode });
        return { html: input.html, trackingApplied: false };
    }
}

type CampaignTrackingTransactionClient = CampaignTrackingPreparationClient &
    Pick<typeof prisma, "$executeRaw">;

export async function prepareCampaignEmailTrackingInTransactionSafely(
    transaction: CampaignTrackingTransactionClient,
    input: PrepareCampaignEmailInput,
    preparationStore: CampaignTrackingPreparationStore =
        createCampaignTrackingPreparationStore(transaction),
    log?: (
        message: string,
        metadata: { failureCode: CampaignTrackingPreparationFailureCode },
    ) => void,
): Promise<{ html: string; trackingApplied: boolean }> {
    await transaction.$executeRaw`SAVEPOINT campaign_tracking_prepare`;
    const prepared = await prepareCampaignEmailTrackingSafely(
        {
            prepareEmail: (email) =>
                campaignTrackingService.prepareEmail(email, preparationStore),
        },
        input,
        log,
    );
    if (prepared.trackingApplied) {
        await transaction.$executeRaw`RELEASE SAVEPOINT campaign_tracking_prepare`;
    } else {
        await transaction.$executeRaw`ROLLBACK TO SAVEPOINT campaign_tracking_prepare`;
        await transaction.$executeRaw`RELEASE SAVEPOINT campaign_tracking_prepare`;
    }
    return prepared;
}

export const campaignTrackingService = createCampaignTrackingService();
