
import { app, setStartupReady } from "./app";
import { envVars } from "./app/config/env";
import { prisma } from "./app/lib/prisma";
import { initializeServer } from "./app/lib/startup";
import { CAMPAIGN_QUEUE_NAME } from "./app/module/mailHub/campaignQueue";
import { startCampaignWorker } from "./app/module/mailHub/mailMarketing.queue";

const host = "0.0.0.0";
const port = envVars.PORT;
let httpServer: ReturnType<typeof app.listen> | undefined;
let campaignWorker: { close: () => Promise<void> } | undefined;
let shutdownStarted = false;

setStartupReady(false);

async function shutdown(signal: "SIGINT" | "SIGTERM" | "startup-failure"): Promise<void> {
    if (shutdownStarted) return;
    shutdownStarted = true;
    setStartupReady(false);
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
    process.exitCode = failed || signal === "startup-failure" ? 1 : 0;
}

process.once("SIGINT", () => { void shutdown("SIGINT"); });
process.once("SIGTERM", () => { void shutdown("SIGTERM"); });

void initializeServer(
    async () => {
        const server = app.listen(port, host);
        httpServer = server;
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => reject(error);
            server.once("error", onError);
            server.once("listening", () => {
                server.off("error", onError);
                console.info("HTTP server is listening.", { host, port });
                resolve();
            });
        });
    },
    async () => {
        console.info("Checking required database connection.");
        try {
            await prisma.$queryRaw`SELECT 1`;
        } catch (error) {
            console.error("Required database connection failed.", {
                errorName: error instanceof Error ? error.name : "UnknownError",
                errorCode:
                    error && typeof error === "object" && "code" in error &&
                    typeof error.code === "string"
                        ? error.code
                        : undefined,
            });
            throw error;
        }
        console.info("Required database connection is ready.");

        if (envVars.CAMPAIGN_WORKER_MODE === "embedded") {
            campaignWorker = await startCampaignWorker("embedded");
        } else {
            console.info("Campaign worker is not started by the API process.", {
                mode: envVars.CAMPAIGN_WORKER_MODE,
                queueName: CAMPAIGN_QUEUE_NAME,
            });
        }
        setStartupReady(true);
    },
).catch(async (error: unknown) => {
    console.error("Server startup failed.", {
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorCode:
            error && typeof error === "object" && "code" in error &&
            typeof error.code === "string"
                ? error.code
                : undefined,
    });
    process.exitCode = 1;
    await shutdown("startup-failure");
});

// Required export for Vercel serverless
export default app;