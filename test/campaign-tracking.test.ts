import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Request, Response } from "express";
import {
    createCampaignTrackingService,
    deriveCampaignTrackingToken,
    hashCampaignTrackingToken,
    isSuspectedCampaignTrackingBot,
    prepareCampaignEmailTrackingSafely,
    type CampaignTrackingStore,
} from "../src/app/module/mailHub/campaignTracking.service";
import { createCampaignTrackingController } from "../src/app/module/mailHub/campaignTracking.controller";
import { createCampaignTrackingRateLimiter } from "../src/app/middleware/campaignTrackingRateLimiter";
import { summarizeCampaignTrackingAnalytics } from "../src/app/module/mailHub/campaignDetails.service";
import { renderCampaignEmail } from "../src/app/module/mailHub/mailMarketing.service";

const organizationA = "org-a";
const organizationB = "org-b";
const campaignA = "campaign-a";
const campaignB = "campaign-b";
const secret = "ab".repeat(32);
const origin = "https://api.example.invalid";
const sentAt = new Date("2026-11-26T00:00:00.000Z");

function createHarness(options: { failEvents?: boolean } = {}) {
    const recipients = new Map<string, {
        hash: string;
        id: string;
        campaignId: string;
        organizationId: string;
        sentAt: Date;
    }>();
    const links = new Map<string, {
        organizationId: string;
        campaignId: string;
        linkRef: string;
        originalUrl: string;
        urlHash: string;
    }>();
    const eventInputs: Array<{ type: string; linkRef: string | null; isSuspectedBot: boolean }> = [];
    const openedAtByRecipient = new Map<string, Date>();
    const eventRecipients: Array<{ recipientId: string; campaignId: string; organizationId: string }> = [];
    let linkSequence = 0;
    let eventAttempts = 0;
    const store: CampaignTrackingStore = {
        async ensureRecipientTokenHash(orgId, campId, recipientId, tokenHash) {
            const existing = recipients.get(recipientId);
            if (existing && existing.hash !== tokenHash) return false;
            recipients.set(recipientId, {
                hash: tokenHash,
                id: recipientId,
                campaignId: campId,
                organizationId: orgId,
                sentAt,
            });
            return true;
        },
        async upsertCampaignLink(orgId, campId, originalUrl, urlHash) {
            const key = `${campId}:${urlHash}`;
            let link = links.get(key);
            if (!link) {
                linkSequence += 1;
                link = {
                    organizationId: orgId,
                    campaignId: campId,
                    linkRef: `opaque-${linkSequence}`,
                    originalUrl,
                    urlHash,
                };
                links.set(key, link);
            }
            return {
                organizationId: link.organizationId,
                campaignId: link.campaignId,
                linkRef: link.linkRef,
                originalUrl: link.originalUrl,
            };
        },
        async updateCampaignLinkOriginalUrl(orgId, campId, linkRef, expectedOriginalUrl, originalUrl) {
            const link = [...links.values()].find((item) =>
                item.organizationId === orgId &&
                item.campaignId === campId &&
                item.linkRef === linkRef);
            if (link && link.originalUrl === expectedOriginalUrl) {
                link.originalUrl = originalUrl;
            }
            if (!link) throw new Error("Campaign tracked link not found.");
            return link.originalUrl;
        },
        async findRecipientByTokenHash(tokenHash) {
            const recipient = [...recipients.values()].find((item) => item.hash === tokenHash);
            if (!recipient) return null;
            return {
                id: recipient.id,
                campaignId: recipient.campaignId,
                organizationId: recipient.organizationId,
                sentAt: recipient.sentAt,
            };
        },
        async findCampaignLink(orgId, campId, linkRef) {
            const link = [...links.values()].find((item) =>
                item.organizationId === orgId &&
                item.campaignId === campId &&
                item.linkRef === linkRef);
            return link
                ? { organizationId: link.organizationId, campaignId: link.campaignId, originalUrl: link.originalUrl }
                : null;
        },
        async recordEvent(input) {
            eventAttempts += 1;
            if (options.failEvents) throw new Error("event storage unavailable");
            eventInputs.push({
                type: input.type,
                linkRef: input.linkRef,
                isSuspectedBot: input.isSuspectedBot,
            });
            eventRecipients.push({
                recipientId: input.recipientId,
                campaignId: input.campaignId,
                organizationId: input.organizationId,
            });
            if (input.type === "OPEN" && !openedAtByRecipient.has(input.recipientId)) {
                openedAtByRecipient.set(input.recipientId, input.occurredAt);
            }
        },
    };
    const service = createCampaignTrackingService(store, () => secret, () => sentAt.getTime() + 60_000);
    return {
        service,
        recipients,
        links,
        eventInputs,
        openedAtByRecipient,
        eventRecipients,
        get eventAttempts() {
            return eventAttempts;
        },
    };
}

