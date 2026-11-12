import "dotenv/config";
import { seedSuperAdmin, SuperAdminSeedError } from "../src/app/scripts/seedSuperAdmin";
import { prisma } from "../src/app/lib/prisma";

async function main(): Promise<void> {
    const result = await seedSuperAdmin();
    console.info(result === "already-exists" ? "Already admin exists" : "Admin created successfully");
}

void main()
    .catch((error: unknown) => {
        const safeMessage = error instanceof SuperAdminSeedError
            ? error.message
            : "Seed operation could not be completed.";
        console.error(safeMessage);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            await prisma.$disconnect();
        } catch {
            console.error("Super Admin seed database cleanup failed.");
            process.exitCode = 1;
        }
    });
