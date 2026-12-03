import { createHash } from "node:crypto";

export type BounceType = "HARD_BOUNCE" | "SOFT_BOUNCE" | "UNKNOWN";

export interface ParsedDsnRecipient {
    finalRecipient: string | null;
    originalRecipient: string | null;
    action: string | null;
    status: string | null;
    diagnosticCode: string | null;
    smtpCode: number | null;
    enhancedStatus: string | null;
    remoteMta: string | null;
    reportingMta: string | null;
    bounceType: BounceType;
    retryable: boolean;
}

export interface ParsedDsn {
    valid: boolean;
    malformedReason: string | null;
    messageId: string | null;
    returnedMessageId: string | null;
    providerEventId: string | null;
    recipients: ParsedDsnRecipient[];
    reportingTimestamp: Date | null;
}

export interface BounceCorrelationCandidate {
    organizationId: string;
    campaignId: string;
    recipientId: string;
    email: string;
    providerMessageId: string | null;
    submittedAt: Date | null;
}

export interface BounceCorrelationResult {
    matched: boolean;
    ambiguous: boolean;
    candidate: BounceCorrelationCandidate | null;
}

function unfold(raw: string): string {
    return raw.replace(/\r\n[ \t]+/g, " ");
}

function headerValue(headers: string, name: string): string | null {
    const match = new RegExp(`(?:^|\\r?\\n)${name}\\s*:(.*(?:\\r?\\n[ \\t].*)*)`, "i")
        .exec(unfold(headers));
    if (!match) return null;
    const value = match[1].replace(/^[ \t]+/, "").split(/\r?\n/)[0]?.trim();
    return value || null;
}

function messageIdValue(value: string | null): string | null {
    if (!value) return null;
    const match = value.match(/<[^<>\s]+>/);
    return match ? match[0] : null;
}

function returnedMessageIdValue(raw: string): string | null {
    const contentType = headerValue(raw.split(/\r?\n\r?\n/, 1)[0] ?? raw, "Content-Type") ?? "";
    const boundaryMatch = /\bboundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    if (!boundaryMatch) return null;
    const boundary = boundaryMatch[1] ?? boundaryMatch[2];
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const parts = raw.split(new RegExp(`(?:^|\\r?\\n)--${escaped}(?:--)?\\s*\\r?\\n`, "i"));
    for (const part of parts) {
        const separator = part.search(/\r?\n\r?\n/);
        if (separator < 0) continue;
        const partHeaders = part.slice(0, separator);
        if (!/^content-type\s*:\s*(?:message\/rfc822|text\/rfc822-headers)\b/im.test(partHeaders)) continue;
        const returnedHeaders = part.slice(separator).replace(/^\r?\n\r?\n/, "");
        const returnedMessageId = messageIdValue(headerValue(returnedHeaders, "Message-ID"));
        if (returnedMessageId) return returnedMessageId;
    }
    return null;
}

export function isDeliveryStatusReport(raw: string | Buffer): boolean {
    const source = typeof raw === "string" ? raw : raw.toString("utf8");
    const headers = unfold(source.split(/\r?\n\r?\n/, 1)[0] ?? source);
    const contentType = headerValue(headers, "Content-Type") ?? "";
    return /^multipart\/report\b/i.test(contentType) &&
        /(?:^|;)\s*report-type\s*=\s*(?:"delivery-status"|delivery-status)(?=;|$)/i.test(contentType);
}

function normalizeRecipient(value: string | null): string | null {
    if (!value) return null;
    const match = value.match(/(?:rfc822;)?([^\s;]+@[^\s;]+)/i);
    return match ? match[1].trim().toLowerCase() : null;
}

function firstSection(raw: string, boundaryHeader: string): string | null {
    const boundaryMatch = /^boundary\s*=\s*(?:\"([^\"]+)\"|([^;\s]+))/im.exec(boundaryHeader);
    if (!boundaryMatch) return null;
    const boundary = boundaryMatch[1] ?? boundaryMatch[2];
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`--${escaped}[^\\r\\n]*\\r\\n([\\s\\S]*?)(?=\\r\\n--${escaped}(?:--)?|$)`, "i")
        .exec(raw);
    return match?.[1] ?? null;
}

