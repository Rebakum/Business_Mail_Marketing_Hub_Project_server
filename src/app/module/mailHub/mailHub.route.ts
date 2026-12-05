import { Router } from "express";
import { authenticate } from "@/app/middleware/authenticates";
import {
    requireMailHubAccess,
    requireMailHubOrganization,
} from "@/app/middleware/mailHubAccess";
import { requireSuperAdmin } from "@/app/middleware/requirePlatformRole";
import { createAuthRateLimiter } from "@/app/middleware/authRateLimiter";
import { campaignTestRateLimit } from "@/app/middleware/campaignTestRateLimiter";
import { campaignTrackingRateLimit } from "@/app/middleware/campaignTrackingRateLimiter";
import { MailboxController } from "./mailbox.controller";
import { MailMarketingController } from "./mailMarketing.controller";
import { MailHubOperationsController } from "./mailHubOperations.controller";
import { NotificationController } from "./notification.controller";
import { CampaignTrackingController } from "./campaignTracking.controller";

const router = Router();
const mailHubRateLimit = createAuthRateLimiter({
    max: 120,
    windowMs: 60_000,
    message: "Too many Mail Hub requests. Please try again later.",
});
const mailboxConnectionTestRateLimit = createAuthRateLimiter({
    max: 10,
    windowMs: 60_000,
    message: "Too many mailbox connection tests. Please try again later.",
});
const unsubscribeRateLimit = createAuthRateLimiter({
    max: 30,
    windowMs: 60_000,
    message: "Too many unsubscribe requests. Please try again later.",
});
const unsubscribePreviewRateLimit = createAuthRateLimiter({
    max: 60,
    windowMs: 60_000,
    message: "Too many unsubscribe preview requests. Please try again later.",
});
const contactVerificationPreviewRateLimit = createAuthRateLimiter({
    max: 60,
    windowMs: 60_000,
    message: "Too many email verification preview requests. Please try again later.",
});
const contactVerificationRequestRateLimit = createAuthRateLimiter({
    max: 20,
    windowMs: 60 * 60_000,
    message: "Too many email verification requests. Please try again later.",
    keySelectors: [
        (req) => req.ip || req.socket.remoteAddress || "unknown",
        (req) => typeof req.params.contactId === "string"
            ? `contact-email-verification:${req.params.contactId}`
            : null,
    ],
});
const contactVerificationConfirmationRateLimit = createAuthRateLimiter({
    max: 10,
    windowMs: 60 * 60_000,
    message: "Too many email confirmation attempts. Please try again later.",
    keySelectors: [
        (req) => req.ip || req.socket.remoteAddress || "unknown",
        (req) => typeof req.params.contactId === "string"
            ? `contact-email-verification:${req.params.contactId}`
            : null,
    ],
});

router.use((req, _res, next) => {
    req.mailHubBaseUrl = req.baseUrl;
    next();
});

router.post("/unsubscribe", unsubscribeRateLimit, MailMarketingController.unsubscribe);
router.get("/unsubscribe", unsubscribePreviewRateLimit, MailMarketingController.getUnsubscribePreview);
router.get("/t/o/:token", campaignTrackingRateLimit, CampaignTrackingController.open);
router.get("/t/c/:token/:linkRef", campaignTrackingRateLimit, CampaignTrackingController.click);
router.get(
    "/contact-email-verification",
    contactVerificationPreviewRateLimit,
    MailMarketingController.getContactEmailVerificationPreview,
);
router.post(
    "/contact-email-verification/:contactId/confirm",
    contactVerificationConfirmationRateLimit,
    MailMarketingController.confirmContactEmailVerification,
);
router.use(authenticate, requireMailHubAccess, mailHubRateLimit);
router.get("/admin/campaign-queue", requireSuperAdmin, MailHubOperationsController.getCampaignQueue);
router.get("/admin/platform-overview", requireSuperAdmin, MailHubOperationsController.getPlatformOverview);
router.get("/admin/workspaces", requireSuperAdmin, MailHubOperationsController.getPlatformWorkspaces);
router.get("/admin/workspaces/:workspaceId", requireSuperAdmin, MailHubOperationsController.getPlatformWorkspace);
router.get("/admin/deliverability", requireSuperAdmin, MailHubOperationsController.getPlatformDeliverability);
router.post("/admin/campaign-queue/pause", requireSuperAdmin, MailHubOperationsController.pauseCampaignQueue);
router.post("/admin/campaign-queue/resume", requireSuperAdmin, MailHubOperationsController.resumeCampaignQueue);
router.get("/notifications", NotificationController.list);
router.get("/notifications/unread-count", NotificationController.unreadCount);
router.patch("/notifications/read-all", NotificationController.markAllRead);
router.patch("/notifications/:notificationId/read", NotificationController.markRead);
router.delete("/notifications/:notificationId", NotificationController.remove);
router.delete("/notifications", NotificationController.clear);
router.param("organizationId", requireMailHubOrganization);

