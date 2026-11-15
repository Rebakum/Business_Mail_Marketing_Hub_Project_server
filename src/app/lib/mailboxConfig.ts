import { z } from "zod";
import { mailboxPortPolicy, normalizeMailboxHostname } from "./mailboxNetwork";

const mailboxConnectionConfigSchema = z.object({
    host: z.string().transform((host, context) => {
        const normalized = normalizeMailboxHostname(host);
        if (!normalized) {
            context.addIssue({ code: "custom", message: "Host must be a valid public DNS hostname." });
            return z.NEVER;
        }
        return normalized;
    }),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    username: z.string().trim().min(1).max(320),
    saveToSent: z.boolean().optional(),
    smtp: z.object({
        host: z.string().transform((host, context) => {
            const normalized = normalizeMailboxHostname(host);
            if (!normalized) {
                context.addIssue({ code: "custom", message: "Host must be a valid public DNS hostname." });
                return z.NEVER;
            }
            return normalized;
        }),
        port: z.number().int().min(1).max(65535),
        secure: z.boolean(),
        username: z.string().trim().min(1).max(320).optional(),
    }).strict().optional(),
}).strict().superRefine((config, context) => {
    if (!mailboxPortPolicy("IMAP", config.port, config.secure)) {
        context.addIssue({
            code: "custom",
            path: ["port"],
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

export class MailboxConfigurationError extends Error {
    constructor(message = "Mailbox connection configuration is invalid.") {
        super(message);
        this.name = "MailboxConfigurationError";
    }
}

export function validateMailboxConnectionConfig(input: unknown, provider?: string): MailboxConnectionConfig {
    const result = mailboxConnectionConfigSchema.safeParse(input);
    if (!result.success) {
        throw new MailboxConfigurationError();
    }

    const managedSentDomains = [
        "gmail.com",
        "googlemail.com",
        "outlook.com",
        "office365.com",
    ];
    const managedProvider = /^(gmail|googlemail|outlook|office365|microsoft365)$/i.test(provider ?? "");
    const hostSavesSentMail = (host: string | undefined) => {
        const normalizedHost = host?.toLowerCase() ?? "";
        return managedSentDomains.some((domain) =>
            normalizedHost === domain || normalizedHost.endsWith(`.${domain}`),
        );
    };
    const providerSavesSentMail = managedProvider ||
        hostSavesSentMail(result.data.host) ||
        hostSavesSentMail(result.data.smtp?.host);
    return {
        ...result.data,
        saveToSent: result.data.saveToSent ?? !providerSavesSentMail,
        ...(result.data.smtp
            ? {
                smtp: {
                    ...result.data.smtp,
                },
            }
            : {}),
    };
}