function preparationInput(
    organizationId = organizationA,
    campaignId = campaignA,
    recipientId = "recipient-a",
    html = "<html><body><p>Hi</p></body></html>",
    campaignName = "Campaign A",
) {
    return {
        organizationId,
        campaignId,
        campaignName,
        recipientId,
        html,
        unsubscribeUrls: [
            "https://web.example.invalid/unsubscribe?token=page",
            "https://api.example.invalid/api/v1/mail-hub/unsubscribe?token=one-click",
        ],
        trackingOrigin: origin,
    };
}

function mockRequest(input: {
    method?: string;
    params?: Record<string, string>;
    userAgent?: string;
    ip?: string;
} = {}): Request {
    return {
        method: input.method ?? "GET",
        params: input.params ?? {},
        ip: input.ip ?? "127.0.0.1",
        socket: { remoteAddress: "127.0.0.1" },
        get: (name: string) => name.toLowerCase() === "user-agent" ? input.userAgent : undefined,
    } as unknown as Request;
}

function mockResponse() {
    const headers: Record<string, string> = {};
    const response = {
        locals: {} as Record<string, unknown>,
        statusCode: 200,
        contentType: "",
        body: undefined as unknown,
        location: "",
        ended: false,
        setHeader(name: string, value: string) {
            headers[name.toLowerCase()] = value;
            return this;
        },
        status(code: number) {
            this.statusCode = code;
            return this;
        },
        type(value: string) {
            this.contentType = value;
            return this;
        },
        send(value: unknown) {
            this.body = value;
            return this;
        },
        end() {
            this.ended = true;
            return this;
        },
        redirect(code: number, location: string) {
            this.statusCode = code;
            this.location = location;
            return this;
        },
        headers,
    };
    return response as unknown as Response & typeof response;
}