router.get("/organizations", MailboxController.listOrganizations);
router.get("/organizations/:organizationId/settings", MailMarketingController.getSettings);
router.get("/organizations/:organizationId/audit-logs", MailMarketingController.listAuditLogs);
router.put("/organizations/:organizationId/settings", MailMarketingController.putSettings);
router.get("/organizations/:organizationId/dashboard", MailMarketingController.getDashboard);
router.get("/organizations/:organizationId/campaign-analytics", MailMarketingController.getCampaignAnalytics);
router.get("/organizations/:organizationId/contacts", MailMarketingController.listContacts);
router.get("/organizations/:organizationId/contacts/export", MailMarketingController.exportContacts);
router.get("/organizations/:organizationId/suppressions", MailMarketingController.listSuppressions);
router.post("/organizations/:organizationId/suppressions", MailMarketingController.addSuppression);
router.delete("/organizations/:organizationId/suppressions/:suppressionId", MailMarketingController.removeSuppression);
router.post("/organizations/:organizationId/contacts", MailMarketingController.createContact);
router.post("/organizations/:organizationId/contacts/import", MailMarketingController.importContacts);
router.patch("/organizations/:organizationId/contacts/:contactId", MailMarketingController.updateContact);
router.post(
    "/organizations/:organizationId/contacts/:contactId/email-verification",
    contactVerificationRequestRateLimit,
    MailMarketingController.requestContactEmailVerification,
);
router.delete("/organizations/:organizationId/contacts/:contactId", MailMarketingController.archiveContact);

router.get("/organizations/:organizationId/lists", MailMarketingController.listContactLists);
router.post("/organizations/:organizationId/lists", MailMarketingController.createContactList);
router.patch("/organizations/:organizationId/lists/:listId", MailMarketingController.updateContactList);
router.delete("/organizations/:organizationId/lists/:listId", MailMarketingController.deleteContactList);
router.get("/organizations/:organizationId/lists/:listId/contacts", MailMarketingController.listContactsInList);
router.post("/organizations/:organizationId/lists/:listId/contacts", MailMarketingController.addContactsToList);
router.delete("/organizations/:organizationId/lists/:listId/contacts/:contactId", MailMarketingController.removeContactFromList);

router.get("/organizations/:organizationId/templates", MailMarketingController.listEmailTemplates);
router.post("/organizations/:organizationId/templates", MailMarketingController.createEmailTemplate);
router.patch("/organizations/:organizationId/templates/:templateId", MailMarketingController.updateEmailTemplate);
router.delete("/organizations/:organizationId/templates/:templateId", MailMarketingController.deleteEmailTemplate);

router.get("/organizations/:organizationId/campaigns", MailMarketingController.listCampaigns);
router.post("/organizations/:organizationId/campaigns", MailMarketingController.createCampaign);
router.post("/organizations/:organizationId/campaigns/:campaignId/preview", MailMarketingController.previewCampaign);
router.get("/organizations/:organizationId/campaigns/:campaignId/recipients", MailMarketingController.listCampaignRecipients);
router.get("/organizations/:organizationId/campaigns/:campaignId/summary", MailMarketingController.getCampaignSummary);
router.post("/organizations/:organizationId/campaigns/:campaignId/retry-failed", MailMarketingController.retryFailedCampaign);
router.post("/organizations/:organizationId/campaigns/:campaignId/recipients/:recipientId/retry", MailMarketingController.retryCampaignRecipient);
router.post("/organizations/:organizationId/campaigns/:campaignId/queue", MailMarketingController.queueCampaign);
router.post(
    "/organizations/:organizationId/campaigns/:campaignId/test",
    campaignTestRateLimit,
    MailMarketingController.sendCampaignTestEmail,
);
router.post("/organizations/:organizationId/campaigns/:campaignId/cancel", MailMarketingController.cancelCampaign);
router.post("/organizations/:organizationId/campaigns/:campaignId/pause", MailMarketingController.pauseCampaign);
router.post("/organizations/:organizationId/campaigns/:campaignId/resume", MailMarketingController.resumeCampaign);
router.get("/organizations/:organizationId/campaigns/:campaignId", MailMarketingController.getCampaign);
router.patch("/organizations/:organizationId/campaigns/:campaignId", MailMarketingController.updateCampaign);

router.post("/organizations/:organizationId/mailboxes", MailboxController.create);
router.get("/organizations/:organizationId/mailboxes", MailboxController.list);
router.get("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.get);
router.patch("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.update);
router.delete("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.delete);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/drafts", MailboxController.listDrafts);
router.post("/organizations/:organizationId/mailboxes/:mailboxId/drafts", MailboxController.createDraft);
router.get(
    "/organizations/:organizationId/mailboxes/:mailboxId/drafts/:draftId",
    MailboxController.getDraft,
);
router.put(
    "/organizations/:organizationId/mailboxes/:mailboxId/drafts/:draftId",
    MailboxController.updateDraft,
);
router.delete(
    "/organizations/:organizationId/mailboxes/:mailboxId/drafts/:draftId",
    MailboxController.deleteDraft,
);
router.post(
    "/organizations/:organizationId/mailboxes/:mailboxId/test-connection",
    mailboxConnectionTestRateLimit,
    MailboxController.testConnection,
);
router.post(
    "/organizations/:organizationId/mailboxes/:mailboxId/test-smtp",
    mailboxConnectionTestRateLimit,
    MailboxController.testSmtpConnection,
);
router.post("/organizations/:organizationId/mailboxes/:mailboxId/send", MailboxController.sendEmail);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders", MailboxController.listFolders);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/counts", MailboxController.getCounts);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages", MailboxController.listMessages);
router.patch(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/read",
    MailboxController.markManyRead,
);
router.patch(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/unread",
    MailboxController.markManyUnread,
);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid", MailboxController.getMessage);
router.get(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid/attachments/:attachmentIndex",
    MailboxController.getMessageAttachment,
);
router.patch(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid/read",
    MailboxController.markRead,
);
router.patch(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid/unread",
    MailboxController.markUnread,
);
router.post(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid/move",
    MailboxController.moveMessage,
);
router.delete(
    "/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid",
    MailboxController.deleteMessage,
);

export const MailHubRouter = router;
