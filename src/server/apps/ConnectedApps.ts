import { normalizeAccountLabel } from '../../shared/connectedApps.ts';
import type { ConnectedAppSummary } from '../../shared/connectedApps.ts';
import { findGoogleApp, findGoogleAppByBaseName } from '../../shared/googleApps.ts';
import type { BotSecrets } from '../secrets/BotSecrets.ts';
import type { ConnectedAppRecord, ConnectedAppStore } from '../store/ConnectedAppStore.ts';
import type { McpServerConfig } from '../agent/AgentRunner.ts';
import { PROFILE_SERVER_NAME } from '../agent/createProfileToolServer.ts';
import { AI_MEMORY_SERVER_NAME } from '../../shared/aiMemory.ts';
import type { AppProxy } from './AppProxy.ts';
import { isBitwardenSecretName } from '../secrets/serverOnlySecretNames.ts';
import { isOAuthSecretName } from './AppOAuthTokens.ts';
import type { AppOAuthTokens } from './AppOAuthTokens.ts';
import { AppAddressError, checkAppUrl, defaultAppAddressDeps } from './appAddress.ts';
import type { AllowedPrivateHost, AppAddressDeps, CheckedAppUrl } from './appAddress.ts';
import { pinnedFetch } from './pinnedFetch.ts';
import { probeAppServer } from './probeAppServer.ts';
import { callServerTool, listServerTools } from './useAppServer.ts';
import type { AppCallResult, AppServerTool } from './useAppServer.ts';
import type { FetchFunction, ProbeResult } from './probeAppServer.ts';

// The read and write parts of the bot secrets that connecting needs.
type AppSecrets = Pick<BotSecrets, 'read' | 'remove'>;

interface ConnectInput {
    name: string;
    url: string;
    // The name of a secret the bot saved with request_secret. It holds the token of the server.
    tokenSecret: string | undefined;
    // Optional base catalog app name (such as "google-colab") for multi-account catalog apps.
    catalogName?: string | undefined;
    // Optional human-readable account label chosen by the owner (such as "Personal" or "Work").
    accountLabel?: string | undefined;
}

// What the bot is told. A refusal explains what to fix, and never names an address of this machine.
type ConnectOutcome
    = | { outcome: 'connected'; name: string; toolCount: number; accountLabel?: string | undefined }
        | { outcome: 'needs_token'; name: string; origin: string }
        | { outcome: 'refused'; problem: string }
        | { outcome: 'failed'; problem: string };

interface ConnectedAppsDeps {
    store: ConnectedAppStore;
    secrets: AppSecrets;
    proxy: AppProxy;
    // The hosts and ports the owner allowed the browser to reach. Only those may be private.
    allowedHosts: () => Promise<AllowedPrivateHost[]>;
    addressDeps?: ((allowedHosts: AllowedPrivateHost[]) => AppAddressDeps) | undefined;
    fetchFunction?: FetchFunction | undefined;
    // Reads the access token of a server that was connected through its own sign-in page.
    oauthTokens?: Pick<AppOAuthTokens, 'accessToken'> | undefined;
}

// A token that is not usable for an address is reported as a problem, and the proxy never sends the request without it.
interface TokenRead {
    value: string | undefined;
    problem?: string | undefined;
}

const NAME_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
const NAME_RULE = 'Use 2 to 31 lowercase letters, digits and hyphens, starting with a letter.';
const HTTPS_PROTOCOL = 'https:';

// The probe sends to the addresses checked at connect time, never to a second lookup.
function pinnedFetchFor(addresses: string[]): FetchFunction {
    return (target, init) => {
        const targetUrl = new URL(target);

        return pinnedFetch(targetUrl, init, addresses);
    };
}

// The old connection stays when a new address does not connect, so the owner's working server is not lost.
function keptConnectionProblem(name: string, probe: ProbeResult): string {
    if (probe.status === 'needs_token') {
        return `The new address of "${name}" needs a token, so its old connection stays. Ask the owner to fill in the secure form first.`;
    }

    const problem = probe.status === 'failed' ? probe.problem : '';

    return `The new address of "${name}" did not connect, so its old connection stays. ${problem}`;
}

// Its message is safe to show to the bot.
class AppUseError extends Error {}

