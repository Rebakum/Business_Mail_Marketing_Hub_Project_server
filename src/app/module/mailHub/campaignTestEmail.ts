import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { prisma } from "@/app/lib/prisma";
import {
    createCampaignEmailProvider,
    type CampaignEmailProvider,
    type CampaignEmailResult,
} from "./campaignEmailProvider";
import { MailboxEmailService } from "./mailbox.email.service";
import {
    renderCampaignEmail,
    sanitizeMarketingTemplateHtml,
} from "./mailMarketing.service";

const TEST_UNSUBSCRIBE_URL = "https://example.invalid/test-unsubscribe?test=true";

interface CampaignTestTemplate {
    subject: string;
    bodyHtml: string;
    bodyText: string | null;
}

interface CampaignTestRecord {
    id: string;
    subjectLine: string | null;
    mailboxId: string | null;
    emailTemplate: CampaignTestTemplate | null;
}

interface CampaignTestMailbox {
    id: string;
}

interface CampaignTestEmailDependencies {
    requiresSmtpVerification: boolean;
    findCampaign(organizationId: string, campaignId: string): Promise<CampaignTestRecord | null>;
    findMailbox(organizationId: string, mailboxId: string): Promise<CampaignTestMailbox | null>;
    verifySmtpConnection(organizationId: string, mailboxId: string): Promise<unknown>;
    send(
        organizationId: string,
        mailboxId: string,
        input: {
            to: string[];
            subject: string;
            html: string;
            text: string;
            marketingUnsubscribeUrl: string;
        },
        options: { saveToSent: false },
    ): Promise<CampaignEmailResult>;
}

export function createCampaignTestEmailService(dependencies: CampaignTestEmailDependencies) {
    return async function sendCampaignTestEmail(
        organizationId: string,
        campaignId: string,
        to: string,
    ): Promise<{ submitted: true }> {
        let campaign: CampaignTestRecord | null;
        try {
            campaign = await dependencies.findCampaign(organizationId, campaignId);
        } catch {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "CAMPAIGN_TEST_UNAVAILABLE");
        }
        if (!campaign) throw new AppError(status.NOT_FOUND, "CAMPAIGN_NOT_FOUND");
        if (!campaign.mailboxId) {
            throw new AppError(status.CONFLICT, "CAMPAIGN_TEST_MAILBOX_REQUIRED");
        }
        if (!campaign.emailTemplate) {
            throw new AppError(status.CONFLICT, "CAMPAIGN_TEST_BODY_REQUIRED");
        }

        const sanitizedBody = sanitizeMarketingTemplateHtml(campaign.emailTemplate.bodyHtml);
        const visibleBody = campaign.emailTemplate.bodyText?.trim() ||
            sanitizedBody
                .replace(/<[^>]*>/g, "")
                .replace(/&nbsp;|&#160;/gi, " ")
                .trim();
        if (!visibleBody && !/<img\b/i.test(sanitizedBody)) {
            throw new AppError(status.CONFLICT, "CAMPAIGN_TEST_BODY_REQUIRED");
        }

        const rendered = renderCampaignEmail(
            campaign.emailTemplate,
            campaign.subjectLine,
            { firstName: "Test Recipient", email: to, company: "Test Company" },
            TEST_UNSUBSCRIBE_URL,
            { test: true },
        );

        let mailbox: CampaignTestMailbox | null;
        try {
            mailbox = await dependencies.findMailbox(organizationId, campaign.mailboxId);
        } catch {
            throw new AppError(status.INTERNAL_SERVER_ERROR, "CAMPAIGN_TEST_UNAVAILABLE");
        }
        if (!mailbox) throw new AppError(status.NOT_FOUND, "CAMPAIGN_TEST_MAILBOX_REQUIRED");
        if (dependencies.requiresSmtpVerification) {
            try {
                await dependencies.verifySmtpConnection(organizationId, campaign.mailboxId);
            } catch {
                throw new AppError(status.CONFLICT, "CAMPAIGN_TEST_MAILBOX_UNVERIFIED");
            }
        }

        try {
            const result = await dependencies.send(organizationId, campaign.mailboxId, {
                to: [to],
                subject: rendered.subject,
                html: rendered.html,
                text: rendered.text,
                marketingUnsubscribeUrl: TEST_UNSUBSCRIBE_URL,
            }, { saveToSent: false });
            if (result.acceptedCount !== 1 || result.rejectedCount !== 0) {
                throw new Error("Campaign test recipient was not accepted.");
            }
        } catch {
            throw new AppError(status.BAD_GATEWAY, "CAMPAIGN_TEST_SUBMISSION_FAILED");
        }
        return { submitted: true };
    };
}

const campaignTestEmailService = createCampaignTestEmailService({
    requiresSmtpVerification: envVars.MAILHUB_CAMPAIGN_EMAIL_PROVIDER !== "mock",
    findCampaign: (organizationId, campaignId) => prisma.campaign.findFirst({
        where: { id: campaignId, organizationId },
        select: {
            id: true,
            subjectLine: true,
            mailboxId: true,
            emailTemplate: {
                select: { subject: true, bodyHtml: true, bodyText: true },
            },
        },
    }),
    findMailbox: (organizationId, mailboxId) => prisma.mailbox.findFirst({
        where: { id: mailboxId, organizationId },
        select: { id: true },
    }),
    verifySmtpConnection: (organizationId, mailboxId) =>
        MailboxEmailService.verifyConnection(organizationId, mailboxId),
    send: (organizationId, mailboxId, input, options) => {
        const smtpProvider: CampaignEmailProvider = {
            send: (...args) => MailboxEmailService.send(...args),
        };
        return createCampaignEmailProvider(envVars, smtpProvider).send(
            organizationId,
            mailboxId,
            { mode: "new", ...input },
            options,
        );
    },
});

export const CampaignTestEmailService = {
    send: campaignTestEmailService,
};