function extractDeliverySections(raw: string): string[] {
    const sections: string[] = [];
    const mimeParts = raw.split(/(?:\r\n)?--[^\r\n]+(?:--)?(?:\r?\n|$)/i);
    for (const part of mimeParts) {
        if (!/^content-type\s*:\s*message\/delivery-status/im.test(part.trim())) continue;
        const blankIndex = part.search(/\r?\n\r?\n/);
        if (blankIndex >= 0) {
            sections.push(part.slice(blankIndex).replace(/^\r?\n\r?\n/, ""));
        }
    }
    if (sections.length > 0) return sections;

    const contentHeaderMatch = /^([\\s\\S]*?\r?\n\r?\n)([\s\\S]*)$/m.exec(unfold(raw));
    const body = contentHeaderMatch?.[2] ?? raw;
    const start = /^([^\r\n]+:\s*.+(?:\r?\n[^\r\n]+:\s*.+)*)(?:\r?\n\r?\n)/im.exec(body);
    if (start) sections.push(start[1]);
    return sections;
}

function parseFieldBlock(block: string, field: string): string | null {
    const match = new RegExp(`(?:^|\\r?\\n)${field}\\s*:(.*(?:\\r?\\n[ \\t].*)*)`, "i")
        .exec(unfold(block));
    if (!match) return null;
    return match[1].replace(/^[ \t]+/, "").trim() || null;
}

function smtpCodeFrom(status: string | null, diagnostic: string | null): number | null {
    const combined = `${status ?? ""} ${diagnostic ?? ""}`;
    const match = combined.match(/\b([245]\d{2})\b/);
    return match ? Number(match[1]) : null;
}

function classifyBounce(status: string | null, smtpCode: number | null, diagnostic: string | null): {
    bounceType: BounceType;
    retryable: boolean;
} {
    const statusGroup = status?.trim().match(/^([245])(?:\.([0-9]+))?(?:\.([0-9]+))?/);
    const group = statusGroup?.[1] ?? null;
    const enhanced = status?.trim() ?? "";
    const haystack = `${enhanced} ${diagnostic ?? ""}`.toUpperCase();

    if (group === "4" || (smtpCode !== null && smtpCode >= 400 && smtpCode < 500)) {
        if (/QUOTA|MAILBOX.*FULL|MAIL.*FULL|MAILBOX.*EXCEEDED/.test(haystack)) {
            return { bounceType: "SOFT_BOUNCE", retryable: true };
        }
        return { bounceType: "SOFT_BOUNCE", retryable: true };
    }

    if (group === "5" || (smtpCode !== null && smtpCode >= 500 && smtpCode < 600)) {
        if (/MAILBOX.*FULL|MAIL.*FULL|MAILBOX.*EXCEEDED/.test(haystack) && enhanced.startsWith("4")) {
            return { bounceType: "SOFT_BOUNCE", retryable: true };
        }
        if (/QUOTA|THROTTLE|TRY AGAIN|TEMPORARY|DEFER/.test(haystack) &&
            !/INVALID|DOES NOT EXIST|NOT FOUND|NO SUCH|UNKNOWN USER|UNROUTABLE/.test(haystack)) {
            return { bounceType: "SOFT_BOUNCE", retryable: true };
        }
        return { bounceType: "HARD_BOUNCE", retryable: false };
    }

    return { bounceType: "UNKNOWN", retryable: false };
}

