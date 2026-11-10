
import { app } from "./app";
import { envVars } from "./app/config/env";
import { prisma } from "./app/lib/prisma";
import { initializeServer } from "./app/lib/startup";
import { once } from "node:events";

const port = envVars.PORT || 5000;

void initializeServer(
    async () => {
        await prisma.$queryRaw`SELECT 1`;
    },
    async () => {
        const server = app.listen(port);
        await once(server, "listening");
        console.info("HTTP server is listening.", { port });
    },
).catch(() => {
    process.exitCode = 1;
});

// Required export for Vercel serverless
export default app;