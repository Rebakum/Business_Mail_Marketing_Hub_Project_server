import { startCampaignWorker } from "@/app/module/mailHub/mailMarketing.queue";

async function main() {
    try {
        const worker = await startCampaignWorker();
        const close = async () => {
            await worker.close();
            process.exitCode = 0;
        };
        process.once("SIGINT", () => { void close(); });
        process.once("SIGTERM", () => { void close(); });
    } catch (error) {
        console.error("Campaign delivery worker could not start.", {
            errorType: error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.constructor.name)
                ? error.constructor.name
                : "UnknownError",
        });
        process.exitCode = 1;
    }
}

void main();
