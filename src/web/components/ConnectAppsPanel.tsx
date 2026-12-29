import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, ReactElement, SyntheticEvent } from 'react';

import { MAX_ACCOUNT_LABEL_LENGTH, buildAccountAppName } from '../../shared/connectedApps.ts';
import type { ConnectedAppStatus, ConnectedAppSummary } from '../../shared/connectedApps.ts';
import { GITHUB_SERVER_NAME, GITHUB_SITE } from '../../shared/githubToken.ts';
import { GOOGLE_GUIDE_URL } from '../../shared/googleApps.ts';
import {
    forgetGithubToken,
    getGithubTokenStatus,
    listConnectedApps,
    removeConnectedApp,
    renameConnectedApp,
    requestGithubToken,
    startAppConnection,
    startAppSignIn,
} from '../apiClient.ts';
import type { AppAccountOptions } from '../apiClient.ts';
import { APP_CATALOG, APP_CATEGORIES, BITWARDEN_SERVER_NAME } from '../appCatalog.ts';
import type { AppCategory, CatalogApp } from '../appCatalog.ts';
import { APP_SIGN_IN_CHANNEL, describeAppReturn, readAppReturnMessage } from '../appReturn.ts';
import { APP_LOGOS, getLogoGlyphColor } from '../appLogos.ts';
import { BitwardenSetupForm } from './BitwardenSetupForm.tsx';
import { Button } from './Button.tsx';
import { Field } from './Field.tsx';
import { ListGroup } from './ListGroup.tsx';
import { ListRow } from './ListRow.tsx';
import { PanelHeader } from './PanelHeader.tsx';
import { ChevronIcon, FilterIcon, PlusIcon, SearchIcon } from './icons.tsx';
import { PillField } from './PillField.tsx';

interface ConnectAppsPanelProps {
    onClose: () => void;
    selectedBotId: string | undefined;
    // What happened when the owner came back from an app's sign-in page, shown once at the top.
    notice?: string | undefined;
}

type LoadState = 'loading' | 'ready' | 'failed';
type CategoryFilter = AppCategory | 'All';

interface AppIconProps {
    app: CatalogApp;
}

// The hue is the only part of the icon style that changes per app. The color rule lives in styles.css.
interface AppIconStyle extends CSSProperties {
    '--app-hue': number;
}

interface CardState {
    description: string;
    isConnected: boolean;
    // True for an app the person added that does not work now, such as one that asks for a new sign-in.
    needsAttention: boolean;
}

const ALL_CATEGORIES: CategoryFilter = 'All';
const CATEGORY_FILTERS: CategoryFilter[] = [ALL_CATEGORIES, ...APP_CATEGORIES];
// The server keeps a sign-in for ten minutes.
const SIGN_IN_WAIT_LIMIT_MS = 10 * 60 * 1000;
// The catalog file keeps its own order. The panel shows the apps alphabetically.
const SORTED_CATALOG = [...APP_CATALOG]
    .sort((first, second) => first.displayName.localeCompare(second.displayName, 'en', { sensitivity: 'base' }));

// A saved GitHub token is no connected app, but its card looks and counts like one. A custom app may have the same name,
// so the id is one no connected app has.
const GITHUB_CONNECTION: ConnectedAppSummary = { id: 'github-token-card', name: GITHUB_SERVER_NAME, url: GITHUB_SITE, status: 'connected', toolCount: 0 };

function getStatusLabel(status: ConnectedAppStatus): string {
    if (status === 'needs_token') {
        return 'Sign-in needed.';
    }

    if (status === 'failed') {
        return 'Could not connect.';
    }

    return 'Connected.';
}

function belongsToCatalogApp(app: ConnectedAppSummary, catalogApp: CatalogApp): boolean {
    if (app.catalogName !== undefined) {
        return app.catalogName === catalogApp.serverName;
    }

    if (app.name === catalogApp.serverName) {
        return true;
    }

    return app.url === catalogApp.url && app.name.startsWith(`${catalogApp.serverName}-`);
}

// All connected accounts that belong to a catalog card.
function findCardConnections(catalogApp: CatalogApp, apps: ConnectedAppSummary[]): ConnectedAppSummary[] {
    return apps.filter(app => belongsToCatalogApp(app, catalogApp));
}

function describeCard(catalogApp: CatalogApp, connections: ConnectedAppSummary[]): CardState {
    if (connections.length === 0) {
        return { description: catalogApp.description, isConnected: false, needsAttention: false };
    }

    const connectedAccounts = connections.filter(connection => connection.status === 'connected');
    const attentionAccounts = connections.filter(connection => connection.status !== 'connected');

    if (connections.length === 1) {
        const [firstConnection] = connections;

        if (firstConnection === undefined) {
            return { description: catalogApp.description, isConnected: false, needsAttention: false };
        }

        const isConnected = firstConnection.status === 'connected';

        return { description: getStatusLabel(firstConnection.status), isConnected, needsAttention: !isConnected };
    }

    if (attentionAccounts.length === 0) {
        return { description: `${String(connectedAccounts.length)} accounts`, isConnected: true, needsAttention: false };
    }

    if (connectedAccounts.length === 0) {
        return { description: `${String(attentionAccounts.length)} need attention.`, isConnected: false, needsAttention: true };
    }

    return {
        description: `${String(connectedAccounts.length)} connected, ${String(attentionAccounts.length)} need attention.`,
        isConnected: true,
        needsAttention: true,
    };
}

