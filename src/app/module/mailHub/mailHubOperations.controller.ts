import { Queue } from "bullmq";
import { Request, Response } from "express";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import { campaignWorkerStatus } from "./campaignMetrics";
import * as MarketingService from "./mailMarketing.service";
import {
    CAMPAIGN_QUEUE_NAME,
    createCampaignQueueConnection,
    getCampaignQueueAdminState,
    reportRedisUnavailable,
    setCampaignQueuePaused,
} from "./campaignQueue";

function respond(res: Response, result: unknown, message: string, code: number = status.OK) {
    sendResponse(res, { httpStatusCode: code, success: true, message, result });
}

async function getPlatformQueueOverview() {
    const connection = createCampaignQueueConnection();
    const queue = new Queue<{ outboxId: string }>(CAMPAIGN_QUEUE_NAME, { connection });
    queue.on("error", reportRedisUnavailable);
    let readinessTimeout: NodeJS.Timeout | undefined;

    try {
        await Promise.race([
            queue.waitUntilReady(),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(
                    () => reject(new Error("Redis readiness timeout.")),
                    5_000,
                );
            }),
        ]);
        const [counts, workerCount, queuePaused] = await Promise.all([
            queue.getJobCounts("waiting", "delayed", "waiting-children", "prioritized", "failed"),
            queue.getWorkersCount(),
            queue.isPaused(),
        ]);
        const pendingStates = [
            counts.waiting,
            counts.delayed,
            counts["waiting-children"],
            counts.prioritized,
        ];
        if (
            pendingStates.some((count) => typeof count !== "number") ||
            typeof counts.failed !== "number"
        ) {
            throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue counts are unavailable.");
        }
        return {
            pending: pendingStates.reduce((total, count) => total + count, 0),
            failed: counts.failed,
            queueName: CAMPAIGN_QUEUE_NAME,
            workerMode: envVars.CAMPAIGN_WORKER_MODE,
            workerStatus: campaignWorkerStatus(workerCount),
            workerCount,
            queuePaused,
        };
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue status is unavailable.", "", error);
    } finally {
        if (readinessTimeout) clearTimeout(readinessTimeout);
        await queue.close().catch(() => undefined);
        if (connection.status !== "end") {
            await connection.quit().catch(() => connection.disconnect());
        }
    }
}

export const MailHubOperationsController = {
    getCampaignQueue: catchAsync(async (_req: Request, res: Response) => {
        respond(
            res,
            await getCampaignQueueAdminState(),
            "Campaign queue status retrieved successfully.",
        );
    }),

    getPlatformOverview: catchAsync(async (_req: Request, res: Response) => {
        const [analytics, queue] = await Promise.all([
            MarketingService.getPlatformOverview(),
            getPlatformQueueOverview(),
        ]);
        respond(
            res,
            { ...analytics, queue },
            "Platform overview retrieved successfully.",
        );
    }),

    pauseCampaignQueue: catchAsync(async (_req: Request, res: Response) => {
        respond(
            res,
            await setCampaignQueuePaused(true),
            "Campaign queue paused.",
        );
    }),

    resumeCampaignQueue: catchAsync(async (_req: Request, res: Response) => {
        respond(
            res,
            await setCampaignQueuePaused(false),
            "Campaign queue resumed.",
        );
    }),
};
