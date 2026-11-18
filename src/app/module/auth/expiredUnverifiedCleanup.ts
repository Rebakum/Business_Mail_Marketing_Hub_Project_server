export interface ExpiredSignupCandidate {
    id: string;
    email: string;
}

export interface ExpiredSignupCleanupTransaction {
    lockUser(userId: string): Promise<void>;
    findEligibleUser(userId: string, cutoff: Date): Promise<ExpiredSignupCandidate | null>;
    hasSessions(userId: string): Promise<boolean>;
    hasMailHubData(userId: string): Promise<boolean>;
    deleteSignupData(user: ExpiredSignupCandidate): Promise<void>;
}

export interface ExpiredSignupCleanupDatabase {
    findExpiredCandidates(cutoff: Date): Promise<ExpiredSignupCandidate[]>;
    transaction<T>(operation: (transaction: ExpiredSignupCleanupTransaction) => Promise<T>): Promise<T>;
}

export const UNVERIFIED_SIGNUP_RETENTION_MS = 48 * 60 * 60 * 1000;

export function createExpiredUnverifiedSignupCleanup(
    database: ExpiredSignupCleanupDatabase,
    now: () => number = Date.now,
) {
    return async (): Promise<void> => {
        const cutoff = new Date(now() - UNVERIFIED_SIGNUP_RETENTION_MS);
        const candidates = await database.findExpiredCandidates(cutoff);

        for (const candidate of candidates) {
            await database.transaction(async (transaction) => {
                await transaction.lockUser(candidate.id);
                const currentUser = await transaction.findEligibleUser(candidate.id, cutoff);
                if (!currentUser) return;
                if (await transaction.hasSessions(currentUser.id)) return;
                if (await transaction.hasMailHubData(currentUser.id)) return;
                await transaction.deleteSignupData(currentUser);
            });
        }
    };
}