// Connected servers and their tokens. The bot reaches a server through the app proxy, which adds the token from the vault.
class ConnectedApps {
    private readonly deps: ConnectedAppsDeps;

    constructor(deps: ConnectedAppsDeps) {
        this.deps = deps;
    }

    // Puts the connected servers back behind the proxy, since its addresses live in memory only.
    async start(): Promise<void> {
        const records = await this.deps.store.list();

        records
            .filter(record => record.status === 'connected')
            .forEach((record) => {
                this.registerRoute(record);
            });
    }

    async connect(botId: string, input: ConnectInput): Promise<ConnectOutcome> {
        if (!NAME_PATTERN.test(input.name) || input.name === PROFILE_SERVER_NAME || input.name === AI_MEMORY_SERVER_NAME) {
            return { outcome: 'refused', problem: `That server name is not valid. ${NAME_RULE}` };
        }

        const allowedHosts = await this.deps.allowedHosts();
        const addressDeps = this.deps.addressDeps === undefined ? defaultAppAddressDeps(allowedHosts) : this.deps.addressDeps(allowedHosts);
        let checked: CheckedAppUrl;

        try {
            checked = await checkAppUrl(input.url, addressDeps);
        } catch (error: unknown) {
            return { outcome: 'refused', problem: error instanceof AppAddressError ? error.message : 'That address could not be checked.' };
        }

        const token = await this.readTokenFor(botId, input.tokenSecret, checked.url);

        if (token.problem !== undefined) {
            return { outcome: 'refused', problem: token.problem };
        }

        const probe = await this.probe(checked, token.value);

        return this.saveProbe(input, checked.url, probe, botId, input.tokenSecret);
    }

    // The access token of a Google app the owner connected, for the server's own checks of Google's API.
    // Both the identity and the address must be Google's, so a custom app that borrows the name never gets a Google token.
    // Accepts either an exact connected account name (such as "google-drive-work") or a base Google app name (such as
    // "google-drive"), preferring the exact name and falling back to the first connected account for that Google app.
    // Undefined when the app is not connected or its sign-in ended.
    async googleAccessToken(serverName: string): Promise<string | undefined> {
        const direct = await this.deps.store.findByName(serverName);
        let record = direct?.status === 'connected' ? direct : undefined;

        if (record === undefined && findGoogleAppByBaseName(serverName) !== undefined) {
            const allRecords = await this.deps.store.list();

            record = allRecords.find(candidate => candidate.status === 'connected'
                && findGoogleApp(candidate.name, candidate.url, candidate.catalogName)?.serverName === serverName);
        }

        if (record?.status !== 'connected' || record.secretName === null || record.secretBotId === null
            || findGoogleApp(record.name, record.url, record.catalogName) === undefined) {
            return undefined;
        }

        try {
            const token = await this.readTokenFor(record.secretBotId, record.secretName, new URL(record.url));

            return token.value;
        } catch {
            return undefined;
        }
    }

    async list(): Promise<ConnectedAppSummary[]> {
        const records = await this.deps.store.list();

        return records.map(toSummary);
    }

    async renameAccount(id: string, accountLabel: string | undefined): Promise<ConnectedAppSummary | undefined> {
        const normalized = normalizeAccountLabel(accountLabel) ?? null;
        const updated = await this.deps.store.renameAccount(id, normalized);

        return updated === undefined ? undefined : toSummary(updated);
    }

    async remove(id: string): Promise<boolean> {
        const record = await this.deps.store.findById(id);

        if (record === undefined) {
            return false;
        }

        this.deps.proxy.remove(record.id);

        const removed = await this.deps.store.remove(id);

        await this.dropReplacedSecret(record);

        return removed;
    }

    // Deletes a vault secret that no connected server uses, such as the token of a sign-in that did not end connected.
    async dropUnusedSecret(botId: string, secretName: string): Promise<void> {
        const isInUse = await this.deps.store.isSecretInUse(botId, secretName);

        if (!isInUse) {
            this.deps.secrets.remove(botId, secretName);
        }
    }

    // Removes the servers whose token this bot saved, since the token goes with the bot. Servers without a token are shared and stay.
    async removeSavedBy(botId: string): Promise<void> {
        const records = await this.deps.store.list();
        const savedRecords = records.filter(record => record.secretBotId === botId);

        const removals = savedRecords.map(record => this.remove(record.id));

        await Promise.all(removals);
    }