test("tracking tokens are deterministic, scoped, purpose-derived, and stored as hashes", async () => {
    const harness = createHarness();
    const input = preparationInput();
    const first = await harness.service.prepareEmail(input);
    const retry = await harness.service.prepareEmail(input);

    const token = deriveCampaignTrackingToken(organizationA, "recipient-a", secret);
    const tokenHash = [...harness.recipients.values()][0].hash;
    assert.equal(harness.recipients.size, 1);
    assert.equal(token.length, 43);
    assert.equal(tokenHash, hashCampaignTrackingToken(token));
    assert.equal(first.html.match(/\/t\/o\/([^"]+)/)?.[1], token);
    assert.equal(retry.html.match(/\/t\/o\/([^"]+)/)?.[1], token);
    assert.notEqual(
        deriveCampaignTrackingToken(organizationB, "recipient-a", secret),
        token,
    );
    assert.equal(harness.links.size, 0);
});

test("open tracking preparation replaces stale pixels with one recipient-specific pixel", async () => {
    const harness = createHarness();
    const staleToken = deriveCampaignTrackingToken(organizationA, "stale-recipient", secret);
    const prepared = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        `<html><body><p>Message</p><img src="${origin}/api/v1/mail-hub/t/o/${staleToken}" width="1" height="1" alt=""></body></html>`,
    ));
    const expectedToken = deriveCampaignTrackingToken(organizationA, "recipient-a", secret);
    const pixelUrls = [...prepared.html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)]
        .map((match) => match[1]);

    assert.equal(pixelUrls.length, 1);
    assert.equal(pixelUrls[0]?.includes(`/api/v1/mail-hub/t/o/${expectedToken}`), true);
    assert.equal(pixelUrls[0]?.includes(staleToken), false);
});

test("HTML rewrite tracks HTTP links only, keeps unsubscribe and non-HTTP links, and sanitizes output", async () => {
    const harness = createHarness();
    const html = [
        "<html><body>",
        '<a href="https://web.example.invalid/unsubscribe?token=page">page unsubscribe</a>',
        '<a href="https://api.example.invalid/api/v1/mail-hub/unsubscribe?token=one-click">one-click</a>',
        '<a href="https://destination.example.invalid/path?a=1&amp;b=2">safe</a>',
        '<a href="mailto:user@example.invalid">mail</a>',
        '<a href="tel:+15551234567">phone</a>',
        '<a href="#section">anchor</a>',
        '<a href="javascript:alert(1)" onclick="alert(1)">unsafe</a>',
        "<script>alert(2)</script></body></html>",
    ].join("");
    const prepared = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        html,
    ));

    assert.match(prepared.html, /href="https:\/\/api\.example\.invalid\/api\/v1\/mail-hub\/t\/c\//);
    assert.match(prepared.html, /href="https:\/\/web\.example\.invalid\/unsubscribe\?token=page"/);
    assert.match(prepared.html, /href="https:\/\/api\.example\.invalid\/api\/v1\/mail-hub\/unsubscribe\?token=one-click"/);
    assert.match(prepared.html, /href="mailto:user@example\.invalid"/);
    assert.match(prepared.html, /href="tel:\+15551234567"/);
    assert.match(prepared.html, /href="#section"/);
    assert.doesNotMatch(prepared.html, /javascript:|onclick=|<script/i);
    const bodyEnd = prepared.html.toLowerCase().lastIndexOf("</body>");
    const pixelIndex = prepared.html.indexOf('width="1"');
    assert.ok(pixelIndex >= 0 && pixelIndex < bodyEnd);
    assert.equal(harness.links.size, 1);
    const trackedLink = [...harness.links.values()][0];
    assert.ok(trackedLink);
    const destination = new URL(trackedLink.originalUrl);
    assert.equal(destination.searchParams.get("a"), "1");
    assert.equal(destination.searchParams.get("b"), "2");
    assert.equal(destination.searchParams.get("utm_source"), "resurpass");
    assert.equal(destination.searchParams.get("utm_medium"), "email");
    assert.equal(destination.searchParams.get("utm_campaign"), "campaign-a");
    assert.equal(destination.searchParams.get("utm_content"), trackedLink.linkRef);
});

test("campaign link UTM preserves query and fragment, skips existing UTM parameters, and excludes personal data", async () => {
    const harness = createHarness();
    const rawUrl = "https://destination.example.invalid/path?a=one&b=two#section";
    await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "private-recipient-id",
        `<a href="${rawUrl}">tracked</a>`,
        "Launch 2026",
    ));
    const generated = [...harness.links.values()][0];
    assert.ok(generated);
    const destination = new URL(generated.originalUrl);
    assert.equal(destination.pathname, "/path");
    assert.equal(destination.searchParams.get("a"), "one");
    assert.equal(destination.searchParams.get("b"), "two");
    assert.equal(destination.hash, "#section");
    assert.equal(destination.searchParams.get("utm_source"), "resurpass");
    assert.equal(destination.searchParams.get("utm_medium"), "email");
    assert.equal(destination.searchParams.get("utm_campaign"), "launch-2026");
    assert.equal(destination.searchParams.get("utm_content"), generated.linkRef);
    assert.doesNotMatch(generated.originalUrl, /private-recipient-id|person@example\.invalid/);

    const existingUtmUrl = "https://destination.example.invalid/already?x=1&utm_campaign=custom#part";
    await harness.service.prepareEmail(preparationInput(
        organizationA,
        "campaign-b",
        "recipient-b",
        `<a href="${existingUtmUrl}">existing</a>`,
        "Different Name",
    ));
    const existing = [...harness.links.values()].find((link) => link.campaignId === "campaign-b");
    assert.ok(existing);
    assert.equal(existing.originalUrl, new URL(existingUtmUrl).toString());
    assert.equal(new URL(existing.originalUrl).searchParams.get("utm_campaign"), "custom");
    assert.equal(new URL(existing.originalUrl).searchParams.has("utm_source"), false);
});

test("legacy tracked links gain UTM once and keep their original linkRef after campaign rename", async () => {
    const harness = createHarness();
    const rawUrl = new URL("https://destination.example.invalid/legacy?keep=yes#anchor").toString();
    const urlHash = createHash("sha256").update(rawUrl, "utf8").digest("hex");
    const key = `${campaignA}:${urlHash}`;
    harness.links.set(key, {
        organizationId: organizationA,
        campaignId: campaignA,
        linkRef: "legacy-link-ref",
        originalUrl: rawUrl,
        urlHash,
    });

    await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        `<a href="${rawUrl}">legacy</a>`,
        "Original Campaign Name",
    ));
    const link = harness.links.get(key);
    assert.ok(link);
    assert.equal(link.linkRef, "legacy-link-ref");
    const firstDestination = link.originalUrl;
    assert.equal(new URL(firstDestination).searchParams.get("utm_campaign"), "original-campaign-name");

    await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-b",
        `<a href="${rawUrl}">legacy</a>`,
        "Renamed Campaign",
    ));
    assert.equal(harness.links.size, 1);
    assert.equal(harness.links.get(key)?.linkRef, "legacy-link-ref");
    assert.equal(harness.links.get(key)?.originalUrl, firstDestination);
});

