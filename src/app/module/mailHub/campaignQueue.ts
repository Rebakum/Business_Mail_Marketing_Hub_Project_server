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
    workerCount: number;
    queuePaused: boolean;
}

export interface CampaignQueueAdminState {
    queueName: string;
    workerMode: typeof envVars.CAMPAIGN_WORKER_MODE;
    workerStatus: "available" | "offline";
    workerCount: number;
    queuePaused: boolean;
}

const redisUnavailableReporter = createRedisUnavailableReporter(console);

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
            retryStrategy: campaignRedisRetryDelay,
        });
        connection.on("error", (error) => {
            if (!reportRedisUnavailable(error)) {
                console.error("Campaign Redis connection error.", {
                    errorType: error instanceof Error ? error.constructor.name : "UnknownError",
                });
            }
        });
        connection.on("ready", markRedisReady);
        return connection;
    } catch {
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue is not configured.");
    }
}

export function campaignQueueRedisHost(): string {
    const url = envVars.MAILHUB_REDIS_URL ?? envVars.REDIS_URL;
    if (!url) return "unconfigured";
    try {
        return new URL(url).hostname || "unknown";
    } catch {
        return "invalid";
    }
}

export async function assertCampaignQueueAvailable(): Promise<void> {
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignQueueJob>(CAMPAIGN_QUEUE_NAME, { connection });
    let readinessTimeout: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            queue.waitUntilReady(),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(() => reject(new Error("Redis readiness timeout.")), 5_000);
            }),
        ]);
        if (await queue.isPaused()) {
            throw new AppError(
                status.SERVICE_UNAVAILABLE,
                "Campaign queue is temporarily paused globally. A server operator can resume the shared mailhub-marketing queue with npm run resume:campaign-queue from the server directory.",
            );
        }
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(status.SERVICE_UNAVAILABLE, "Campaign queue is unavailable. Try again later.", "", error);
    } finally {
        if (readinessTimeout) clearTimeout(readinessTimeout);
        await queue.close().catch(() => undefined);
        if (connection.status !== "end") await connection.quit().catch(() => connection.disconnect());
    }
}

export async function getCampaignQueueState(): Promise<CampaignQueueState> {
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignQueueJob>(CAMPAIGN_QUEUE_NAME, { connection });
    queue.on("error", reportRedisUnavailable);
    let readinessTimeout: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            queue.waitUntilReady(),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(() => reject(new Error("Redis readiness timeout.")), 5_000);
            }),
        ]);
        const [activeJobs, workerCount, queuePaused] = await Promise.all([
            queue.getActive(),
            queue.getWorkersCount(),
            queue.isPaused(),
        ]);
        return {
            activeOutboxIds: activeJobs
                .map((job: Job<CampaignQueueJob>) => job.data.outboxId)
                .filter((id) => typeof id === "string" && id.length > 0),
            workerStatus: campaignWorkerStatus(workerCount),
            workerCount,
            queuePaused,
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

async function withReadyCampaignQueue<T>(
    errorMessage: string,
    operation: (queue: Queue<CampaignQueueJob>) => Promise<T>,
): Promise<T> {
    const connection = createCampaignQueueConnection();
    const queue = new Queue<CampaignQueueJob>(CAMPAIGN_QUEUE_NAME, { connection });
    queue.on("error", reportRedisUnavailable);
    let readinessTimeout: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            queue.waitUntilReady(),
            new Promise<never>((_, reject) => {
                readinessTimeout = setTimeout(() => reject(new Error("Redis readiness timeout.")), 5_000);
            }),
        ]);
        return await operation(queue);
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(status.SERVICE_UNAVAILABLE, errorMessage, "", error);
    } finally {
        if (readinessTimeout) clearTimeout(readinessTimeout);
        await queue.close().catch(() => undefined);
        if (connection.status !== "end") await connection.quit().catch(() => connection.disconnect());
    }
}

export async function getCampaignQueueAdminState(): Promise<CampaignQueueAdminState> {
    return withReadyCampaignQueue("Campaign worker status is unavailable.", async (queue) => {
        const [workerCount, queuePaused] = await Promise.all([
            queue.getWorkersCount(),
            queue.isPaused(),
        ]);
        return {
            queueName: CAMPAIGN_QUEUE_NAME,
            workerMode: envVars.CAMPAIGN_WORKER_MODE,
            workerStatus: campaignWorkerStatus(workerCount),
            workerCount,
            queuePaused,
        };
    });
}

export async function setCampaignQueuePaused(paused: boolean): Promise<CampaignQueueAdminState> {
    return withReadyCampaignQueue("Campaign queue could not be updated.", async (queue) => {
        if (paused) await queue.pause();
        else await queue.resume();
        const [workerCount, queuePaused] = await Promise.all([
            queue.getWorkersCount(),
            queue.isPaused(),
        ]);
        return {
            queueName: CAMPAIGN_QUEUE_NAME,
            workerMode: envVars.CAMPAIGN_WORKER_MODE,
            workerStatus: campaignWorkerStatus(workerCount),
            workerCount,
            queuePaused,
        };
    });
}
