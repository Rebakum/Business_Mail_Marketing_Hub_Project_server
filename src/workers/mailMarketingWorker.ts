import { startCampaignWorker } from "@/app/module/mailHub/mailMarketing.queue";
import { safeCampaignWorkerStartupMessage } from "@/app/module/mailHub/campaignWorkerPolicy";

async function main() {
    try {
        const worker = await startCampaignWorker("separate");
        let stopping = false;
        const close = async () => {
            if (stopping) return;
            stopping = true;
            try {
                await worker.close();
                process.exitCode = 0;
            } catch (error) {
                console.error("Campaign worker shutdown failed.", {
                    errorType: error instanceof Error ? error.constructor.name : "UnknownError",
                });
                process.exitCode = 1;
            }
        };
        process.once("SIGINT", () => { void close(); });
        process.once("SIGTERM", () => { void close(); });
    } catch (error) {
        const message = safeCampaignWorkerStartupMessage(error);
        console.error(message, {
            errorType: error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.constructor.name)
                ? error.constructor.name
                : "UnknownError",
        });
        process.exitCode = 1;
    }
}

void main();