test("campaign names slug to ASCII and fall back to the campaign ID when no slug remains", async () => {
    const harness = createHarness();
    const url = "https://destination.example.invalid/slug";
    await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        `<a href="${url}">accented</a>`,
        "Báñez & 東京",
    ));
    const accented = [...harness.links.values()][0];
    assert.ok(accented);
    assert.equal(new URL(accented.originalUrl).searchParams.get("utm_campaign"), "banez");

    await harness.service.prepareEmail(preparationInput(
        organizationA,
        "fallback-id-123",
        "recipient-b",
        `<a href="${url}">non-ascii</a>`,
        "বাংলা",
    ));
    const fallback = [...harness.links.values()].find((link) => link.campaignId === "fallback-id-123");
    assert.ok(fallback);
    assert.equal(new URL(fallback.originalUrl).searchParams.get("utm_campaign"), "fallback");

    await harness.service.prepareEmail(preparationInput(
        organizationA,
        "long-slug-id",
        "recipient-c",
        `<a href="${url}">long</a>`,
        "A".repeat(75),
    ));
    const longSlug = [...harness.links.values()].find((link) => link.campaignId === "long-slug-id");
    assert.ok(longSlug);
    assert.equal(new URL(longSlug.originalUrl).searchParams.get("utm_campaign")?.length, 60);
});

test("same campaign URL reuses linkRef across recipients and retries; personalized URLs differ", async () => {
    const harness = createHarness();
    const sameUrl = '<a href="https://destination.example.invalid/common">common</a>';
    const first = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        sameUrl,
    ));
    const firstRetry = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        sameUrl,
    ));
    const secondRecipient = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-b",
        sameUrl,
    ));
    const personalized = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-c",
        '<a href="https://destination.example.invalid/common?name=Reba">personal</a>',
    ));
    const refFrom = (html: string) => html.match(/\/t\/c\/[^/]+\/([^"&]+)/)?.[1];
    assert.equal(refFrom(first.html), refFrom(firstRetry.html));
    assert.equal(refFrom(first.html), refFrom(secondRecipient.html));
    assert.notEqual(refFrom(first.html), refFrom(personalized.html));
    assert.equal(harness.links.size, 2);
    assert.equal(harness.recipients.size, 3);
});

test("tokens and linkRefs are bound to their recipient campaign and organization", async () => {
    const harness = createHarness();
    await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        '<a href="https://destination.example.invalid/a">a</a>',
    ));
    await harness.service.prepareEmail(preparationInput(
        organizationB,
        campaignB,
        "recipient-b",
        '<a href="https://destination.example.invalid/b">b</a>',
    ));
    const entries = [...harness.links.values()];
    const tokenA = deriveCampaignTrackingToken(organizationA, "recipient-a", secret);
    const tokenB = deriveCampaignTrackingToken(organizationB, "recipient-b", secret);
    const invalid = await harness.service.resolveRecipient("not-a-valid-token");
    const validLinkA = await harness.service.resolveClick(tokenA, entries[0].linkRef);
    const validLinkB = await harness.service.resolveClick(tokenB, entries[1].linkRef);
    const crossCampaign = await harness.service.resolveClick(tokenA, entries[1].linkRef);
    const crossOrganization = await harness.service.resolveClick(tokenB, entries[0].linkRef);
    assert.equal(invalid, null);
    const destinationA = new URL(validLinkA?.destination ?? "https://invalid.example.invalid");
    assert.equal(destinationA.origin, "https://destination.example.invalid");
    assert.equal(destinationA.pathname, "/a");
    assert.equal(destinationA.searchParams.get("utm_source"), "resurpass");
    const destinationB = new URL(validLinkB?.destination ?? "https://invalid.example.invalid");
    assert.equal(destinationB.origin, "https://destination.example.invalid");
    assert.equal(destinationB.pathname, "/b");
    assert.equal(destinationB.searchParams.get("utm_source"), "resurpass");
    assert.equal(crossCampaign, null);
    assert.equal(crossOrganization, null);

    const maliciousLink = entries[0];
    maliciousLink.originalUrl = "javascript:alert(1)";
    assert.equal(await harness.service.resolveClick(tokenA, maliciousLink.linkRef), null);
    maliciousLink.originalUrl = "ftp://destination.example.invalid/file";
    assert.equal(await harness.service.resolveClick(tokenA, maliciousLink.linkRef), null);
});

