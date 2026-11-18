import { z } from "zod";
import { mailboxPortPolicy, normalizeMailboxHostname } from "./mailboxNetwork";

function hostnameSchema(protocol: "IMAP" | "SMTP") {
    return z.string().transform((host, context) => {
        const normalized = normalizeMailboxHostname(host);
        if (!normalized) {
            context.addIssue({
                code: "custom",
                message: `${protocol} host must be a valid public DNS hostname.`,
            });
            return z.NEVER;
        }
        return normalized;
    });
}

const protocolConfigSchema = (protocol: "IMAP" | "SMTP") => z.object({
    host: hostnameSchema(protocol),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    username: z.string().trim().min(1).max(320).optional(),
}).strict();

const mailboxConnectionConfigSchema = z.object({
    username: z.string().trim().min(1).max(320),
    saveToSent: z.boolean().optional(),
    imap: protocolConfigSchema("IMAP").optional(),
    smtp: protocolConfigSchema("SMTP").optional(),
}).strict().superRefine((config, context) => {
    if (!config.imap && !config.smtp) {
        context.addIssue({
            code: "custom",
            message: "Configure IMAP, SMTP, or both for this mailbox.",
        });
    }
    if (config.imap && !mailboxPortPolicy("IMAP", config.imap.port, config.imap.secure)) {
        context.addIssue({
            code: "custom",
            path: ["imap", "port"],
            message: "IMAP must use port 993 with implicit TLS or port 143 with STARTTLS.",
        });
    }
    if (config.smtp && !mailboxPortPolicy("SMTP", config.smtp.port, config.smtp.secure)) {
        context.addIssue({
            code: "custom",
            path: ["smtp", "port"],
            message: "SMTP must use port 465 with implicit TLS or port 587 with STARTTLS.",
        });
    }
});

export type MailboxConnectionConfig = z.infer<typeof mailboxConnectionConfigSchema>;
export type MailboxSmtpConnectionConfig = NonNullable<MailboxConnectionConfig["smtp"]>;
export type MailboxImapConnectionConfig = NonNullable<MailboxConnectionConfig["imap"]>;

export class MailboxConfigurationError extends Error {
    constructor(message = "Mailbox connection configuration is invalid.") {
        super(message);
        this.name = "MailboxConfigurationError";
    }
}

function normalizeLegacyMailboxConfig(input: unknown): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input)) return input;
    const config = input as Record<string, unknown>;
    const hasLegacyImapFields = ["host", "port", "secure"].some((key) => key in config);
    if (!hasLegacyImapFields) return input;
    if ("imap" in config) {
        throw new MailboxConfigurationError("IMAP settings are invalid.");
    }

    const { host, port, secure, ...rest } = config;
    return { ...rest, imap: { host, port, secure } };
}

export function validateMailboxConnectionConfig(input: unknown): MailboxConnectionConfig {
    const result = mailboxConnectionConfigSchema.safeParse(normalizeLegacyMailboxConfig(input));
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new MailboxConfigurationError(issue?.message ?? "Mailbox connection configuration is invalid.");
    }

    return {
        ...result.data,
        saveToSent: result.data.saveToSent ?? true,
    };
}
