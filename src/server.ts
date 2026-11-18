
import { app } from "./app";
import { envVars } from "./app/config/env";
import { prisma } from "./app/lib/prisma";
import { initializeServer } from "./app/lib/startup";
import { CAMPAIGN_QUEUE_NAME } from "./app/module/mailHub/campaignQueue";
import { startCampaignWorker } from "./app/module/mailHub/mailMarketing.queue";

const port = envVars.PORT || 5000;
let httpServer: ReturnType<typeof app.listen> | undefined;
let campaignWorker: { close: () => Promise<void> } | undefined;
let shutdownStarted = false;

async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.info("Server shutdown started.", { signal });
    let failed = false;
    const activeServer = httpServer;
    if (activeServer?.listening) {
        try {
            await new Promise<void>((resolve, reject) => {
                activeServer.close((error) => error ? reject(error) : resolve());
            });
        } catch (error) {
            failed = true;
            console.error("HTTP server shutdown failed.", {
                errorName: error instanceof Error ? error.name : "UnknownError",
            });
        }
    }
    try {
        await campaignWorker?.close();
    } catch (error) {
        failed = true;
        console.error("Campaign worker shutdown failed.", {
            errorName: error instanceof Error ? error.name : "UnknownError",
        });
    }
    try {
        await prisma.$disconnect();
    } catch (error) {
        failed = true;
        console.error("Database shutdown failed.", {
            errorName: error instanceof Error ? error.name : "UnknownError",
        });
    }
    if (!failed) {
        console.info("Server shutdown completed.", { signal });
    }
    process.exitCode = failed ? 1 : 0;
}

void initializeServer(
    async () => {
        await prisma.$queryRaw`SELECT 1`;
    },
    async () => {
        if (envVars.CAMPAIGN_WORKER_MODE === "embedded") {
            campaignWorker = await startCampaignWorker("embedded");
        } else {
            console.info("Campaign worker is not started by the API process.", {
                mode: envVars.CAMPAIGN_WORKER_MODE,
                queueName: CAMPAIGN_QUEUE_NAME,
            });
        }
        const server = app.listen(port);
        httpServer = server;
        await new Promise<void>((resolve, reject) => {
            server.once("listening", resolve);
            server.once("error", reject);
        });
        console.info("HTTP server is listening.", { port });
    },
).then(() => {
    process.once("SIGINT", () => { void shutdown("SIGINT"); });
    process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
}).catch(async () => {
    await campaignWorker?.close().catch((error: unknown) => {
        console.error("Campaign worker cleanup failed.", {
            errorName: error instanceof Error ? error.name : "UnknownError",
        });
    });
    process.exitCode = 1;
});

// Required export for Vercel serverless
export default app;