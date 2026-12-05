import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/app/errorHelpers/AppError";
import {
    createUnsubscribeToken,
    decryptUnsubscribeToken,
    buildPlatformCreationDailySeries,
    assertCampaignQueueRequirements,
    campaignOrganizationScope,
    contactConsentFields,
    contactImportConsentFields,
    contactWhere,
    escapeContactCsvCell,
    generateCampaignPlainText,
    parseContactsCsv,
    readDashboardMetric,
    renderMarketingTemplate,
    renderCampaignEmail,
    maskUnsubscribeEmail,
    unsubscribeTokenDisposition,
    sanitizeMarketingTemplateHtml,
    serializeContactsCsv,
} from "../src/app/module/mailHub/mailMarketing.service";
import { startCampaignWorker } from "../src/app/module/mailHub/mailMarketing.queue";
import { campaignDashboardCounts } from "../src/app/module/mailHub/campaignMetrics";
import {
    campaignInputSchema,
    contactInputSchema,
    contactListQuerySchema,
    publicUnsubscribeSchema,
} from "../src/app/module/mailHub/mailMarketing.validation";
import {
    isSafeMarketingUnsubscribeUrl,
    sendEmailSchema,
} from "../src/app/module/mailHub/mailbox.validation";
import {
    assertCampaignWorkerAllowed,
    safeCampaignWorkerStartupMessage,
    validateCampaignPublicOrigin,
} from "../src/app/module/mailHub/campaignWorkerPolicy";

const context = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    contactId: "00000000-0000-4000-8000-000000000002",
    campaignRecipientId: "00000000-0000-4000-8000-000000000003",
};

test("dashboard metric failures fall back and identify only affected sections", async () => {
    const degradedMetrics = new Set<string>();
    const value = await readDashboardMetric(
        ["summary"],
        async () => {
            throw new Error("database details are not exposed");
        },
        0,
        degradedMetrics,
    );
    assert.equal(value, 0);
    assert.deepEqual([...degradedMetrics], ["summary"]);
});

test("platform creation analytics fill missing dates with zero counts", () => {
    assert.deepEqual(
        buildPlatformCreationDailySeries(
            [
                { date: "2026-12-01", count: 2n },
                { date: "2026-12-03", count: 1n },
            ],
            new Date("2026-12-01T00:00:00.000Z"),
            3,
        ),
        [
            { date: "2026-12-01", count: 2 },
            { date: "2026-12-02", count: 0 },
            { date: "2026-12-03", count: 1 },
        ],
    );
});

test("campaign dashboard separates recipient, queued, provider-submitted, and failed counts", () => {
    assert.deepEqual(campaignDashboardCounts({
        PENDING: 1,
        QUEUED: 2,
        PROCESSING: 1,
        RETRYING: 1,
        SENT: 3,
        OPENED: 1,
        CLICKED: 1,
        FAILED: 2,
        BOUNCED: 1,
        UNSUBSCRIBED: 4,
        CANCELED: 1,
    }), {
        recipients: 18,
        queued: 5,
        submitted: 5,
        failed: 3,
    });
});

test("marketing contacts require a recorded consent source when consent is enabled", () => {
    assert.equal(contactInputSchema.safeParse({
        email: "person@example.invalid",
        marketingConsent: true,
    }).success, false);

    const parsed = contactInputSchema.parse({
        email: "  PERSON@example.invalid ",
        firstName: "Ada",
        lastName: "Lovelace",
        marketingConsent: true,
        consentSource: "signup form",
    });
    assert.equal(parsed.email, "person@example.invalid");
    assert.equal(parsed.firstName, "Ada");
});

test("contact verification filters are validated and combined server-side", () => {
    assert.equal(contactListQuerySchema.parse({ verification: "verified" }).verification, "verified");
    assert.equal(contactListQuerySchema.parse({ verification: "not_verified" }).verification, "not_verified");
    assert.equal(contactListQuerySchema.safeParse({ verification: "pending" }).success, false);
    assert.deepEqual(contactWhere(context.organizationId, {
        verification: "verified",
        status: "ACTIVE",
        search: "ada",
    }), {
        organizationId: context.organizationId,
        status: "ACTIVE",
        emailVerifiedAt: { not: null },
        OR: [
            { email: { contains: "ada", mode: "insensitive" } },
            { name: { contains: "ada", mode: "insensitive" } },
            { firstName: { contains: "ada", mode: "insensitive" } },
            { lastName: { contains: "ada", mode: "insensitive" } },
            { company: { contains: "ada", mode: "insensitive" } },
        ],
    });
    assert.deepEqual(contactWhere(context.organizationId, { verification: "not_verified" }), {
        organizationId: context.organizationId,
        emailVerifiedAt: null,
    });
});

