import { Queue, type Job } from "bullmq";
import IORedis from "ioredis";
import status from "http-status";
import { AppError } from "@/app/errorHelpers/AppError";
import { envVars } from "@/app/config/env";
import { campaignWorkerStatus } from "./campaignMetrics";
import {
    campaignRedisRetryDelay,
    createRedisUnavailableReporter,
} from "./campaignRedisPolicy";

export const CAMPAIGN_QUEUE_NAME = "mailhub-marketing";

interface CampaignQueueJob {
    outboxId: string;
}

export interface CampaignQueueState {
    activeOutboxIds: string[];
    workerStatus: "available" | "offline";
}

const redisUnavailableReporter = createRedisUnavailableReporter(envVars.NODE_ENV, console);

export function reportRedisUnavailable(error: unknown): boolean {
    return redisUnavailableReporter.report(error);
}

export function markRedisReady(): void {
    redisUnavailableReporter.markReady();
}

export function createCampaignQueueConnection() {
    const url = envVars.MAILHUB_REDIS_URL ?? envVars.REDIS_URL;
    if (!url) throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue is not configured.");
    try {
        const connection = new IORedis(url, {
            maxRetriesPerRequest: null,
            enableReadyCheck: false,
            connectTimeout: 10_000,
            ...(envVars.NODE_ENV === "development"
                ? { retryStrategy: campaignRedisRetryDelay }
                : {}),
        });
        if (envVars.NODE_ENV === "development") {
            connection.on("error", reportRedisUnavailable);
            connection.on("ready", markRedisReady);
        }
        return connection;
    } catch {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue is not configured.");
    }
}

export async function getCampaignQueueState(): Promise<CampaignQueueState> {
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignQueueJob>(CAMPAIGN_QUEUE_NAME, { connection });
    if (envVars.NODE_ENV === "development") {
        queue.on("error", reportRedisUnavailable);
    }
    let readinessTimeout: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            queue.waitUntilReady(),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(() => reject(new Error("Redis readiness timeout.")), 5_000);
            }),
        ]);
        const [activeJobs, workerCount] = await Promise.all([
            queue.getActive(),
            queue.getWorkersCount(),
        ]);
        return {
            activeOutboxIds: activeJobs
                .map((job: Job<CampaignQueueJob>) => job.data.outboxId)
                .filter((id) => typeof id === "string" && id.length > 0),
            workerStatus: campaignWorkerStatus(workerCount),
        };
    } catch {
        connection.disconnect();
        await Promise.allSettled([queue.close()]);
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign worker status is unavailable.");
    } finally {
        if (readinessTimeout) clearTimeout(readinessTimeout);
        if (connection.status !== "end") {
            await queue.close();
            await connection.quit();
        }
    }
}
