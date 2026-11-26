import { Request, Response } from "express";
import {
    campaignTrackingService,
    createCampaignTrackingService,
    hashCampaignTrackingToken,
} from "./campaignTracking.service";

const TRANSPARENT_GIF = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");

function errorType(error: unknown): string {
    if (!(error instanceof Error)) return "UnknownError";
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.constructor.name)
        ? error.constructor.name
        : "Error";
}

function noStore(res: Response): void {
    res.setHeader("Cache-Control", "no-store");
}

function sendPixel(req: Request, res: Response): void {
    res.setHeader("Content-Type", "image/gif");
    res.setHeader("Content-Length", String(TRANSPARENT_GIF.byteLength));
    if (req.method === "HEAD") {
        res.status(200).end();
        return;
    }
    res.status(200).send(TRANSPARENT_GIF);
}

function sendNotFound(res: Response): void {
    res.status(404).type("text/plain").send("Not found");
}

function getRouteParameter(req: Request, name: string): string {
    const value = req.params[name];
    return typeof value === "string" ? value : "";
}

export function createCampaignTrackingController(
    service: ReturnType<typeof createCampaignTrackingService> = campaignTrackingService,
    log: (message: string, metadata: { eventType: string; errorType: string }) => void = (message, metadata) => {
        console.error(message, metadata);
    },
) {
    return {
        open: async (req: Request, res: Response): Promise<void> => {
            noStore(res);
            if (req.method !== "HEAD" && res.locals.campaignTrackingRateLimited !== true) {
                try {
                    const token = getRouteParameter(req, "token");
                    const resolved = await service.resolveRecipient(token);
                    if (resolved) {
                        await service.recordEvent({
                            token,
                            tokenHash: resolved.tokenHash,
                            recipient: resolved.recipient,
                            type: "OPEN",
                            userAgent: req.get("user-agent"),
                        });
                    }
                } catch (error) {
                    log("Campaign open tracking event could not be recorded.", {
                        eventType: "OPEN",
                        errorType: errorType(error),
                    });
                }
            }
            sendPixel(req, res);
        },
        click: async (req: Request, res: Response): Promise<void> => {
            noStore(res);
            let resolved: Awaited<ReturnType<typeof service.resolveClick>>;
            const token = getRouteParameter(req, "token");
            const linkRef = getRouteParameter(req, "linkRef");
            try {
                resolved = await service.resolveClick(token, linkRef);
            } catch (error) {
                log("Campaign click tracking link could not be resolved.", {
                    eventType: "CLICK",
                    errorType: errorType(error),
                });
                sendNotFound(res);
                return;
            }
            if (!resolved) {
                sendNotFound(res);
                return;
            }
            if (req.method !== "HEAD" && res.locals.campaignTrackingRateLimited !== true) {
                try {
                    await service.recordEvent({
                        token,
                        tokenHash: resolved.tokenHash,
                        recipient: resolved.recipient,
                        type: "CLICK",
                        linkRef,
                        userAgent: req.get("user-agent"),
                    });
                } catch (error) {
                    log("Campaign click tracking event could not be recorded.", {
                        eventType: "CLICK",
                        errorType: errorType(error),
                    });
                }
            }
            res.redirect(302, resolved.destination);
        },
    };
}

export const CampaignTrackingController = createCampaignTrackingController();

export function trackingTokenHashForRequest(token: string): string {
    return hashCampaignTrackingToken(token);
}
