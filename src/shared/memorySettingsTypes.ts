// Shared request and response shapes for long-term memory capture settings, owner profile controls,
// and report-only scheduled lint and dry-run cleanup summaries.

interface BotMemoryCaptureSetting {
    botId: string;
    botName: string;
    captureEnabled: boolean;
}

interface MemoryProfileEntry {
    path: string;
    category: string;
    statement: string;
    appliesTo?: string | undefined;
    enforcedBy?: string | undefined;
}

interface MemoryProfileOverview {
    enabled: boolean;
    isGroup: boolean;
    entriesCount: number;
    digestBytes: number;
    entries: MemoryProfileEntry[];
    doNotRecord: string[];
    unavailableReason?: string | undefined;
}

interface MemoryLintFinding {
    kind: string;
    severity: string;
    message: string;
    pages: string[];
}

interface MemorySweepDryRunSummary {
    candidatesEvaluated: number;
    evictedCount: number;
    compactedCount: number;
    mergedCount: number;
    expiredCount: number;
    observationsPrunable: number;
    ledgersPrunable: number;
    evictedPages: string[];
    expiredPages: string[];
}

interface BotMemoryMaintenanceSummary {
    botId: string;
    botName: string;
    lintFindings: MemoryLintFinding[];
    sweep: MemorySweepDryRunSummary;
    hasActionableItems: boolean;
}

interface MemoryMaintenanceReport {
    ranAt: string;
    trigger: 'scheduled' | 'manual';
    dryRun: true;
    totalLintFindings: number;
    totalSweepCandidates: number;
    hasActionableItems: boolean;
    bots: BotMemoryMaintenanceSummary[];
}

interface MemorySettingsOverview {
    isGroup: boolean;
    canManage: boolean;
    isServiceReady: boolean;
    observationRetentionDays: number;
    bots: BotMemoryCaptureSetting[];
    profile: MemoryProfileOverview;
    lastMaintenanceReport?: MemoryMaintenanceReport | undefined;
}

interface UpdateMemorySettingsRequest {
    observationRetentionDays?: number | undefined;
    botCapture?: { botId: string; enabled: boolean } | undefined;
}

interface UpdateProfileDoNotRecordRequest {
    rules: string[];
}

interface DeleteProfileEntryRequest {
    path: string;
}

export type {
    BotMemoryCaptureSetting,
    BotMemoryMaintenanceSummary,
    DeleteProfileEntryRequest,
    MemoryLintFinding,
    MemoryMaintenanceReport,
    MemoryProfileEntry,
    MemoryProfileOverview,
    MemorySettingsOverview,
    MemorySweepDryRunSummary,
    UpdateMemorySettingsRequest,
    UpdateProfileDoNotRecordRequest,
};
