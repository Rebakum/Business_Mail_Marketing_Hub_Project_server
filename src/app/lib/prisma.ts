import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { envVars } from "../config/env";
import { PrismaClient } from "../../../prisma/generated/prisma/client";

const databaseUrl = new URL(envVars.DATABASE_URL);
databaseUrl.searchParams.set(
    "sslmode",
    envVars.NODE_ENV === "production" ? "verify-full" : "disable",
);

const adapter = new PrismaPg({ connectionString: databaseUrl.toString() });
const prisma = new PrismaClient({ adapter });

export { prisma };