test("campaign lists must contain unique organization resource references", () => {
    const repeatedId = "00000000-0000-4000-8000-000000000004";
    assert.equal(campaignInputSchema.safeParse({
        name: "Launch",
        subjectLine: "Update",
        templateId: repeatedId,
        mailboxId: "00000000-0000-4000-8000-000000000005",
        listIds: [repeatedId, repeatedId],
    }).success, false);
});

test("CSV import validates headers and reports invalid and duplicate rows", () => {
    const parsed = parseContactsCsv([
        "email,first_name,company,marketing_consent,consent_source",
        "valid@example.invalid,Ada,Example,true,signup",
        "valid@example.invalid,Ada,Example,true,signup",
        "bad-address,Lin,Example,no,",
    ].join("\n"));
    assert.equal(parsed.contacts.length, 1);
    assert.equal(parsed.contacts[0].name, "Ada");
    assert.equal(parsed.contacts[0].firstName, "Ada");
    assert.equal(parsed.contacts[0].marketingConsent, true);
    assert.equal(parsed.duplicates, 1);
    assert.deepEqual(parsed.invalidRows, [{ row: 4, reason: "Email address is invalid." }]);
    assert.throws(
        () => parseContactsCsv("name,company\nAda,Example"),
        /CSV must include an email column/,
    );
});

test("CSV import supports first and last name columns and legacy name values", () => {
    const parsed = parseContactsCsv([
        "email,firstname,lastname",
        "ada@example.invalid,Ada,Lovelace",
        "grace@example.invalid,,Hopper",
    ].join("\n"));
    assert.deepEqual(parsed.contacts.map(({ firstName, lastName, name }) => ({ firstName, lastName, name })), [
        { firstName: "Ada", lastName: "Lovelace", name: "Ada Lovelace" },
        { firstName: null, lastName: "Hopper", name: "Hopper" },
    ]);
    const legacy = parseContactsCsv("email,name\nalan@example.invalid,Alan Turing");
    assert.deepEqual(
        [legacy.contacts[0].firstName, legacy.contacts[0].lastName, legacy.contacts[0].name],
        ["Alan", "Turing", "Alan Turing"],
    );
});

test("CSV import skips BOM headers, accepts export columns, and reports specific physical rows", () => {
    const parsed = parseContactsCsv([
        "\uFEFFemail,firstname,lastname,company,jobtitle,marketingconsent,consentsource,status,createdAt",
        " ADA@EXAMPLE.INVALID , Ada , Lovelace , Example , Engineer , true , signup form , ACTIVE , 2026-01-01",
        "not-an-email,Lin,Hopper,,,,,,",
        "ada@example.invalid,Duplicate,Person,,,,,,",
        "ok@example.invalid,Grace,Hopper,,,,,,",
        "evidence@example.invalid,Ada,Lovelace,,,true,,ACTIVE,2026-01-01",
    ].join("\n"));

    assert.equal(parsed.contacts.length, 2);
    assert.equal(parsed.contacts[0].email, "ada@example.invalid");
    assert.equal(parsed.contacts[0].consentSource, "signup form");
    assert.equal(parsed.contacts[0].marketingConsent, true);
    assert.equal(parsed.contacts[1].email, "ok@example.invalid");
    assert.equal(parsed.duplicates, 1);
    assert.deepEqual(parsed.invalidRows, [
        { row: 3, reason: "Email address is invalid." },
        { row: 6, reason: "A consent source is required when marketing consent is given." },
    ]);
});

test("CSV import accepts headerless canonical rows and keeps valid rows beside invalid ones", () => {
    const parsed = parseContactsCsv([
        "ADA@example.invalid,Ada,Lovelace,Analytical Engines,Engineer,false,",
        "bad-address,Lin,Hopper,,,false,",
        "grace@example.invalid,Grace,Hopper,Compiler,Engineer,false,",
    ].join("\n"));
    assert.deepEqual(parsed.contacts.map(({ email, firstName, lastName, company }) => ({
        email,
        firstName,
        lastName,
        company,
    })), [
        {
            email: "ada@example.invalid",
            firstName: "Ada",
            lastName: "Lovelace",
            company: "Analytical Engines",
        },
        {
            email: "grace@example.invalid",
            firstName: "Grace",
            lastName: "Hopper",
            company: "Compiler",
        },
    ]);
    assert.deepEqual(parsed.invalidRows, [{ row: 2, reason: "Email address is invalid." }]);
});

