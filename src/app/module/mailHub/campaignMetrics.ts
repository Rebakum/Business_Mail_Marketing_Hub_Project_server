const QUEUED_RECIPIENT_STATUSES = ["PENDING", "QUEUED", "PROCESSING", "RETRYING"] as const;
const SUBMITTED_RECIPIENT_STATUSES = ["SENT", "OPENED", "CLICKED", "REPLIED"] as const;
const FAILED_RECIPIENT_STATUSES = ["FAILED", "BOUNCED"] as const;
const DELIVERY_STATUS_ORDER = [
    "SMTP_ACCEPTED",
    "DELIVERED",
    "BOUNCED",
    "FAILED",
    "UNKNOWN",
    "DSN_REPORTED_DELIVERED",
    "PROVIDER_VERIFIED_DELIVERED",
    "DELAYED",
] as const;

export type CampaignWorkerStatus = "available" | "offline" | "unavailable";

export interface DashboardAttentionItem {
    id: string;
    type: "failed-emails" | "campaign-snapshot" | "campaign-stalled" | "worker-status" | "mailbox-login" | "dashboard-data";
    title: string;
    description: string;
    actionLabel: string;
    href: string;
}

export function campaignWorkerStatus(workerCount: number): "available" | "offline" {
    return workerCount > 0 ? "available" : "offline";
}

export function buildDashboardAttentionItems(input: {
    failedCount: number;
    campaignsMissingSnapshots: Array<{ id: string; name: string }>;
    stalledCampaigns: Array<{ id: string; name: string; status: string }>;
    workerStatus: CampaignWorkerStatus;
    pendingCampaignCount: number;
    mailboxes: Array<{ id: string; email: string; connectionStatus: string }>;
    degradedMetrics: string[];
}): DashboardAttentionItem[] {
    const items: DashboardAttentionItem[] = [
        ...(input.failedCount > 0 ? [{
            id: "failed-emails",
            type: "failed-emails" as const,
            title: "Campaign deliveries failed",
            description: `${input.failedCount} campaign emails failed delivery.`,
            actionLabel: "Review campaigns",
            href: "/mail-hub/campaigns",
        }] : []),
        ...input.campaignsMissingSnapshots.map((campaign) => ({
            id: `campaign-snapshot-${campaign.id}`,
            type: "campaign-snapshot" as const,
            title: "Campaign needs review",
            description: `${campaign.name} has no recipient snapshot; delivery statistics cannot be confirmed.`,
            actionLabel: "Review campaign",
            href: `/mail-hub/campaigns/${encodeURIComponent(campaign.id)}`,
        })),
        ...(input.workerStatus === "available" ? input.stalledCampaigns.map((campaign) => ({
            id: `campaign-stalled-${campaign.id}`,
            type: "campaign-stalled" as const,
            title: "Campaign delivery is stalled",
            description: `${campaign.name} has been ${campaign.status === "QUEUED" ? "queued" : "scheduled"} past its start time for more than 3 minutes without progress.`,
            actionLabel: "Review campaign",
            href: `/mail-hub/campaigns/${encodeURIComponent(campaign.id)}`,
        })) : []),
        ...(input.workerStatus === "unavailable" ? [{
            id: "campaign-worker-unavailable",
            type: "worker-status" as const,
            title: "Campaign worker status unavailable",
            description: "Redis could not confirm whether a delivery worker is connected.",
            actionLabel: "Review campaign queue",
            href: "/mail-hub/campaigns",
        }] : input.workerStatus === "offline" ? [{
            id: "campaign-worker-offline",
            type: "worker-status" as const,
            title: "Campaign worker is not connected",
            description: input.pendingCampaignCount > 0
                ? `${input.pendingCampaignCount} queued or scheduled campaign${input.pendingCampaignCount === 1 ? " is" : "s are"} waiting for a worker.`
                : "Campaigns will wait in the queue until a delivery worker connects.",
            actionLabel: "Review campaign queue",
            href: "/mail-hub/campaigns",
        }] : []),
        ...input.mailboxes
            .filter((mailbox) => ["AUTH_FAILED", "ERROR", "DISCONNECTED"].includes(mailbox.connectionStatus))
            .map((mailbox) => ({
                id: `mailbox-${mailbox.id}`,
                type: "mailbox-login" as const,
                title: "Mailbox connection needs attention",
                description: `${mailbox.email} is not connected.`,
                actionLabel: "Review mailbox",
                href: "/mail-hub/email-accounts",
            })),
    ];
    const degradedLabels: Record<string, string> = {
        eligibleContacts: "Eligible-contact count",
        suppressedContacts: "Suppression count",
        campaignsThisMonth: "Campaign count",
        submittedToday: "Today's submitted count",
        sendingHistory: "Campaign performance chart",
        mailboxHealth: "Mailbox status",
        suppressionSummary: "Suppression breakdown",
        providerDailyLimit: "Provider sending limit",
        runningCampaign: "Sending-now campaign totals",
    };
    for (const [metric, label] of Object.entries(degradedLabels)) {
        if (!input.degradedMetrics.includes(metric)) continue;
        items.push({
            id: `dashboard-metric-${metric}`,
            type: "dashboard-data",
            title: `${label} unavailable`,
            description: "This dashboard value could not be loaded. Retry the affected section.",
            actionLabel: "Open dashboard",
            href: "/mail-hub",
        });
    }
    return items;
}

