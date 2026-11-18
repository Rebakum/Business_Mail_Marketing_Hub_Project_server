import nodemailer from "nodemailer";

export interface AuthVerificationEmailConfig {
    host?: string;
    port?: number;
    secure?: boolean;
    username?: string;
    password?: string;
    from?: string;
}

export interface AuthVerificationEmailInput {
    user: { email: string; name: string };
    url: string;
}

export function isAuthVerificationEmailConfigured(
    config: AuthVerificationEmailConfig,
): config is Required<AuthVerificationEmailConfig> {
    return Boolean(
        config.host &&
        config.port &&
        config.secure !== undefined &&
        config.username &&
        config.password &&
        config.from,
    );
}

interface VerificationMessage {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
}

type VerificationEmailTransport = (
    config: Required<AuthVerificationEmailConfig>,
    message: VerificationMessage,
) => Promise<void>;

async function sendOverSmtp(
    config: Required<AuthVerificationEmailConfig>,
    message: VerificationMessage,
): Promise<void> {
    const transport = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: { user: config.username, pass: config.password },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 10_000,
        logger: false,
        debug: false,
    });

    try {
        await transport.sendMail(message);
    } catch {
        throw new Error("Verification email could not be sent.");
    } finally {
        transport.close();
    }
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    })[character] ?? character);
}

export function createAuthVerificationEmailSender(
    config: AuthVerificationEmailConfig,
    send: VerificationEmailTransport = sendOverSmtp,
) {
    return async ({ user, url }: AuthVerificationEmailInput): Promise<void> => {
        if (!isAuthVerificationEmailConfigured(config)) {
            throw new Error("Verification email transport is not configured.");
        }

        const { host, port, secure, username, password, from } = config;
        const name = escapeHtml(user.name);
        const link = escapeHtml(url);
        await send({ host, port, secure, username, password, from }, {
            from,
            to: user.email,
            subject: "Verify your Resurpass email address",
            text: `Hello ${user.name},\n\nVerify your email address to activate your account:\n${url}`,
            html: `<p>Hello ${name},</p><p>Verify your email address to activate your account:</p><p><a href="${link}">Verify email address</a></p>`,
        });
    };
}