test("CSV import reports the starting physical line after a multiline field", () => {
    const parsed = parseContactsCsv([
        "email,name",
        '"ada@example.invalid","Ada',
        'Lovelace"',
        "bad-address,Invalid",
    ].join("\n"));
    assert.deepEqual(parsed.invalidRows, [{ row: 4, reason: "Email address is invalid." }]);
});

test("CSV import consent mapping persists no consent evidence when unchecked", () => {
    const importedAt = new Date("2026-11-16T00:00:00.000Z");
    assert.deepEqual(contactImportConsentFields(false, null, importedAt), {
        marketingConsentAt: null,
        consentSource: null,
    });
    assert.deepEqual(contactImportConsentFields(true, "signup form", importedAt), {
        marketingConsentAt: importedAt,
        consentSource: "signup form",
    });
    assert.deepEqual(contactImportConsentFields(true, "signup form", importedAt, "UNSUBSCRIBE"), {
        marketingConsentAt: null,
        consentSource: null,
    });
});

test("manual contact changes preserve unsubscribe consent state", () => {
    const importedAt = new Date("2026-11-16T00:00:00.000Z");
    const consent = { marketingConsent: true, consentSource: "signup form" };
    assert.deepEqual(contactConsentFields(consent, importedAt, {
        suppressionReason: "UNSUBSCRIBE",
    }), {
        marketingConsentAt: null,
        consentSource: null,
    });
    assert.deepEqual(contactConsentFields(consent, importedAt, {
        existingStatus: "UNSUBSCRIBED",
    }), {
        marketingConsentAt: null,
        consentSource: null,
    });
});

test("campaign rendering appends an immutable unsubscribe footer to HTML and text", () => {
    const rendered = renderCampaignEmail({
        subject: "News",
        bodyHtml: "<p>Message body</p>",
        bodyText: "Message body",
    }, null, { email: "person@example.invalid" }, "https://mail.example.invalid/unsubscribe?token=opaque");

    assert.match(rendered.html, /<a href="https:\/\/mail\.example\.invalid\/unsubscribe\?token=opaque">Unsubscribe<\/a>/);
    assert.match(rendered.text, /Unsubscribe: https:\/\/mail\.example\.invalid\/unsubscribe\?token=opaque/);
});

test("public unsubscribe preview masks the full email address", () => {
    assert.equal(maskUnsubscribeEmail("alice@example.com"), "a***@e***.com");
});

test("public unsubscribe is idempotent after use and rejects unused expired tokens", () => {
    const now = Date.parse("2026-11-16T00:00:00.000Z");
    assert.equal(unsubscribeTokenDisposition(null, now), "invalid");
    assert.equal(unsubscribeTokenDisposition({
        expiresAt: new Date(now - 1),
        usedAt: null,
    }, now), "invalid");
    assert.equal(unsubscribeTokenDisposition({
        expiresAt: new Date(now - 1),
        usedAt: new Date(now - 10_000),
    }, now), "already-unsubscribed");
    assert.equal(unsubscribeTokenDisposition({
        expiresAt: new Date(now + 1),
        usedAt: null,
    }, now), "confirm");
});

test("CSV import returns two additions and three specific invalid rows from header CSV", () => {
    const parsed = parseContactsCsv([
        "email,firstName,lastName,company,jobTitle,status,marketingConsent,consentSource,createdAt",
        "first@example.invalid,Ada,Lovelace,Engines,Engineer,ACTIVE,false,,2026-01-01",
        "second@example.invalid,Grace,Hopper,Compiler,Engineer,ACTIVE,false,,2026-01-01",
        "invalid-address,Lin,Hopper,,,,false,,",
        ",Missing,Email,,,,false,,",
        "third@example.invalid,Alan,Turing,Lab,Mathematician,ACTIVE,maybe,,2026-01-01",
    ].join("\n"));
    assert.equal(parsed.contacts.length, 2);
    assert.equal(parsed.duplicates, 0);
    assert.equal(parsed.invalidRows.length, 3);
    assert.deepEqual(parsed.invalidRows.map(({ row }) => row), [4, 5, 6]);
});

test("contact CSV escaping quotes values and neutralizes formula prefixes", () => {
    assert.equal(escapeContactCsvCell("=1+1"), "\"'=1+1\"");
    assert.equal(escapeContactCsvCell("+SUM(A1:A2)"), "\"'+SUM(A1:A2)\"");
    assert.equal(escapeContactCsvCell("-1"), "\"'-1\"");
    assert.equal(escapeContactCsvCell("@example"), "\"'@example\"");
    assert.equal(escapeContactCsvCell("Ada \"L\""), "\"Ada \"\"L\"\"\"");
});