export interface CampaignStatusCount {
    campaignId: string;
    status: string;
    count: number;
}

export interface CampaignDeliveryStatusCount {
    status: string;
    count: number;
}

export function campaignDeliveryStatusCounts(
    rows: CampaignDeliveryStatusCount[],
) {
    const counts = new Map(rows.map(({ status, count }) => [status, count]));
    return {
        UNKNOWN: counts.get("UNKNOWN") ?? 0,
        SMTP_ACCEPTED: counts.get("SMTP_ACCEPTED") ?? 0,
        DELIVERED: counts.get("DELIVERED") ?? 0,
        BOUNCED: counts.get("BOUNCED") ?? 0,
        FAILED: counts.get("FAILED") ?? 0,
        DSN_REPORTED_DELIVERED: counts.get("DSN_REPORTED_DELIVERED") ?? 0,
        PROVIDER_VERIFIED_DELIVERED: counts.get("PROVIDER_VERIFIED_DELIVERED") ?? 0,
        DELAYED: counts.get("DELAYED") ?? 0,
    };
}

export function campaignEngagementRates(
    uniqueOpens: number,
    uniqueClicks: number,
    accepted: number,
    hardBounced: number,
) {
    const denominator = Math.max(accepted - hardBounced, 0);
    return {
        denominator,
        opens: denominator > 0 ? uniqueOpens / denominator : null,
        clicks: denominator > 0 ? uniqueClicks / denominator : null,
    };
}

export function campaignDeliveryStatusBreakdown(
    counts: Record<string, number>,
) {
    return DELIVERY_STATUS_ORDER.map((status) => ({
        status,
        count: counts[status] ?? 0,
    }));
}

export function campaignDeliveryCountsByCampaign(rows: CampaignStatusCount[]) {
    const counts = new Map<string, Record<string, number>>();
    for (const row of rows) {
        const campaignCounts = counts.get(row.campaignId) ?? {};
        campaignCounts[row.status] = row.count;
        counts.set(row.campaignId, campaignCounts);
    }
    return counts;
}

export function campaignDashboardCounts(statusCounts: Record<string, number>) {
    const sum = (statuses: readonly string[]) =>
        statuses.reduce((total, current) => total + (statusCounts[current] ?? 0), 0);
    return {
        recipients: Object.values(statusCounts).reduce((total, count) => total + count, 0),
        queued: sum(QUEUED_RECIPIENT_STATUSES),
        submitted: sum(SUBMITTED_RECIPIENT_STATUSES),
        failed: sum(FAILED_RECIPIENT_STATUSES),
    };
}

export function campaignAnalyticsCounts(
    campaignStatusCounts: Record<string, number>,
    recipientStatusCounts: Record<string, number>,
    acceptedSubmissions: number,
    retryAttempts: number,
) {
    const sum = (counts: Record<string, number>) =>
        Object.values(counts).reduce((total, count) => total + count, 0);
    const countStatuses = (counts: Record<string, number>, statuses: readonly string[]) =>
        statuses.reduce((total, status) => total + (counts[status] ?? 0), 0);
    const recipientTotal = sum(recipientStatusCounts);
    const queued = countStatuses(recipientStatusCounts, QUEUED_RECIPIENT_STATUSES);
    const acceptedCurrentStatuses = countStatuses(recipientStatusCounts, SUBMITTED_RECIPIENT_STATUSES);
    const bounced = recipientStatusCounts.BOUNCED ?? 0;
    const failed = recipientStatusCounts.FAILED ?? 0;

    return {
        campaigns: {
            total: sum(campaignStatusCounts),
            draft: campaignStatusCounts.DRAFT ?? 0,
            scheduled: campaignStatusCounts.SCHEDULED ?? 0,
            running: campaignStatusCounts.RUNNING ?? 0,
            completed: campaignStatusCounts.COMPLETED ?? 0,
            failed: campaignStatusCounts.FAILED ?? 0,
            paused: campaignStatusCounts.PAUSED ?? 0,
            canceled: campaignStatusCounts.CANCELED ?? 0,
        },
        recipients: {
            total: recipientTotal,
            queued,
            accepted: acceptedSubmissions,
            bounced,
            failed,
            other: Math.max(recipientTotal - queued - acceptedCurrentStatuses - bounced - failed, 0),
            retryAttempts,
        },
    };
}

