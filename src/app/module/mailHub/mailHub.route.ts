import { Router } from "express";
import { authenticate } from "@/app/middleware/authenticates";
import { requireSuperAdmin } from "@/app/middleware/requirePlatformRole";
import { MailboxController } from "./mailbox.controller";

const router = Router();

router.use(authenticate, requireSuperAdmin);

router.post("/organizations/:organizationId/mailboxes", MailboxController.create);
router.get("/organizations/:organizationId/mailboxes", MailboxController.list);
router.get("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.get);
router.patch("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.update);
router.delete("/organizations/:organizationId/mailboxes/:mailboxId", MailboxController.delete);
router.post("/organizations/:organizationId/mailboxes/:mailboxId/test-connection", MailboxController.testConnection);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders", MailboxController.listFolders);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages", MailboxController.listMessages);
router.get("/organizations/:organizationId/mailboxes/:mailboxId/folders/:folder/messages/:uid", MailboxController.getMessage);

export const MailHubRouter = router;
