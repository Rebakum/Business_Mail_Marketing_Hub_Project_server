import { Router } from "express";
import { authenticate } from "@/app/middleware/authenticates";
import { requireSuperAdmin } from "@/app/middleware/requirePlatformRole";
import { createAuthRateLimiter } from "@/app/middleware/authRateLimiter";
import { MailboxController } from "./mailbox.controller";
import { MailMarketingController } from "./mailMarketing.controller";

const router = Router();
const mailHubRateLimit = createAuthRateLimiter({
    max: 120,
    windowMs: 60_000,
    message: "Too many Mail Hub requests. Please try again later.",
});
const unsubscribeRateLimit = createAuthRateLimiter({
    max: 30,
    windowMs: 60_000,
    message: "Too many unsubscribe requests. Please try again later.",
});

router.post("/unsubscribe", unsubscribeRateLimit, MailMarketingController.unsubscribe);
router.use(authenticate, requireSuperAdmin, mailHubRateLimit);

router.get("/organizations", MailboxController.listOrganizations);
router.get("/organizations/:organizationId/contacts", MailMarketingController.listContacts);
router.post("/organizations/:organizationId/contacts", MailMarketingController.createContact);
router.post("/organizations/:organizationId/contacts/import", MailMarketingController.importContacts);
router.patch("/organizations/:organizationId/contacts/:contactId", MailMarketingController.updateContact);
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
router.post("/organizations/:organizationId/campaigns/:campaignId/queue", MailMarketingController.queueCampaign);
router.get("/organizations/:organizationId/campaigns/:campaignId", MailMarketingController.getCampaign);
router.patch("/organizations/:organizationId/campaigns/:campaignId", MailMarketingController.updateCampaign);

router.post("/organizations/:organizationId/mailboxes", MailboxController.create);
router.get("/organizations/:organizationId/mailboxes", MailboxController.list);
router.get("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.get);
router.patch("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.update);
router.delete("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.delete);
router.post("/organizations/:organizationId/mailboxes/:mailboxId/test-connection", MailboxController.testConnection);
router.post("/organizations/:organizationId/mailboxes/:mailboxId/test-smtp", MailboxController.testSmtpConnection);
router.post("/organizations/:organizationId/mailboxes/:mailboxId/send", MailboxController.sendEmail);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders", MailboxController.listFolders);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages", MailboxController.listMessages);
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
