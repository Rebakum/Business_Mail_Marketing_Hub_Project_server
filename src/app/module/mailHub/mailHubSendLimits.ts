export interface CampaignSendLimitSettings {
    dailySendLimit: number | null;
    ratePerMinute: number | null;
}

export interface CampaignSendLimitDefaults {
    customerDailySendLimit: number;
    customerRatePerMinute: number;
    staffRatePerMinute: number;
}

export function usesCustomerMailHubLimits(
    user: { accountType?: string; platformRole?: string | null } | null | undefined,
): boolean {
    return user?.accountType === "CUSTOMER" ||
        (user?.accountType === "STAFF" && user.platformRole === "SUPER_ADMIN");
}

export function resolveCampaignSendLimits(
    settings: CampaignSendLimitSettings | null,
    isCustomerWorkspace: boolean,
    defaults: CampaignSendLimitDefaults,
): CampaignSendLimitSettings {
    if (isCustomerWorkspace) {
        return {
            dailySendLimit: Math.min(
                settings?.dailySendLimit ?? defaults.customerDailySendLimit,
                defaults.customerDailySendLimit,
            ),
            ratePerMinute: Math.min(
                settings?.ratePerMinute ?? defaults.customerRatePerMinute,
                defaults.customerRatePerMinute,
            ),
        };
    }

    return {
        dailySendLimit: settings?.dailySendLimit ?? null,
        ratePerMinute: settings?.ratePerMinute ?? defaults.staffRatePerMinute,
    };
}
