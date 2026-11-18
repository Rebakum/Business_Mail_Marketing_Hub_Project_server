import { AccountType, PlatformRole } from "../../../prisma/generated/prisma/enums";

export interface IAuthenticatedUser {
    userId: string;
    email: string;
    emailVerified: boolean;
    accountType: AccountType;
    platformRole: PlatformRole | null;
}