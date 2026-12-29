import { join, resolve } from 'node:path';

import { normalizeAccountLabel } from '../../shared/connectedApps.ts';
import { PROVIDER_LABELS, isProviderId } from './providerIds.ts';
import type { ProviderId } from './providerIds.ts';

// An account id is either a base provider id (primary/legacy account, such as "claude")
// or "<provider>--<slug>" (additional account, such as "claude--work").
type ProviderAccountId = string;

interface ParsedProviderAccount {
    id: ProviderAccountId;
    provider: ProviderId;
    accountSlug: string | undefined;
    isPrimary: boolean;
}

const ACCOUNT_SEPARATOR = '--';
const ACCOUNT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
const MAX_SLUG_LENGTH = 24;

function isValidAccountSlug(slug: string): boolean {
    return ACCOUNT_SLUG_PATTERN.test(slug) && !slug.includes(ACCOUNT_SEPARATOR);
}

function parseProviderAccountId(id: string): ParsedProviderAccount | undefined {
    if (isProviderId(id)) {
        return { id, provider: id, accountSlug: undefined, isPrimary: true };
    }

    const separatorIndex = id.indexOf(ACCOUNT_SEPARATOR);

    if (separatorIndex <= 0) {
        return undefined;
    }

    const base = id.slice(0, separatorIndex);
    const slug = id.slice(separatorIndex + ACCOUNT_SEPARATOR.length);

    if (!isProviderId(base) || !isValidAccountSlug(slug)) {
        return undefined;
    }

    return { id, provider: base, accountSlug: slug, isPrimary: false };
}

function isProviderAccountId(value: string): value is ProviderAccountId {
    return parseProviderAccountId(value) !== undefined;
}

function baseProviderOf(accountId: string): ProviderId | undefined {
    return parseProviderAccountId(accountId)?.provider;
}

function isPrimaryProviderAccount(accountId: string): boolean {
    return parseProviderAccountId(accountId)?.isPrimary === true;
}

function buildProviderAccountId(provider: ProviderId, slug: string): ProviderAccountId {
    if (!isValidAccountSlug(slug)) {
        throw new Error('Invalid provider account slug.');
    }

    return `${provider}${ACCOUNT_SEPARATOR}${slug}`;
}

function slugifyProviderAccountLabel(label: string): string {
    const raw = label
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, MAX_SLUG_LENGTH)
        .replace(/-+$/g, '');

    return raw.length > 0 && isValidAccountSlug(raw) ? raw : 'account';
}

// Picks a unique "<provider>--<slug>" id for a new account of a provider.
function nextProviderAccountId(provider: ProviderId, label: string, existingIds: readonly string[]): ProviderAccountId {
    const taken = new Set(existingIds);
    const baseSlug = slugifyProviderAccountLabel(label);
    const direct = buildProviderAccountId(provider, baseSlug);

    if (!taken.has(direct)) {
        return direct;
    }

    const suffixes = Array.from({ length: 98 }, (_unused, index) => String(index + 2));
    const found = suffixes
        .map((suffix) => {
            const maxBaseLength = Math.max(1, MAX_SLUG_LENGTH - suffix.length - 1);
            const clippedBase = baseSlug.slice(0, maxBaseLength)
                .replace(/-+$/g, '') || 'a';

            return buildProviderAccountId(provider, `${clippedBase}-${suffix}`);
        })
        .find(candidate => !taken.has(candidate));

    return found ?? buildProviderAccountId(provider, `a-${String(Date.now() % 100000)}`);
}

function normalizeProviderAccountLabel(raw: string | undefined | null): string | undefined {
    return normalizeAccountLabel(raw);
}

function formatProviderAccountLabel(provider: ProviderId, accountLabel: string | undefined): string {
    const baseLabel = PROVIDER_LABELS[provider];
    const cleanLabel = normalizeProviderAccountLabel(accountLabel);

    return cleanLabel === undefined ? baseLabel : `${baseLabel} (${cleanLabel})`;
}

// Falls back to the slug when a deleted additional account is still referenced by a bot or routine.
function fallbackProviderAccountLabel(accountId: string): string {
    const parsed = parseProviderAccountId(accountId);

    if (parsed === undefined) {
        return accountId;
    }

    return formatProviderAccountLabel(parsed.provider, parsed.accountSlug);
}

// Primary accounts keep the existing vault secret name so already-connected keys require no migration.
function accountApiKeySecretName(baseSecretName: string, accountId: string): string {
    const parsed = parseProviderAccountId(accountId);

    if (parsed === undefined || parsed.isPrimary || parsed.accountSlug === undefined) {
        return baseSecretName;
    }

    const suffix = parsed.accountSlug.toUpperCase()
        .replaceAll('-', '_');

    return `${baseSecretName}__${suffix}`;
}

// Primary Claude accounts keep their legacy location (bot home in Docker, <dataDir>/claude-config locally).
// Additional accounts get an isolated config folder per account slug.
function claudeAccountConfigDir(dataDir: string, agentUser: string | undefined, accountSlug: string | undefined): string | undefined {
    const resolvedDataDir = resolve(dataDir);

    if (accountSlug === undefined) {
        return agentUser === undefined ? join(resolvedDataDir, 'claude-config') : undefined;
    }

    if (!isValidAccountSlug(accountSlug)) {
        throw new Error('Invalid provider account slug.');
    }

    if (agentUser !== undefined) {
        return `/home/${agentUser}/.cloudbot-claude-${accountSlug}`;
    }

    return join(resolvedDataDir, 'claude-accounts', accountSlug);
}

function codexAccountHomeDir(dataDir: string, accountSlug: string | undefined, isKeyMode: boolean): string {
    if (accountSlug === undefined) {
        return join(dataDir, 'codex', isKeyMode ? 'key-home' : 'home');
    }

    if (!isValidAccountSlug(accountSlug)) {
        throw new Error('Invalid provider account slug.');
    }

    return join(dataDir, 'codex', 'accounts', accountSlug, isKeyMode ? 'key-home' : 'home');
}

function acpAccountHomeDir(dataDir: string, provider: ProviderId, accountSlug: string | undefined): string {
    if (accountSlug === undefined) {
        return join(dataDir, 'providers', provider, 'home');
    }

    if (!isValidAccountSlug(accountSlug)) {
        throw new Error('Invalid provider account slug.');
    }

    return join(dataDir, 'providers', provider, 'accounts', accountSlug, 'home');
}

export {
    ACCOUNT_SEPARATOR,
    ACCOUNT_SLUG_PATTERN,
    accountApiKeySecretName,
    acpAccountHomeDir,
    baseProviderOf,
    buildProviderAccountId,
    claudeAccountConfigDir,
    codexAccountHomeDir,
    fallbackProviderAccountLabel,
    formatProviderAccountLabel,
    isPrimaryProviderAccount,
    isProviderAccountId,
    isValidAccountSlug,
    nextProviderAccountId,
    normalizeProviderAccountLabel,
    parseProviderAccountId,
    slugifyProviderAccountLabel,
};
export type { ParsedProviderAccount, ProviderAccountId };