// What the group of cards shows, from the two filters.
function getGroupLabel(category: CategoryFilter, isConnectedOnly: boolean): string {
    if (isConnectedOnly) {
        return category === ALL_CATEGORIES ? 'Connected apps' : `Connected in ${category}`;
    }

    return category === ALL_CATEGORIES ? 'All apps' : category;
}

function getCustomAppName(address: string): string | undefined {
    try {
        const parsedAddress = new URL(address);

        if (parsedAddress.protocol !== 'http:' && parsedAddress.protocol !== 'https:') {
            return undefined;
        }

        if (parsedAddress.username !== '' || parsedAddress.password !== '' || parsedAddress.search !== '' || parsedAddress.hash !== '') {
            return undefined;
        }

        const hostnameSlug = parsedAddress.hostname.toLowerCase()
            .replaceAll(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 24)
            .replace(/-$/g, '');

        return hostnameSlug.length === 0 ? undefined : `custom-${hostnameSlug}`;
    } catch {
        return undefined;
    }
}

function getCustomDisplayName(app: ConnectedAppSummary): string {
    try {
        const parsedAddress = new URL(app.url);
        const hostnameLabels = parsedAddress.hostname.split('.');
        const displayLabels = hostnameLabels.filter(label => label.toLowerCase() !== 'mcp');
        const displayName = displayLabels.join('.');

        return displayName.length === 0 ? 'Custom app' : displayName;
    } catch {
        return 'Custom app';
    }
}

function removeAriaLabel(displayName: string, connection: ConnectedAppSummary, totalCount: number, index: number): string {
    if (connection.accountLabel !== undefined && connection.accountLabel.length > 0) {
        return `Remove ${displayName} (${connection.accountLabel})`;
    }

    if (totalCount > 1) {
        return `Remove ${displayName} (${String(index + 1)})`;
    }

    return `Remove ${displayName}`;
}

function refreshApps(onLoaded: (loadedApps: ConnectedAppSummary[]) => void): void {
    listConnectedApps()
        .then(onLoaded)
        .catch(() => undefined);
}

function getAppHue(serverName: string): number {
    const letters = Array.from(serverName);
    const hueSum = letters.reduce((sum, letter) => sum * 31 + (letter.codePointAt(0) ?? 0), 7);

    return hueSum % 360;
}

function CustomAppIcon(): ReactElement {
    return (
        <span className="connect-app-icon connect-app-icon-custom" aria-hidden="true">
            <svg viewBox="0 0 24 24">
                <path d="M9.5 14.5 14.5 9.5M8 16l-1.5 1.5a4 4 0 0 1-5.7-5.7l4-4a4 4 0 0 1 5.7 0M16 8l1.5-1.5a4 4 0 0 1 5.7 5.7l-4 4a4 4 0 0 1-5.7 0" />
            </svg>
        </span>
    );
}

function AppIcon({ app }: AppIconProps): ReactElement {
    const logo = APP_LOGOS[app.serverName];

    if (logo !== undefined) {
        return (
            <span className="connect-app-icon connect-app-icon-logo" aria-hidden="true">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d={logo.path} fill={getLogoGlyphColor(logo.color)} />
                </svg>
            </span>
        );
    }

    const iconStyle: AppIconStyle = { '--app-hue': getAppHue(app.serverName) };
    const initial = app.displayName.charAt(0)
        .toUpperCase();

    return <span className="connect-app-icon connect-app-icon-app" style={iconStyle} aria-hidden="true">{initial}</span>;
}

