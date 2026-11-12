import { isIP } from "node:net";
import { z } from "zod";

const hostnamePattern =
    /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;

const mailboxConnectionConfigSchema = z.object({
    host: z.string().trim().min(1).max(253).refine(
        (host) => isIP(host) !== 0 || hostnamePattern.test(host),
        "Host must be a valid hostname or IP address.",
    ),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    username: z.string().trim().min(1).max(320),
    smtp: z.object({
        host: z.string().trim().min(1).max(253).refine(
            (host) => isIP(host) !== 0 || hostnamePattern.test(host),
            "Host must be a valid hostname or IP address.",
        ),
        port: z.number().int().min(1).max(65535),
        secure: z.boolean(),
        username: z.string().trim().min(1).max(320).optional(),
    }).strict().optional(),
}).strict();

export type MailboxConnectionConfig = z.infer<typeof mailboxConnectionConfigSchema>;
export type MailboxSmtpConnectionConfig = NonNullable<MailboxConnectionConfig["smtp"]>;

export class MailboxConfigurationError extends Error {
    constructor(message = "Mailbox connection configuration is invalid.") {
        super(message);
        this.name = "MailboxConfigurationError";
    }
}

export function validateMailboxConnectionConfig(input: unknown): MailboxConnectionConfig {
    const result = mailboxConnectionConfigSchema.safeParse(input);
    if (!result.success) {
        throw new MailboxConfigurationError();
    }

    return {
        ...result.data,
        host: result.data.host.toLowerCase(),
        ...(result.data.smtp
            ? {
                smtp: {
                    ...result.data.smtp,
                    host: result.data.smtp.host.toLowerCase(),
                },
            }
            : {}),
    };
}
