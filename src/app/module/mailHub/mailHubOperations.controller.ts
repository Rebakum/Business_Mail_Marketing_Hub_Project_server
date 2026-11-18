import { Request, Response } from "express";
import status from "http-status";
import { catchAsync } from "@/app/shared/catchAsync";
import { sendResponse } from "@/app/utils/sendResponse";
import {
    getCampaignQueueAdminState,
    setCampaignQueuePaused,
} from "./campaignQueue";

function respond(res: Response, result: unknown, message: string, code: number = status.OK) {
    sendResponse(res, { httpStatusCode: code, success: true, message, result });
}

export const MailHubOperationsController = {
    getCampaignQueue: catchAsync(async (_req: Request, res: Response) => {
        respond(
            res,
            await getCampaignQueueAdminState(),
            "Campaign queue status retrieved successfully.",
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