test("invalid open sends a GIF; event failures do not break pixel or safe click redirects", async () => {
    const harness = createHarness({ failEvents: true });
    const html = '<a href="https://destination.example.invalid/path">go</a>';
    const prepared = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        html,
    ));
    const token = prepared.html.match(/\/t\/c\/([^/]+)\//)?.[1];
    const linkRef = [...harness.links.values()][0].linkRef;
    assert.ok(token);
    const controller = createCampaignTrackingController(harness.service, () => undefined);

    const invalidOpenResponse = mockResponse();
    await controller.open(mockRequest({ params: { token: "invalid" } }), invalidOpenResponse);
    assert.equal(invalidOpenResponse.statusCode, 200);
    assert.equal(invalidOpenResponse.headers["content-type"], "image/gif");
    assert.ok(Buffer.isBuffer(invalidOpenResponse.body));

    const openResponse = mockResponse();
    await controller.open(mockRequest({
        params: { token },
        userAgent: "Mozilla/5.0",
    }), openResponse);
    assert.equal(openResponse.statusCode, 200);
    assert.ok(Buffer.isBuffer(openResponse.body));

    const clickResponse = mockResponse();
    await controller.click(mockRequest({ params: { token, linkRef } }), clickResponse);
    assert.equal(clickResponse.statusCode, 302);
    const clickDestination = new URL(clickResponse.location);
    assert.equal(clickDestination.origin, "https://destination.example.invalid");
    assert.equal(clickDestination.pathname, "/path");
    assert.equal(clickDestination.searchParams.get("utm_source"), "resurpass");
    assert.equal(clickDestination.searchParams.get("utm_campaign"), "campaign-a");
    assert.equal(harness.eventAttempts, 2);
});

test("unknown and malformed open tokens never expose recipient data or record events", async () => {
    const harness = createHarness();
    const controller = createCampaignTrackingController(harness.service, () => undefined);
    const unknownToken = "A".repeat(43);

    const malformed = mockResponse();
    await controller.open(mockRequest({ params: { token: "malformed" } }), malformed);
    const unknown = mockResponse();
    await controller.open(mockRequest({ params: { token: unknownToken } }), unknown);

    assert.equal(malformed.statusCode, 200);
    assert.equal(malformed.headers["content-type"], "image/gif");
    assert.equal(unknown.statusCode, 200);
    assert.equal(unknown.headers["content-type"], "image/gif");
    assert.equal(harness.eventAttempts, 0);
});