function ConnectAppsPanel({ onClose, selectedBotId, notice }: ConnectAppsPanelProps): ReactElement {
    const [connectedApps, setApps] = useState<ConnectedAppSummary[]>([]);
    // The bot whose GitHub token is saved. Each bot has its own token, so the answer for one bot says nothing about another.
    const [githubBotId, setGithubBotId] = useState<string | undefined>(undefined);
    const hasGithubToken = selectedBotId !== undefined && githubBotId === selectedBotId;
    const apps = hasGithubToken ? [...connectedApps, GITHUB_CONNECTION] : connectedApps;
    const [loadState, setLoadState] = useState<LoadState>('loading');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [customAddress, setCustomAddress] = useState('');
    const [customAccountLabel, setCustomAccountLabel] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const [startingAppName, setStartingAppName] = useState<string | undefined>(undefined);
    const [removingIds, setRemovingIds] = useState<string[]>([]);
    const [isShowingConnectedOnly, setIsShowingConnectedOnly] = useState(false);
    const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>(ALL_CATEGORIES);
    const [isCustomFormOpen, setIsCustomFormOpen] = useState(false);
    const [addingCatalogServer, setAddingCatalogServer] = useState<string | undefined>(undefined);
    const [addAccountLabel, setAddAccountLabel] = useState('');
    const [renamingAppId, setRenamingAppId] = useState<string | undefined>(undefined);
    const [renameDraft, setRenameDraft] = useState('');
    const [isSavingRename, setIsSavingRename] = useState(false);
    const [expandedCatalogApps, setExpandedCatalogApps] = useState<string[]>([]);
    const idPrefix = useId();
    // The name of the app whose sign-in window is open, and what the window held back from this one.
    const [signInLabel, setSignInLabel] = useState<string | undefined>(undefined);
    const [returnNotice, setReturnNotice] = useState<string | undefined>(undefined);
    // True after a Google card was clicked on a server where the admin has not set the Google client yet.
    const [isGoogleMissing, setIsGoogleMissing] = useState(false);
    const [isBitwardenSetupOpen, setIsBitwardenSetupOpen] = useState(false);
    const googleMissingRef = useRef<HTMLParagraphElement>(null);

    // The line sits above the grid, so a click on a card further down brings it into view.
    useEffect(() => {
        if (isGoogleMissing) {
            googleMissingRef.current?.scrollIntoView({ block: 'nearest' });
        }
    }, [isGoogleMissing]);

    function stopWaiting(): void {
        setSignInLabel(undefined);
        setStartingAppName(undefined);
        refreshApps(setApps);
    }

    // The window that comes back from the app tells this one on a channel. Only a panel that waits listens.
    // The panel cannot see whether the sign-in window is still open, so it also stops waiting when the server forgets the sign-in.
    useEffect(() => {
        if (signInLabel === undefined) {
            return undefined;
        }

        const timer = window.setTimeout(() => {
            setSignInLabel(undefined);
            setStartingAppName(undefined);
            refreshApps(setApps);
        }, SIGN_IN_WAIT_LIMIT_MS);
        const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(APP_SIGN_IN_CHANNEL);

        if (channel !== undefined) {
            channel.onmessage = (event: MessageEvent<unknown>) => {
                const appReturn = readAppReturnMessage(event.data);

                if (appReturn === undefined) {
                    return;
                }

                const message = describeAppReturn(appReturn);

                setReturnNotice(message);
                setSignInLabel(undefined);
                setStartingAppName(undefined);
                refreshApps(setApps);
            };
        }

        return () => {
            window.clearTimeout(timer);
            channel?.close();
        };
    }, [signInLabel]);

    useEffect(() => {
        let isCurrent = true;

        listConnectedApps()
            .then((loadedApps) => {
                if (isCurrent) {
                    setApps(loadedApps);
                    setLoadState('ready');
                }
            })
            .catch(() => {
                if (isCurrent) {
                    setLoadState('failed');
                }
            });

        return () => {
            isCurrent = false;
        };
    }, []);

    // Asks again when a sign-in window opens or is done, since that sign-in may have saved a token.
    useEffect(() => {
        let isCurrent = true;

        if (selectedBotId !== undefined) {
            getGithubTokenStatus(selectedBotId)
                .then((status) => {
                    if (isCurrent) {
                        setGithubBotId(status.isSaved ? selectedBotId : undefined);
                    }
                })
                // The card then offers Connect, which replaces the access.
                .catch(() => undefined);
        }

        return () => {
            isCurrent = false;
        };
    }, [selectedBotId, signInLabel]);

    function removeCard(appId: string): Promise<void> {
        return appId === GITHUB_CONNECTION.id && selectedBotId !== undefined ? forgetGithubToken(selectedBotId) : removeConnectedApp(appId);
    }

    // The app's own sign-in page opens when it has one. Otherwise the bot asks in the chat, as before.
    function handleConnect(appName: string, appUrl: string, account?: AppAccountOptions): void {
        if (selectedBotId === undefined || startingAppName !== undefined) {
            return;
        }

        // The window opens on the click itself, before the request, so a popup blocker lets it through.
        // If it is blocked anyway, the sign-in page takes this window as before.
        const signInWindow = window.open('', '_blank');
        const catalogKey = account?.catalogName ?? appName;
        const catalogApp = APP_CATALOG.find(candidate => candidate.serverName === catalogKey);
        const displayBase = catalogApp?.displayName ?? appName;
        const displayLabel = account?.accountLabel !== undefined && account.accountLabel.length > 0
            ? `${displayBase} (${account.accountLabel})`
            : displayBase;

        // The app's page must not reach back to this window through window.opener.
        if (signInWindow !== null) {
            signInWindow.opener = null;
        }

        setReturnNotice(undefined);
        setProblem(undefined);
        setIsGoogleMissing(false);
        setStartingAppName(appName);

        const signInPromise = account === undefined
            ? startAppSignIn(selectedBotId, appName, appUrl)
            : startAppSignIn(selectedBotId, appName, appUrl, account);

        signInPromise
            .then((signIn) => {
                if (signIn.status === 'redirect') {
                    setAddingCatalogServer(undefined);
                    setAddAccountLabel('');
                    if (signInWindow === null) {
                        window.location.assign(signIn.authorizationUrl);
                    } else {
                        signInWindow.location.href = signIn.authorizationUrl;
                        setSignInLabel(displayLabel);
                    }

                    return undefined;
                }

                signInWindow?.close();

                if (signIn.status === 'google_not_configured') {
                    setIsGoogleMissing(true);
                    setStartingAppName(undefined);

                    return undefined;
                }

                if (signIn.status === 'failed') {
                    setProblem(signIn.problem);
                    setStartingAppName(undefined);

                    return undefined;
                }

                // Without a sign-in page the bot asks in the chat. For GitHub the server posts the form for a token there.
                const connection: Promise<unknown> = appName === GITHUB_SERVER_NAME && appUrl === GITHUB_SITE && account === undefined
                    ? requestGithubToken(selectedBotId)
                    : account === undefined
                        ? startAppConnection(selectedBotId, appName, appUrl)
                        : startAppConnection(selectedBotId, appName, appUrl, account);

                return connection
                    .then(() => {
                        setAddingCatalogServer(undefined);
                        setAddAccountLabel('');
                        onClose();
                    })
                    .finally(() => {
                        setStartingAppName(undefined);
                    });
            })
            .catch(() => {
                signInWindow?.close();
                setProblem('The connection could not be started. Try again.');
                setStartingAppName(undefined);
            });
    }

    function handleAddCatalogAccount(event: SyntheticEvent<HTMLFormElement>, catalogApp: CatalogApp): void {
        event.preventDefault();

        const trimmedLabel = addAccountLabel.trim();

        if (trimmedLabel.length === 0) {
            setProblem('Enter an account name (for example, Work or Personal).');

            return;
        }

        const existingNames = apps.map(app => app.name);
        const appName = buildAccountAppName(catalogApp.serverName, trimmedLabel, existingNames);

        handleConnect(appName, catalogApp.url, { catalogName: catalogApp.serverName, accountLabel: trimmedLabel });
    }

    async function handleRenameSubmit(event: SyntheticEvent<HTMLFormElement>, app: ConnectedAppSummary): Promise<void> {
        event.preventDefault();

        if (isSavingRename) {
            return;
        }

        const trimmed = renameDraft.trim();

        setProblem(undefined);
        setIsSavingRename(true);
        try {
            const updated = await renameConnectedApp(app.id, trimmed.length === 0 ? null : trimmed);

            setApps(currentApps => currentApps.map(row => row.id === app.id ? updated : row));
            setRenamingAppId(undefined);
            setRenameDraft('');
        } catch {
            setProblem('The account name could not be saved.');
        } finally {
            setIsSavingRename(false);
        }
    }

    function handleCustomSubmit(event: SyntheticEvent<HTMLFormElement>): void {
        event.preventDefault();

        const address = customAddress.trim();
        const baseName = getCustomAppName(address);

        if (baseName === undefined) {
            setProblem('Enter a full http or https address without a token.');

            return;
        }

        const trimmedLabel = customAccountLabel.trim();
        const existingNames = apps.map(app => app.name);
        const hasBase = existingNames.includes(baseName);
        const appName = trimmedLabel.length > 0 || hasBase
            ? buildAccountAppName(baseName, trimmedLabel.length > 0 ? trimmedLabel : 'account', existingNames)
            : baseName;

        if (trimmedLabel.length > 0) {
            handleConnect(appName, address, { accountLabel: trimmedLabel });
        } else {
            handleConnect(appName, address);
        }
    }

    // The list changes once, for the ones that went.
    function handleRemove(appIds: string[]): void {
        const freshIds = appIds.filter(appId => !removingIds.includes(appId));

        if (freshIds.length === 0) {
            return;
        }

        setProblem(undefined);
        setRemovingIds(currentIds => [...currentIds, ...freshIds]);

        const removals = freshIds.map(appId => removeCard(appId)
            .then(() => appId));

        Promise.allSettled(removals)
            .then((results) => {
                const removedIds = results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));

                setApps(currentApps => currentApps.filter(app => !removedIds.includes(app.id)));

                if (removedIds.includes(GITHUB_CONNECTION.id)) {
                    setGithubBotId(undefined);
                }

                if (removedIds.length < freshIds.length) {
                    setProblem('The app could not be removed.');
                }
            })
            .catch(() => {
                setProblem('The app could not be removed.');
            })
            .finally(() => {
                setRemovingIds(currentIds => currentIds.filter(id => !freshIds.includes(id)));
            });
    }

    const searchTerm = searchQuery.trim()
        .toLowerCase();
    const customApps = apps.filter(app => !APP_CATALOG.some(catalogApp => belongsToCatalogApp(app, catalogApp)));
    const filteredCatalogApps = SORTED_CATALOG.filter((catalogApp) => {
        const cardConnections = findCardConnections(catalogApp, apps);
        const matchesCategory = selectedCategory === ALL_CATEGORIES || catalogApp.category === selectedCategory;
        const matchesConnectedFilter = !isShowingConnectedOnly || cardConnections.length > 0;
        const accountLabels = cardConnections.map(connection => connection.accountLabel ?? '')
            .join(' ');
        const searchableText = `${catalogApp.displayName} ${catalogApp.description} ${catalogApp.category} ${accountLabels}`.toLowerCase();
        const matchesSearch = searchTerm.length === 0 || searchableText.includes(searchTerm);

        return matchesCategory && matchesConnectedFilter && matchesSearch;
    });
    const filteredCustomApps = customApps.filter((app) => {
        const displayName = getCustomDisplayName(app);
        const searchableText = `${displayName} ${app.accountLabel ?? ''}`.toLowerCase();

        return searchTerm.length === 0 || searchableText.includes(searchTerm);
    });
    const hasMatchingApps = filteredCatalogApps.length > 0 || filteredCustomApps.length > 0;
    const connectedCount = apps.filter(app => app.status === 'connected').length.toString();
    const brokenCount = apps.length - Number(connectedCount);
    const brokenLabel = `${brokenCount.toString()} ${brokenCount === 1 ? 'needs' : 'need'} attention`;
    const connectedCountLabel = `${connectedCount} connected`;
    const connectedButtonLabel = brokenCount === 0 ? connectedCountLabel : `${connectedCountLabel}, ${brokenLabel}`;
    const groupLabel = getGroupLabel(selectedCategory, isShowingConnectedOnly);
    const emptyLabel = isShowingConnectedOnly && searchTerm.length === 0 ? 'No connected apps here yet.' : 'No apps match your search.';
    // The filter leaves only what the person added, so an empty group goes, and so does the row that adds a custom app.
    const showsCatalogGroup = !isShowingConnectedOnly || filteredCatalogApps.length > 0;
    const showsCustomGroup = !isShowingConnectedOnly || filteredCustomApps.length > 0;
    const startingLabel = signInLabel === undefined ? 'Starting...' : 'Waiting...';

    function toggleConnectedOnly(): void {
        setIsShowingConnectedOnly(currentValue => !currentValue);
    }

    function showAllApps(): void {
        setIsShowingConnectedOnly(false);
        setSelectedCategory(ALL_CATEGORIES);
        setSearchQuery('');
    }

    function toggleCatalogApp(serverName: string): void {
        setExpandedCatalogApps(currentExpanded => (
            currentExpanded.includes(serverName)
                ? currentExpanded.filter(item => item !== serverName)
                : [...currentExpanded, serverName]
        ));
    }

    return (
        <section aria-label="Connect apps" className="connect-apps-panel">
            <PanelHeader className="connect-apps-header" closeLabel="Close connect apps" onClose={onClose} title="Connect apps">
                {loadState === 'ready'
                    ? (
                            <button
                                type="button"
                                className="connect-app-connected-count"
                                aria-label={connectedButtonLabel}
                                aria-pressed={isShowingConnectedOnly}
                                title={isShowingConnectedOnly ? 'Show all apps' : 'Show only connected apps'}
                                onClick={toggleConnectedOnly}
                            >
                                <FilterIcon />
                                <span>{connectedCountLabel}</span>
                                {brokenCount === 0 ? null : <span className="connect-app-broken-count" title={brokenLabel}>{brokenCount}</span>}
                            </button>
                        )
                    : null}
            </PanelHeader>
            <div className="connect-app-search-row">
                <PillField leftIcon={<SearchIcon />} className="connect-app-search-field">
                    <input
                        type="search"
                        aria-label="Search apps"
                        placeholder="Search apps"
                        value={searchQuery}
                        onChange={(event) => {
                            setSearchQuery(event.currentTarget.value);
                        }}
                    />
                </PillField>
            </div>
            <div className="connect-app-chips" role="group" aria-label="App filters">
                <button
                    type="button"
                    className="connect-app-chip connect-app-chip-connected"
                    aria-pressed={isShowingConnectedOnly}
                    disabled={loadState !== 'ready'}
                    onClick={toggleConnectedOnly}
                >
                    Connected
                </button>
                <span className="connect-app-chip-divider" aria-hidden="true" />
                {CATEGORY_FILTERS.map(category => (
                    <button
                        key={category}
                        type="button"
                        className="connect-app-chip"
                        aria-pressed={category === selectedCategory}
                        onClick={() => {
                            setSelectedCategory(category);
                        }}
                    >
                        {category}
                    </button>
                ))}
            </div>
            {notice === undefined && returnNotice === undefined ? null : <p className="connect-app-message" role="status">{returnNotice ?? notice}</p>}
            {signInLabel === undefined
                ? null
                : (
                        <p className="connect-app-message" role="status">
                            {`Finish signing in to ${signInLabel} in the other window.`}
                            <Button tone="compact" aria-label="Cancel sign-in" onClick={stopWaiting}>Cancel</Button>
                        </p>
                    )}
            {isGoogleMissing
                ? (
                        <p ref={googleMissingRef} className="connect-app-message" role="status">
                            {'Google is not set up on this server yet. The admin adds a Google client once, see the '}
                            <a href={GOOGLE_GUIDE_URL} target="_blank" rel="noopener noreferrer">Google guide</a>
                            .
                        </p>
                    )
                : null}
            {selectedBotId !== undefined && isBitwardenSetupOpen
                ? <BitwardenSetupForm botId={selectedBotId} onClose={() => { setIsBitwardenSetupOpen(false); }} />
                : null}
            {selectedBotId === undefined ? <p className="connect-app-problem">Choose a bot before connecting an app.</p> : null}
            {loadState === 'loading' ? <p className="connect-app-message">Loading apps...</p> : null}
            {loadState === 'failed' ? <p className="connect-app-problem">The connected apps could not be loaded.</p> : null}
            {problem === undefined ? null : <p className="connect-app-problem" role="alert">{problem}</p>}
            {!hasMatchingApps && loadState === 'ready'
                ? (
                        <p className="connect-app-message">
                            {emptyLabel}
                            {isShowingConnectedOnly ? <Button tone="compact" onClick={showAllApps}>Show all apps</Button> : null}
                        </p>
                    )
                : null}
            <div className="connect-app-sections">
                {showsCatalogGroup
                    ? (
                            <div className="connect-app-section">
                                <ListGroup label={groupLabel} className="connect-app-group">
                                    <div className="connect-app-grid">
                                        {filteredCatalogApps.map((catalogApp) => {
                                            const cardConnections = findCardConnections(catalogApp, apps);
                                            const isStarting = startingAppName === catalogApp.serverName || (startingAppName?.startsWith(`${catalogApp.serverName}-`) === true);
                                            const { description, isConnected, needsAttention } = describeCard(catalogApp, cardConnections);
                                            const isLegacyGithubCard = cardConnections.length === 1 && cardConnections[0]?.id === GITHUB_CONNECTION.id;
                                            const supportsMultipleAccounts = catalogApp.serverName !== BITWARDEN_SERVER_NAME && !isLegacyGithubCard;
                                            const showsAccountList = isConnected && supportsMultipleAccounts;
                                            const isAddingHere = addingCatalogServer === catalogApp.serverName;

                                            if (showsAccountList) {
                                                const isExpanded = expandedCatalogApps.includes(catalogApp.serverName);
                                                const panelId = `${idPrefix}-app-${catalogApp.serverName}`;

                                                return (
                                                    <div key={catalogApp.serverName} className="connect-app-card is-connected">
                                                        <div className="connect-app-card-head">
                                                            <button
                                                                type="button"
                                                                className="connect-app-card-toggle"
                                                                aria-expanded={isExpanded}
                                                                aria-controls={panelId}
                                                                onClick={() => {
                                                                    toggleCatalogApp(catalogApp.serverName);
                                                                }}
                                                            >
                                                                <span className="connect-app-chevron" aria-hidden="true">
                                                                    <ChevronIcon />
                                                                </span>
                                                                <AppIcon app={catalogApp} />
                                                                <span className="connect-app-card-copy">
                                                                    <span className="connect-app-card-title">{catalogApp.displayName}</span>
                                                                    <span className={needsAttention ? 'connect-app-card-description is-attention' : 'connect-app-card-description'}>{description}</span>
                                                                </span>
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="connect-app-add-btn"
                                                                aria-label={`Add account for ${catalogApp.displayName}`}
                                                                aria-expanded={isAddingHere}
                                                                disabled={selectedBotId === undefined || startingAppName !== undefined}
                                                                onClick={() => {
                                                                    setProblem(undefined);
                                                                    setAddingCatalogServer(current => (current === catalogApp.serverName ? undefined : catalogApp.serverName));
                                                                    setAddAccountLabel('');
                                                                }}
                                                            >
                                                                <PlusIcon />
                                                                <span>Account</span>
                                                            </button>
                                                        </div>
                                                        {isAddingHere
                                                            ? (
                                                                    <form
                                                                        className="connect-app-inline-form"
                                                                        onSubmit={(event) => {
                                                                            handleAddCatalogAccount(event, catalogApp);
                                                                        }}
                                                                    >
                                                                        <input
                                                                            type="text"
                                                                            className="connect-app-inline-input"
                                                                            aria-label={`New ${catalogApp.displayName} account name`}
                                                                            placeholder="Account name (e.g. Work)"
                                                                            maxLength={MAX_ACCOUNT_LABEL_LENGTH}
                                                                            value={addAccountLabel}
                                                                            onChange={(event) => {
                                                                                setAddAccountLabel(event.currentTarget.value);
                                                                            }}
                                                                        />
                                                                        <div className="connect-app-inline-actions">
                                                                            <button
                                                                                type="submit"
                                                                                className="connect-app-connect-btn"
                                                                                disabled={selectedBotId === undefined || startingAppName !== undefined}
                                                                            >
                                                                                {isStarting ? startingLabel : 'Connect'}
                                                                            </button>
                                                                            <button
                                                                                type="button"
                                                                                className="connect-app-quiet-btn"
                                                                                onClick={() => {
                                                                                    setAddingCatalogServer(undefined);
                                                                                    setAddAccountLabel('');
                                                                                }}
                                                                            >
                                                                                Cancel
                                                                            </button>
                                                                        </div>
                                                                    </form>
                                                                )
                                                            : null}
                                                        {isExpanded
                                                            ? (
                                                                    <div id={panelId} className="connect-app-accounts">
                                                                        {cardConnections.map((connection, index) => {
                                                                            const accountTitle = connection.accountLabel ?? 'Default';
                                                                            const isRenaming = renamingAppId === connection.id;
                                                                            const isRemoving = removingIds.includes(connection.id);
                                                                            const removeLabel = removeAriaLabel(catalogApp.displayName, connection, cardConnections.length, index);

                                                                            return (
                                                                                <div key={connection.id} className="connect-app-account-row">
                                                                                    {isRenaming
                                                                                        ? (
                                                                                                <form
                                                                                                    className="connect-app-inline-form"
                                                                                                    onSubmit={(event) => {
                                                                                                        void handleRenameSubmit(event, connection);
                                                                                                    }}
                                                                                                >
                                                                                                    <input
                                                                                                        type="text"
                                                                                                        className="connect-app-inline-input"
                                                                                                        aria-label={`Rename ${catalogApp.displayName} account`}
                                                                                                        placeholder="Account name"
                                                                                                        maxLength={MAX_ACCOUNT_LABEL_LENGTH}
                                                                                                        value={renameDraft}
                                                                                                        onChange={(event) => {
                                                                                                            setRenameDraft(event.currentTarget.value);
                                                                                                        }}
                                                                                                    />
                                                                                                    <div className="connect-app-inline-actions">
                                                                                                        <button type="submit" className="connect-app-connect-btn" disabled={isSavingRename}>
                                                                                                            {isSavingRename ? 'Saving...' : 'Save'}
                                                                                                        </button>
                                                                                                        <button
                                                                                                            type="button"
                                                                                                            className="connect-app-quiet-btn"
                                                                                                            onClick={() => {
                                                                                                                setRenamingAppId(undefined);
                                                                                                                setRenameDraft('');
                                                                                                            }}
                                                                                                        >
                                                                                                            Cancel
                                                                                                        </button>
                                                                                                    </div>
                                                                                                </form>
                                                                                            )
                                                                                        : (
                                                                                                <>
                                                                                                    <div className="connect-app-account-copy">
                                                                                                        <span className="connect-app-account-name">{accountTitle}</span>
                                                                                                        {connection.status === 'connected'
                                                                                                            ? null
                                                                                                            : <span className="connect-app-account-status is-attention">{getStatusLabel(connection.status)}</span>}
                                                                                                    </div>
                                                                                                    <div className="connect-app-account-actions">
                                                                                                        <button
                                                                                                            type="button"
                                                                                                            className="connect-app-quiet-btn"
                                                                                                            aria-label={`Rename ${catalogApp.displayName} ${accountTitle}`}
                                                                                                            onClick={() => {
                                                                                                                setRenamingAppId(connection.id);
                                                                                                                setRenameDraft(connection.accountLabel ?? '');
                                                                                                            }}
                                                                                                        >
                                                                                                            Rename
                                                                                                        </button>
                                                                                                        <button
                                                                                                            type="button"
                                                                                                            className="connect-app-remove-btn"
                                                                                                            disabled={isRemoving}
                                                                                                            aria-label={removeLabel}
                                                                                                            onClick={() => {
                                                                                                                handleRemove([connection.id]);
                                                                                                            }}
                                                                                                        >
                                                                                                            Remove
                                                                                                        </button>
                                                                                                    </div>
                                                                                                </>
                                                                                            )}
                                                                                </div>
                                                                            );
                                                                        })}
                                                                    </div>
                                                                )
                                                            : null}
                                                    </div>
                                                );
                                            }

                                            const cardIds = cardConnections.map(connection => connection.id);
                                            const setUpButton = (
                                                <Button
                                                    tone="compact"
                                                    disabled={selectedBotId === undefined}
                                                    aria-label={`Set up ${catalogApp.displayName}`}
                                                    onClick={() => {
                                                        setIsBitwardenSetupOpen(true);
                                                    }}
                                                >
                                                    Set up
                                                </Button>
                                            );
                                            const connectOrRemoveButton = !isConnected
                                                ? (
                                                        <Button
                                                            tone="compact"
                                                            className="connect-app-connect-btn"
                                                            disabled={selectedBotId === undefined || startingAppName !== undefined}
                                                            aria-label={`Connect ${catalogApp.displayName}`}
                                                            onClick={() => {
                                                                handleConnect(catalogApp.serverName, catalogApp.url);
                                                            }}
                                                        >
                                                            {isStarting ? startingLabel : 'Connect'}
                                                        </Button>
                                                    )
                                                : (
                                                        <Button
                                                            tone="compact"
                                                            className="connect-app-remove-btn"
                                                            disabled={cardIds.some(cardId => removingIds.includes(cardId))}
                                                            aria-label={`Remove ${catalogApp.displayName}`}
                                                            onClick={() => {
                                                                handleRemove(cardIds);
                                                            }}
                                                        >
                                                            Remove
                                                        </Button>
                                                    );
                                            // Bitwarden is no connection. Its button opens the setup form, which also forgets the account.
                                            const actionButton = catalogApp.serverName === BITWARDEN_SERVER_NAME ? setUpButton : connectOrRemoveButton;

                                            return (
                                                <div key={catalogApp.serverName} className="connect-app-card">
                                                    <AppIcon app={catalogApp} />
                                                    <div className="connect-app-card-copy">
                                                        <span className="connect-app-card-title">{catalogApp.displayName}</span>
                                                        <span className={needsAttention ? 'connect-app-card-description is-attention' : 'connect-app-card-description'}>{description}</span>
                                                    </div>
                                                    {actionButton}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </ListGroup>
                            </div>
                        )
                    : null}
                {showsCustomGroup
                    ? (
                            <div className="connect-app-section">
                                <ListGroup label="Custom" className="connect-app-group">
                                    {filteredCustomApps.map((app) => {
                                        const displayName = getCustomDisplayName(app);
                                        const title = app.accountLabel === undefined ? displayName : `${displayName} (${app.accountLabel})`;
                                        const removeButton = (
                                            <Button
                                                tone="compact"
                                                className="connect-app-remove-btn"
                                                disabled={removingIds.includes(app.id)}
                                                aria-label={`Remove ${title}`}
                                                onClick={() => {
                                                    handleRemove([app.id]);
                                                }}
                                            >
                                                Remove
                                            </Button>
                                        );

                                        return (
                                            <ListRow
                                                key={app.id}
                                                className="connect-app-row"
                                                title={title}
                                                description={getStatusLabel(app.status)}
                                                leadingIcon={<CustomAppIcon />}
                                                trailingControl={removeButton}
                                            />
                                        );
                                    })}
                                    {isShowingConnectedOnly
                                        ? null
                                        : (
                                                <ListRow
                                                    className="connect-app-row connect-app-add-row"
                                                    title="Add custom app"
                                                    description="Connect any app by its address."
                                                    leadingIcon={<CustomAppIcon />}
                                                    trailingControl={(
                                                        <Button
                                                            tone="compact"
                                                            aria-label="Add custom app"
                                                            aria-expanded={isCustomFormOpen}
                                                            onClick={() => {
                                                                setIsCustomFormOpen(currentValue => !currentValue);
                                                            }}
                                                        >
                                                            {isCustomFormOpen ? 'Cancel' : 'Add'}
                                                        </Button>
                                                    )}
                                                />
                                            )}
                                    {isCustomFormOpen && !isShowingConnectedOnly
                                        ? (
                                                <form className="connect-app-custom-form" onSubmit={handleCustomSubmit}>
                                                    <CustomAppIcon />
                                                    <div className="connect-app-custom-copy">
                                                        <strong>Custom app</strong>
                                                        <Field label="Connect any app by its address.">
                                                            <input
                                                                type="url"
                                                                placeholder="https://example.com/mcp"
                                                                value={customAddress}
                                                                onChange={(event) => {
                                                                    setCustomAddress(event.currentTarget.value);
                                                                }}
                                                            />
                                                        </Field>
                                                        <Field label="Account name (optional)">
                                                            <input
                                                                type="text"
                                                                placeholder="e.g. Work"
                                                                maxLength={MAX_ACCOUNT_LABEL_LENGTH}
                                                                value={customAccountLabel}
                                                                onChange={(event) => {
                                                                    setCustomAccountLabel(event.currentTarget.value);
                                                                }}
                                                            />
                                                        </Field>
                                                    </div>
                                                    <Button
                                                        type="submit"
                                                        tone="compact"
                                                        className="connect-app-connect-btn"
                                                        aria-label="Connect custom app"
                                                        disabled={selectedBotId === undefined || startingAppName !== undefined}
                                                    >
                                                        {startingAppName?.startsWith('custom-') ? startingLabel : 'Connect'}
                                                    </Button>
                                                </form>
                                            )
                                        : null}
                                </ListGroup>
                            </div>
                        )
                    : null}
            </div>
        </section>
    );
}

export { ConnectAppsPanel };
export type { ConnectAppsPanelProps };