test("contact CSV preserves existing columns and appends verification status and ISO date", () => {
    const csv = serializeContactsCsv([{
        email: "verified@example.invalid",
        firstName: "Ada",
        lastName: "Lovelace",
        company: "Example",
        jobTitle: "Engineer",
        status: "ACTIVE",
        marketingConsentAt: null,
        consentSource: null,
        createdAt: new Date("2026-01-02T03:04:05.000Z"),
        emailVerifiedAt: new Date("2026-02-03T04:05:06.000Z"),
    }, {
        email: "unverified@example.invalid",
        firstName: null,
        lastName: null,
        company: null,
        jobTitle: null,
        status: "ACTIVE",
        marketingConsentAt: null,
        consentSource: null,
        createdAt: new Date("2026-01-02T03:04:05.000Z"),
        emailVerifiedAt: null,
    }]);
    const [headers, verified, unverified] = csv.split("\r\n");
    assert.deepEqual(headers?.split(",").map((cell) => cell.slice(1, -1)), [
        "email",
        "firstName",
        "lastName",
        "company",
        "jobTitle",
        "status",
        "marketingConsent",
        "consentSource",
        "createdAt",
        "verificationStatus",
        "verifiedAt",
    ]);
    assert.match(verified ?? "", /,"verified","2026-02-03T04:05:06\.000Z"$/);
    assert.match(unverified ?? "", /,"not_verified",""$/);
});

test("template personalization escapes HTML data and blanks unknown variables", () => {
    assert.equal(
        renderMarketingTemplate(
            "<p>{{firstName}} {{lastName}} · {{email}} · {{company}} · {{unknown}}</p>",
            { firstName: "<Ada>", lastName: "Lovelace", email: "ada@example.invalid", company: "A&B" },
            true,
        ),
        "<p>&lt;Ada&gt; Lovelace · ada@example.invalid · A&amp;B · </p>",
    );
});

test("missing known and unknown marketing variables render as blank", () => {
    assert.equal(
        renderMarketingTemplate("{{firstName}}|{{lastName}}|{{email}}|{{company}}|{{other}}", {}),
        "||||",
    );
});