export function parseBounceDsn(raw: string | Buffer): ParsedDsn {
    const source = typeof raw === "string" ? raw : raw.toString("utf8");
    const unfolded = unfold(source);
    const headers = unfolded.split(/\r?\n\r?\n/, 1)[0] ?? unfolded;
    const returnedMessageId = returnedMessageIdValue(source);
    const messageId = returnedMessageId ?? messageIdValue(
        headerValue(headers, "Original-Message-ID") ??
        headerValue(headers, "X-Original-Message-ID") ??
        headerValue(headers, "Message-ID"),
    );
    const providerEventId =
        headerValue(headers, "X-Delivery-Event-ID") ??
        headerValue(headers, "X-Provider-Event-ID") ??
        headerValue(headers, "X-Failed-Recipients");

    const dateValue = headerValue(headers, "Arrival-Date");
    let reportingTimestamp: Date | null = null;
    if (dateValue) {
        const date = new Date(dateValue);
        if (!Number.isNaN(date.getTime())) reportingTimestamp = date;
    }

    const sections = extractDeliverySections(source);
    const recipients: ParsedDsnRecipient[] = [];
    for (const section of sections) {
        for (const block of section.split(/\r?\n\r?\n/).slice(1)) {
            const finalRecipient = parseFieldBlock(block, "Final-Recipient");
            const originalRecipient = parseFieldBlock(block, "Original-Recipient");
            const action = parseFieldBlock(block, "Action");
            const status = parseFieldBlock(block, "Status");
            const diagnosticCode = parseFieldBlock(block, "Diagnostic-Code");
            const remoteMta = parseFieldBlock(block, "Remote-MTA");
            const reportingMta = parseFieldBlock(block, "Reporting-MTA");
            if (!finalRecipient && !originalRecipient) continue;
            if (!status && !diagnosticCode && !action) continue;
            const smtpCode = smtpCodeFrom(status, diagnosticCode);
            const classification = classifyBounce(status, smtpCode, diagnosticCode);
            recipients.push({
                finalRecipient: normalizeRecipient(finalRecipient),
                originalRecipient: normalizeRecipient(originalRecipient),
                action,
                status,
                diagnosticCode,
                smtpCode,
                enhancedStatus: status?.match(/([245]\.[0-9]+\.[0-9]+)/)?.[1] ?? null,
                remoteMta,
                reportingMta,
                ...classification,
            });
        }
    }

    if (recipients.length === 0) {
        const fallbackRecipient = normalizeRecipient(headerValue(headers, "X-Failed-Recipients"));
        const fallbackDiagnostic = headers.match(/(?:550|551|553|554|421|450|451|452|552)\b[^\r\n]*/i)?.[0] ?? null;
        if (fallbackRecipient && fallbackDiagnostic) {
            const smtpCode = smtpCodeFrom(null, fallbackDiagnostic);
            const classification = classifyBounce(null, smtpCode, fallbackDiagnostic);
            recipients.push({
                finalRecipient: fallbackRecipient,
                originalRecipient: fallbackRecipient,
                action: "failed",
                status: null,
                diagnosticCode: fallbackDiagnostic,
                smtpCode,
                enhancedStatus: null,
                remoteMta: null,
                reportingMta: null,
                ...classification,
            });
        }
    }

    const valid = recipients.length > 0;
    return {
        valid,
        malformedReason: valid ? null : "Malformed or unsupported DSN: no delivery-status recipients found.",
        messageId,
        returnedMessageId,
        providerEventId,
        recipients,
        reportingTimestamp,
    };
}

export function sanitizeBounceDiagnostic(value: string | null): string | null {
    if (!value) return null;
    return value
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s@]+@/gi, "$1[redacted]@")
        .replace(/(user(name)?|password|pass|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[address]")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200) || null;
}

export function bounceEventFingerprint(dsn: ParsedDsn, recipient: ParsedDsnRecipient): string {
    const payload = [
        dsn.providerEventId ?? "",
        dsn.messageId ?? "",
        recipient.originalRecipient ?? recipient.finalRecipient ?? "",
        recipient.status ?? "",
        recipient.smtpCode?.toString() ?? "",
        sanitizeBounceDiagnostic(recipient.diagnosticCode) ?? "",
    ].join("|");
    return createHash("sha256").update(payload).digest("hex");
}

export function deliveryEventFingerprint(dsn: ParsedDsn, recipient: ParsedDsnRecipient): string {
    const payload = [
        dsn.returnedMessageId ?? "",
        recipient.finalRecipient ?? "",
        recipient.action?.trim().toLowerCase() ?? "",
        recipient.status?.trim() ?? "",
        recipient.smtpCode?.toString() ?? "",
        recipient.enhancedStatus ?? "",
        sanitizeBounceDiagnostic(recipient.diagnosticCode) ?? "",
    ].join("|");
    return createHash("sha256").update(payload).digest("hex");
}

export function correlateBounceRecipient(
    dsn: ParsedDsn,
    candidates: BounceCorrelationCandidate[],
): BounceCorrelationResult {
    if (!dsn.valid) return { matched: false, ambiguous: false, candidate: null };

    const recipientEmails = new Set(
        dsn.recipients
            .flatMap((recipient) => [recipient.finalRecipient, recipient.originalRecipient])
            .filter((email): email is string => Boolean(email))
            .map((email) => email.toLowerCase()),
    );

    let matches = candidates.filter((candidate) =>
        recipientEmails.has(candidate.email.trim().toLowerCase()));

    if (dsn.messageId) {
        const messageMatches = matches.filter((candidate) =>
            candidate.providerMessageId === dsn.messageId);
        if (messageMatches.length > 0) matches = messageMatches;
    }

    if (matches.length === 1) {
        return { matched: true, ambiguous: false, candidate: matches[0] };
    }
    if (matches.length > 1) {
        return { matched: false, ambiguous: true, candidate: null };
    }
    return { matched: false, ambiguous: false, candidate: null };
}
