import { seedSuperAdmin } from "./seedSuperAdmin";
import { prisma } from "../lib/prisma";

async function main() {
    try {
        const result = await seedSuperAdmin();
        console.info(result === "already-provisioned"
            ? "Super Admin already provisioned; no changes made."
            : "Super Admin provisioning completed.");
    } catch (error) {
        console.error("Super Admin provisioning failed.", {
            errorName: error instanceof Error ? error.name : "UnknownError",
        });
        process.exitCode = 1;
    } finally {
        try {
            await prisma.$disconnect();
        } catch (error) {
            console.error("Provisioning database cleanup failed.", {
                errorName: error instanceof Error ? error.name : "UnknownError",
            });
            process.exitCode = 1;
        }
    }
}

void main();