test("open event persistence failure does not break the transparent pixel", async () => {
    const harness = createHarness({ failEvents: true });
    const prepared = await harness.service.prepareEmail(preparationInput());
    const token = prepared.html.match(/\/t\/o\/([^"]+)/)?.[1];
    assert.ok(token);
    const controller = createCampaignTrackingController(harness.service, () => undefined);

    const response = mockResponse();
    await controller.open(mockRequest({
        params: { token },
        userAgent: "Mozilla/5.0",
    }), response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "image/gif");
    assert.ok(Buffer.isBuffer(response.body));
    assert.equal(harness.openedAtByRecipient.size, 0);
});

test("repeated open requests preserve the first opened timestamp", async () => {
    const harness = createHarness();
    const prepared = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        "<html><body><p>Open</p></body></html>",
    ));
    const token = prepared.html.match(/\/t\/o\/([^"]+)/)?.[1];
    assert.ok(token);
    const controller = createCampaignTrackingController(harness.service, () => undefined);

    await controller.open(mockRequest({
        params: { token },
        userAgent: "Mozilla/5.0",
    }), mockResponse());
    await controller.open(mockRequest({
        params: { token },
        userAgent: "Mozilla/5.0",
    }), mockResponse());

    assert.equal(harness.eventAttempts, 2);
    assert.equal(harness.openedAtByRecipient.size, 1);
    assert.equal(harness.openedAtByRecipient.get("recipient-a")?.toISOString(),
        "2026-11-26T00:01:00.000Z");
});

test("open events remain isolated to their organization and campaign recipient", async () => {
    const harness = createHarness();
    const preparedA = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        "<html><body><p>A</p></body></html>",
    ));
    const preparedB = await harness.service.prepareEmail(preparationInput(
        organizationB,
        campaignB,
        "recipient-b",
        "<html><body><p>B</p></body></html>",
    ));
    const tokenA = preparedA.html.match(/\/t\/o\/([^"]+)/)?.[1];
    const tokenB = preparedB.html.match(/\/t\/o\/([^"]+)/)?.[1];
    assert.ok(tokenA);
    assert.ok(tokenB);
    const controller = createCampaignTrackingController(harness.service, () => undefined);

    await controller.open(mockRequest({ params: { token: tokenA } }), mockResponse());
    await controller.open(mockRequest({ params: { token: tokenB } }), mockResponse());

    assert.deepEqual(harness.eventRecipients, [
        { recipientId: "recipient-a", campaignId: campaignA, organizationId: organizationA },
        { recipientId: "recipient-b", campaignId: campaignB, organizationId: organizationB },
    ]);
});

test("invalid clicks never redirect and HEAD or rate-limited requests never write events", async () => {
    const harness = createHarness();
    const prepared = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        '<a href="https://destination.example.invalid/path">go</a>',
    ));
    const token = prepared.html.match(/\/t\/c\/([^/]+)\//)?.[1];
    const linkRef = [...harness.links.values()][0].linkRef;
    assert.ok(token);
    const controller = createCampaignTrackingController(harness.service, () => undefined);

    const invalidClick = mockResponse();
    await controller.click(mockRequest({
        params: { token, linkRef: "link-from-another-campaign" },
    }), invalidClick);
    assert.equal(invalidClick.statusCode, 404);
    assert.equal(invalidClick.location, "");

    const headOpen = mockResponse();
    await controller.open(mockRequest({ method: "HEAD", params: { token } }), headOpen);
    const headClick = mockResponse();
    await controller.click(mockRequest({
        method: "HEAD",
        params: { token, linkRef },
    }), headClick);
    assert.equal(headOpen.statusCode, 200);
    assert.equal(headClick.statusCode, 302);
    assert.equal(harness.eventInputs.length, 0);

    const throttledOpen = mockResponse();
    throttledOpen.locals.campaignTrackingRateLimited = true;
    await controller.open(mockRequest({ params: { token } }), throttledOpen);
    const throttledClick = mockResponse();
    throttledClick.locals.campaignTrackingRateLimited = true;
    await controller.click(mockRequest({ params: { token, linkRef } }), throttledClick);
    assert.equal(throttledOpen.statusCode, 200);
    assert.equal(throttledClick.statusCode, 302);
    const throttledDestination = new URL(throttledClick.location);
    assert.equal(throttledDestination.origin, "https://destination.example.invalid");
    assert.equal(throttledDestination.pathname, "/path");
    assert.equal(throttledDestination.searchParams.get("utm_source"), "resurpass");
    assert.equal(harness.eventInputs.length, 0);
});

test("recorded events retain the suspected-bot classification", async () => {
    const harness = createHarness();
    const prepared = await harness.service.prepareEmail(preparationInput(
        organizationA,
        campaignA,
        "recipient-a",
        '<a href="https://destination.example.invalid/path">go</a>',
    ));
    const token = prepared.html.match(/\/t\/c\/([^/]+)\//)?.[1];
    const linkRef = [...harness.links.values()][0].linkRef;
    assert.ok(token);
    const controller = createCampaignTrackingController(harness.service, () => undefined);
    await controller.open(mockRequest({
        params: { token },
        userAgent: "Googlebot",
    }), mockResponse());
    await controller.click(mockRequest({
        params: { token, linkRef },
        userAgent: "Mozilla/5.0",
    }), mockResponse());

    assert.deepEqual(harness.eventInputs.map(({ type, isSuspectedBot }) => ({
        type,
        isSuspectedBot,
    })), [
        { type: "OPEN", isSuspectedBot: true },
        { type: "CLICK", isSuspectedBot: false },
    ]);
});

test("tracking limiter marks overflow without blocking the tracking response", () => {
    let now = 100;
    const limiter = createCampaignTrackingRateLimiter({
        max: 1,
        windowMs: 1_000,
        now: () => now,
    });
    const firstResponse = mockResponse();
    let firstNext = false;
    limiter(mockRequest(), firstResponse, () => { firstNext = true; });
    assert.equal(firstNext, true);
    const limitedResponse = mockResponse();
    let limitedNext = false;
    limiter(mockRequest(), limitedResponse, () => { limitedNext = true; });
    assert.equal(limitedNext, true);
    assert.equal(limitedResponse.locals.campaignTrackingRateLimited, true);
    now += 1_000;
    const resetResponse = mockResponse();
    limiter(mockRequest(), resetResponse, () => undefined);
    assert.equal(resetResponse.locals.campaignTrackingRateLimited, undefined);
});

test("tracking analytics distinguish total events, unique recipients, and suspected bots", () => {
    assert.deepEqual(summarizeCampaignTrackingAnalytics([
        { type: "OPEN", total: 8n, uniqueRecipients: 3n, suspectedBotEvents: 2n },
        { type: "CLICK", total: 5n, uniqueRecipients: 2n, suspectedBotEvents: 1n },
    ]), {
        opens: { total: 8, unique: 3, suspectedBot: 2 },
        clicks: { total: 5, unique: 2, suspectedBot: 1 },
    });
    assert.equal(isSuspectedCampaignTrackingBot("Googlebot", sentAt, sentAt), true);
    const nextDay = new Date(sentAt.getTime() + 24 * 60 * 60 * 1_000);
    assert.equal(isSuspectedCampaignTrackingBot("GoogleImageProxy", sentAt, sentAt, "OPEN"), false);
    assert.equal(isSuspectedCampaignTrackingBot("GoogleImageProxy", sentAt, nextDay, "CLICK"), true);
    assert.equal(isSuspectedCampaignTrackingBot("Proofpoint URL Defense", sentAt, nextDay), true);
    assert.equal(isSuspectedCampaignTrackingBot("Mozilla/5.0", sentAt, sentAt), true);
    assert.equal(isSuspectedCampaignTrackingBot("Mozilla/5.0", sentAt, new Date(sentAt.getTime() + 60_000)), false);
});

test("campaign test-email rendering has no tracking pixel or tracked-link URL", () => {
    const rendered = renderCampaignEmail(
        {
            subject: "Test",
            bodyHtml: '<p><a href="https://destination.example.invalid">Link</a></p>',
            bodyText: "Plain body",
        },
        "Test",
        { email: "person@example.invalid", firstName: "Test", lastName: "", company: "" },
        "https://web.example.invalid/unsubscribe?token=test",
        { test: true },
    );
    assert.match(rendered.text, /^Plain body/);
    assert.doesNotMatch(rendered.html, /\/t\/[oc]\//);
    assert.doesNotMatch(rendered.html, /width="1"/);
    assert.doesNotMatch(rendered.html, /utm_(source|medium|campaign|content)=/);
});

test("tracking preparation failure leaves the real-send HTML available unchanged", async () => {
    const store: CampaignTrackingStore = {
        async ensureRecipientTokenHash() {
            throw new Error("database unavailable");
        },
        async upsertCampaignLink() {
            throw new Error("database unavailable");
        },
        async findRecipientByTokenHash() {
            return null;
        },
        async findCampaignLink() {
            return null;
        },
        async recordEvent() {
            throw new Error("database unavailable");
        },
    };
    const input = preparationInput();
    const diagnostics: Array<{ message: string; metadata: { failureCode: string } }> = [];
    const safe = await prepareCampaignEmailTrackingSafely(
        createCampaignTrackingService(store, () => secret),
        input,
        (message, metadata) => diagnostics.push({ message, metadata }),
    );
    assert.equal(safe.trackingApplied, false);
    assert.equal(safe.html, input.html);
    assert.equal(safe.html.includes("/api/v1/mail-hub/t/o/"), false);
    assert.deepEqual(diagnostics, [{
        message: "Campaign tracking could not be prepared; sending without tracking.",
        metadata: { failureCode: "recipient_token_persistence_failed" },
    }]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /database unavailable|recipient-a|org-a|campaign-a/);
});