export interface CampaignDailyActivityRow {
    date: string;
    accepted: number;
    failed: number;
}

export function buildCampaignDailyActivity(
    startDate: Date,
    endDateExclusive: Date,
    rows: CampaignDailyActivityRow[],
): CampaignDailyActivityRow[] {
    const byDate = new Map(rows.map((row) => [row.date, row]));
    const history: CampaignDailyActivityRow[] = [];
    for (const date = new Date(startDate); date < endDateExclusive; date.setUTCDate(date.getUTCDate() + 1)) {
        const key = date.toISOString().slice(0, 10);
        history.push(byDate.get(key) ?? { date: key, accepted: 0, failed: 0 });
    }
    return history;
}

export function hasMissingRecipientSnapshot(status: string, recipientCount: number): boolean {
    return status !== "DRAFT" && recipientCount === 0;
}

function localDateKey(date: Date): string {
    const year = date.getFullYear().toString().padStart(4, "0");
    const month = (date.getMonth() + 1).toString().padStart(2, "0");
    const day = date.getDate().toString().padStart(2, "0");
    return `${year}-${month}-${day}`;
}

export function dashboardDateWindow(now: Date) {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setDate(tomorrowStart.getDate() + 1);
    const historyStart = new Date(todayStart);
    historyStart.setDate(historyStart.getDate() - 13);
    return {
        todayStart,
        tomorrowStart,
        historyStart,
        monthStart: new Date(now.getFullYear(), now.getMonth(), 1),
        nextMonthStart: new Date(now.getFullYear(), now.getMonth() + 1, 1),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
}

export function buildDailySendingHistory(
    historyStart: Date,
    submittedRows: Array<{ date: string; count: number }>,
    failedRows: Array<{ date: string; count: number }>,
) {
    const submitted = new Map(submittedRows.map(({ date, count }) => [date, count]));
    const failed = new Map(failedRows.map(({ date, count }) => [date, count]));
    return Array.from({ length: 14 }, (_, index) => {
        const date = new Date(historyStart);
        date.setDate(date.getDate() + index);
        const key = localDateKey(date);
        return {
            date: key,
            submitted: submitted.get(key) ?? 0,
            failed: failed.get(key) ?? 0,
        };
    });
}

export interface ActiveCampaignOutbox {
    id: string;
    campaignId: string;
}

export interface RunningCampaignRecord {
    id: string;
    organizationId: string;
    status: string;
    startedAt: Date | null;
}

export function activeWorkerCampaignsForOrganization<T extends RunningCampaignRecord>(
    organizationId: string,
    activeOutboxIds: string[],
    outboxes: ActiveCampaignOutbox[],
    campaigns: T[],
): T[] {
    const activeIds = new Set(activeOutboxIds);
    const campaignIds = new Set(
        outboxes.filter(({ id }) => activeIds.has(id)).map(({ campaignId }) => campaignId),
    );
    const seenCampaignIds = new Set<string>();
    return campaigns
        .filter((campaign) => {
            if (
                !campaignIds.has(campaign.id) ||
                campaign.organizationId !== organizationId ||
                campaign.status !== "RUNNING" ||
                seenCampaignIds.has(campaign.id)
            ) return false;
            seenCampaignIds.add(campaign.id);
            return true;
        })
        .sort((left, right) =>
            (left.startedAt?.getTime() ?? 0) - (right.startedAt?.getTime() ?? 0));
}

export interface SyncedMailboxUnreadCount {
    connectionStatus: string;
    syncStatus: string;
    unreadCount: number | null;
}

export function aggregateSyncedMailboxUnreadCounts(
    mailboxes: SyncedMailboxUnreadCount[],
): number | null {
    const connected = mailboxes.filter(({ connectionStatus }) => connectionStatus === "CONNECTED");
    if (connected.length === 0) return 0;
    if (connected.some(({ syncStatus, unreadCount }) =>
        syncStatus !== "SYNCED" || unreadCount === null)) return null;
    return connected.reduce((total, mailbox) => total + (mailbox.unreadCount ?? 0), 0);
}
