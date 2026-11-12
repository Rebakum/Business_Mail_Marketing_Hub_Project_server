import { seedSuperAdmin } from "./seedSuperAdmin";
import { prisma } from "../lib/prisma";

async function main() {
    try {
        const result = await seedSuperAdmin();
        console.info(result === "already-exists" ? "Already admin exists" : "Admin created successfully");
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