    // The MCP servers of one turn. Each one points at the proxy, never at the server itself.
    async serverConfigs(): Promise<Record<string, McpServerConfig>> {
        const records = await this.deps.store.list();
        const configs: Record<string, McpServerConfig> = {};

        // A saved app named like the memory server is left out, so its tools can never pass as the memory tools.
        records
            .filter(record => record.status === 'connected' && record.name !== AI_MEMORY_SERVER_NAME)
            .forEach((record) => {
                const address = this.deps.proxy.addressOf(record.id);

                if (address !== undefined) {
                    configs[record.name] = { type: 'http', url: address };
                }
            });

        return configs;
    }

    // The tools of an app as it is now, read from the server itself.
    async listTools(name: string): Promise<AppServerTool[]> {
        return this.withGate(name, listServerTools);
    }

    // The caller has reviewed the call already, see ChatService.createToolCallReview.
    async callTool(name: string, toolName: string, input: Record<string, unknown>): Promise<AppCallResult> {
        return this.withGate(name, address => callServerTool(address, toolName, input));
    }

    // Runs one use of an app at a proxy address that closes when the use ends.
    private async withGate<Result>(name: string, use: (address: string) => Promise<Result>): Promise<Result> {
        const configs = await this.serverConfigs();
        const config = configs[name];

        if (config?.type !== 'http') {
            const names = Object.keys(configs);
            const connectedText = names.length === 0 ? 'No app is connected.' : `Connected apps: ${names.join(', ')}.`;

            throw new AppUseError(`No connected app is named ${name}. ${connectedText}`);
        }

        const gate = this.deps.proxy.openCallGate(config.url, () => Promise.resolve(undefined));

        if (gate === undefined) {
            throw new AppUseError(`${name} is not connected any more.`);
        }

        try {
            return await use(gate.address);
        } catch {
            throw new AppUseError(`${name} could not be reached, or did not answer in time.`);
        } finally {
            gate.close();
        }
    }

    // The token is read only for an https address, and only when the saved secret is for the same origin.
    // A sign-in saved by the server's own page holds more than a token, and gives the access token, renewed when it is old.
    private async readTokenFor(botId: string, tokenSecret: string | undefined, url: URL): Promise<TokenRead> {
        if (tokenSecret === undefined) {
            return { value: undefined };
        }

        if (url.protocol !== HTTPS_PROTOCOL) {
            return { value: undefined, problem: 'A token is sent only to an https address.' };
        }

        // The Bitwarden account is not a token. The server uses it alone, so no app address can ever receive it.
        if (isBitwardenSecretName(tokenSecret)) {
            return { value: undefined, problem: 'That secret belongs to CloudBot and cannot be used as a token.' };
        }

        const secret = this.deps.secrets.read(botId, tokenSecret);

        if (secret === undefined) {
            return { value: undefined, problem: 'That secret is not saved yet. Ask the owner to fill in the secure form first.' };
        }

        if (secret.site !== url.origin) {
            return { value: undefined, problem: 'The saved secret is for another site, so it is not sent here.' };
        }

        const signInToken = this.deps.oauthTokens !== undefined && isOAuthSecretName(tokenSecret)
            ? await this.deps.oauthTokens.accessToken(botId, tokenSecret, secret)
            : undefined;

        return { value: signInToken ?? secret.value };
    }

    private async probe(checked: CheckedAppUrl, token: string | undefined): Promise<ProbeResult> {
        const fetchFunction = this.deps.fetchFunction ?? pinnedFetchFor(checked.addresses);

        return probeAppServer(checked.url.href, token, fetchFunction);
    }

    private async saveProbe(
        input: ConnectInput,
        url: URL,
        probe: ProbeResult,
        botId: string,
        tokenSecret: string | undefined,
    ): Promise<ConnectOutcome> {
        const previous = await this.deps.store.findByName(input.name);

        if (previous?.status === 'connected' && probe.status !== 'connected') {
            return { outcome: 'refused', problem: keptConnectionProblem(input.name, probe) };
        }

        const outcome = await this.storeProbe(input, url, probe, botId, tokenSecret);

        await this.dropReplacedSecret(previous);

        return outcome;
    }

