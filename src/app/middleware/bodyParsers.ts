import express, { type Application } from "express";

export function useBodyParsers(app: Application): void {
    app.use(
        "/api/v1/mail-hub/organizations/:organizationId/mailboxes/:mailboxId/drafts",
        express.json({ limit: "2mb" }),
    );
    app.use(
        "/api/v1/mail-hub/organizations/:organizationId/mailboxes/:mailboxId/send",
        express.json({ limit: "16mb" }),
    );
    app.use(express.json({ limit: "100kb" }));
    app.use(express.urlencoded({ extended: true, limit: "100kb" }));
}
