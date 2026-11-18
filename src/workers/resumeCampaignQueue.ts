import { Queue } from "bullmq";
import { envVars } from "@/app/config/env";
import {
    CAMPAIGN_QUEUE_NAME,
    createCampaignQueueConnection,
} from "@/app/module/mailHub/campaignQueue";

function safeErrorType(error: unknown): string {
    if (!(error instanceof Error)) return "UnknownError";
    const type = error.constructor.name;
    return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(type) ? type : "Error";
}

async function main(): Promise<void> {
    const connection = createCampaignQueueConnection();
    const queue = new Queue(CAMPAIGN_QUEUE_NAME, { connection });
    try {
        await queue.waitUntilReady();
        await queue.resume();
        console.info("Campaign queue resumed.", {
            queueName: CAMPAIGN_QUEUE_NAME,
            mode: envVars.NODE_ENV,
            counts: await queue.getJobCounts(
                "waiting",
                "active",
                "delayed",
                "failed",
                "completed",
                "waiting-children",
            ),
        });
    } finally {
        await queue.close().catch(() => undefined);
        if (connection.status !== "end") {
            await connection.quit().catch(() => connection.disconnect());
        }
    }
}

void main().catch((error: unknown) => {
    console.error("Campaign queue resume failed.", { errorType: safeErrorType(error) });
    process.exitCode = 1;
});