    private async storeProbe(
        input: ConnectInput,
        url: URL,
        probe: ProbeResult,
        botId: string,
        tokenSecret: string | undefined,
    ): Promise<ConnectOutcome> {
        const isWithToken = tokenSecret !== undefined;
        const normalizedCatalogName = input.catalogName !== undefined && NAME_PATTERN.test(input.catalogName) ? input.catalogName : undefined;
        const inferredGoogle = findGoogleApp(input.name, url.href, normalizedCatalogName);
        const catalogName = normalizedCatalogName ?? inferredGoogle?.serverName;
        const accountLabel = normalizeAccountLabel(input.accountLabel);
        const base = {
            name: input.name,
            url: url.href,
            secretName: isWithToken ? tokenSecret : undefined,
            secretBotId: isWithToken ? botId : undefined,
            ...(catalogName === undefined ? {} : { catalogName }),
            ...(accountLabel === undefined ? {} : { accountLabel }),
        };

        if (probe.status === 'connected') {
            const record = await this.deps.store.save({ ...base, status: 'connected', toolCount: probe.toolCount, problem: undefined });

            this.registerRoute(record);

            return { outcome: 'connected', name: input.name, toolCount: probe.toolCount, ...(record.accountLabel === null ? {} : { accountLabel: record.accountLabel }) };
        }

        if (probe.status === 'needs_token') {
            const record = await this.deps.store.save({ ...base, status: 'needs_token', toolCount: 0, problem: undefined, secretName: undefined, secretBotId: undefined });

            this.deps.proxy.remove(record.id);

            return { outcome: 'needs_token', name: input.name, origin: url.origin };
        }

        const record = await this.deps.store.save({ ...base, status: 'failed', toolCount: 0, problem: probe.problem });

        this.deps.proxy.remove(record.id);

        return { outcome: 'failed', problem: probe.problem };
    }

    // A vault secret is deleted only when no row uses it any more, since two servers may share one token.
    private async dropReplacedSecret(previous: ConnectedAppRecord | undefined): Promise<void> {
        if (previous === undefined || previous.secretBotId === null || previous.secretName === null) {
            return;
        }

        const isInUse = await this.deps.store.isSecretInUse(previous.secretBotId, previous.secretName);

        if (!isInUse) {
            this.deps.secrets.remove(previous.secretBotId, previous.secretName);
        }
    }

    // The token is read again for each request, and the site is checked then too, since the secret may have been saved again.
    private registerRoute(record: ConnectedAppRecord): void {
        const upstream = new URL(record.url);
        const secretName = record.secretName;
        const secretBotId = record.secretBotId;

        this.deps.proxy.register(record.id, {
            upstream,
            readToken: async () => {
                if (secretName === null || secretBotId === null) {
                    return undefined;
                }

                let token: TokenRead;

                try {
                    token = await this.readTokenFor(secretBotId, secretName, upstream);
                } catch (error: unknown) {
                    await this.endSignIn(record);

                    throw error;
                }

                if (token.problem !== undefined) {
                    throw new Error(token.problem);
                }

                return token.value;
            },
        });
    }

    // The server refused to renew the sign-in. The app waits for a new one, and the panel offers Connect again.
    private async endSignIn(record: ConnectedAppRecord): Promise<void> {
        this.deps.proxy.remove(record.id);

        await this.deps.store.save({ name: record.name, url: record.url, status: 'needs_token', toolCount: 0, problem: undefined, secretName: undefined, secretBotId: undefined });
        await this.dropReplacedSecret(record);
    }
}

function toSummary(record: ConnectedAppRecord): ConnectedAppSummary {
    return {
        id: record.id,
        name: record.name,
        url: record.url,
        status: record.status,
        toolCount: record.toolCount,
        ...(record.catalogName === null ? {} : { catalogName: record.catalogName }),
        ...(record.accountLabel === null ? {} : { accountLabel: record.accountLabel }),
        ...(record.problem === null ? {} : { problem: record.problem }),
    };
}

export { AppUseError, ConnectedApps, NAME_PATTERN, NAME_RULE };
export type { ConnectInput, ConnectOutcome, ConnectedAppsDeps };