test("campaign sanitizer strips active content, unsafe links, styles, and non-HTTPS images", () => {
    const sanitized = sanitizeMarketingTemplateHtml(
        '<p onclick="alert(1)" style="background:url(https://attacker.invalid/x)">Safe</p>' +
        '<script>alert(1)</script><a href="javascript:alert(1)" onmouseover="evil()">Bad link</a>' +
        '<a href="https://example.invalid/path">Secure</a>' +
        '<img src="data:image/png;base64,AAAA" onerror="evil()" alt="data">' +
        '<img src="http://example.invalid/image.png" alt="http">' +
        '<img src="https://example.invalid/image.png" alt="https">',
    );
    assert.match(sanitized, /<p>Safe<\/p>/);
    assert.doesNotMatch(sanitized, /script|onclick|onmouseover|onerror|style=|javascript:|data:|http:\/\/|url\(/i);
    assert.match(sanitized, /href="https:\/\/example\.invalid\/path" rel="noopener noreferrer"/);
    assert.match(sanitized, /src="https:\/\/example\.invalid\/image\.png"/);
});

test("campaign HTML generates a readable plain-text alternative", () => {
    const html = sanitizeMarketingTemplateHtml("<h1>Welcome</h1><p>Hello <strong>Ada</strong></p><p>Visit <a href=\"https://example.invalid\">our site</a></p>");
    assert.equal(generateCampaignPlainText(html), "Welcome\nHello Ada\nVisit our site");
});

test("campaign queue requirements require mailbox, list, subject, and body", () => {
    const valid = {
        mailboxId: "mailbox-id",
        listCount: 1,
        subjectLine: "Update",
        bodyHtml: "<p>Message</p>",
    };
    assert.doesNotThrow(() => assertCampaignQueueRequirements(valid));
    for (const invalid of [
        { ...valid, mailboxId: null },
        { ...valid, listCount: 0 },
        { ...valid, subjectLine: " " },
        { ...valid, bodyHtml: "" },
    ]) {
        assert.throws(() => assertCampaignQueueRequirements(invalid), AppError);
    }
});

test("campaign reference scope includes the requested organization", () => {
    assert.deepEqual(
        campaignOrganizationScope("org-a", "campaign-a"),
        { id: "campaign-a", organizationId: "org-a" },
    );
    assert.notDeepEqual(
        campaignOrganizationScope("org-a", "campaign-a"),
        campaignOrganizationScope("org-b", "campaign-a"),
    );
});

test("public unsubscribe accepts only opaque URL-safe tokens", () => {
    assert.equal(publicUnsubscribeSchema.safeParse({ token: "A".repeat(43) }).success, true);
    assert.equal(publicUnsubscribeSchema.safeParse({ token: "invalid token" }).success, false);
    assert.equal(publicUnsubscribeSchema.safeParse({ token: "A".repeat(20) }).success, false);
});

test("marketing unsubscribe headers require HTTPS or explicitly enabled local URLs", () => {
    const baseRequest = {
        to: ["person@example.invalid"],
        subject: "News",
        text: "Update",
    };
    assert.equal(sendEmailSchema.safeParse({
        ...baseRequest,
        marketingUnsubscribeUrl: "https://mail.example.invalid/api/v1/mail-hub/unsubscribe?token=abc",
    }).success, true);
    assert.equal(sendEmailSchema.safeParse({
        ...baseRequest,
        marketingUnsubscribeUrl: "http://mail.example.invalid/unsubscribe",
    }).success, false);
    assert.equal(sendEmailSchema.safeParse({
        ...baseRequest,
        marketingUnsubscribeUrl: "https://mail.example.invalid/\r\nBcc:attacker@example.invalid",
    }).success, false);
    assert.equal(isSafeMarketingUnsubscribeUrl("http://localhost:5000/unsubscribe", true), true);
    assert.equal(isSafeMarketingUnsubscribeUrl("http://127.0.0.1:5000/unsubscribe", true), true);
    assert.equal(isSafeMarketingUnsubscribeUrl("http://localhost:5000/unsubscribe", false), false);
    assert.equal(isSafeMarketingUnsubscribeUrl("http://example.invalid/unsubscribe", true), false);
});

test("unsubscribe tokens are encrypted and bound to organization, contact, and recipient", () => {
    const envelope = createUnsubscribeToken(context);
    assert.equal(decryptUnsubscribeToken(envelope, context), envelope.token);
    assert.notEqual(envelope.tokenHash, envelope.token);
    assert.throws(
        () => decryptUnsubscribeToken(envelope, { ...context, organizationId: "00000000-0000-4000-8000-000000000006" }),
        (error: unknown) => error instanceof AppError && error.statusCode === 503,
    );
});

test("campaign worker refuses a process whose configured mode is off", async () => {
    await assert.rejects(
        () => startCampaignWorker("embedded"),
        (error: unknown) => error instanceof AppError && error.statusCode === 503,
    );
});

test("campaign worker requires local-development opt-in and rejects production local mode", () => {
    assert.throws(() => assertCampaignWorkerAllowed({
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
    }, "embedded"), /MAILHUB_ALLOW_LOCAL_DEV=true/);

    assert.doesNotThrow(() => assertCampaignWorkerAllowed({
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
        MAILHUB_ALLOW_LOCAL_DEV: true,
    }, "embedded"));
    assert.equal(validateCampaignPublicOrigin("http://localhost:3000", "URL", {
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
        MAILHUB_ALLOW_LOCAL_DEV: true,
    }), "http://localhost:3000");
    assert.equal(validateCampaignPublicOrigin("http://127.0.0.1:5000", "URL", {
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
        MAILHUB_ALLOW_LOCAL_DEV: true,
    }), "http://127.0.0.1:5000");
    assert.throws(() => validateCampaignPublicOrigin("http://example.invalid", "URL", {
        NODE_ENV: "development",
        CAMPAIGN_WORKER_MODE: "embedded",
        MAILHUB_ALLOW_LOCAL_DEV: true,
    }), /URL is invalid/);
});

test("campaign worker production mode rejects the local-development flag", () => {
    assert.throws(() => assertCampaignWorkerAllowed({
        NODE_ENV: "production",
        CAMPAIGN_WORKER_MODE: "embedded",
        MAILHUB_ALLOW_LOCAL_DEV: true,
    }, "embedded"), /MAILHUB_ALLOW_LOCAL_DEV must not be enabled in production/);
});

test("campaign worker startup reports safe missing-config messages and redacts unknown errors", () => {
    assert.equal(
        safeCampaignWorkerStartupMessage(new AppError(503, "Campaign unsubscribe encryption is not configured.")),
        "Campaign unsubscribe encryption is not configured.",
    );
    assert.equal(
        safeCampaignWorkerStartupMessage(new Error("Redis credential secret=private")),
        "Campaign delivery worker could not start.",
    );
});
