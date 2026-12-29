import { getCodexAuthStatus } from '../codexAuth/getCodexAuthStatus.ts';
import type { CodexAppServerOptions } from '../codexAuth/openCodexAppServer.ts';
import { signOutCodex } from '../codexAuth/signOutCodex.ts';
import { startCodexLogin } from '../codexAuth/startCodexLogin.ts';
import type { CodexLoginFailureReason } from '../codexAuth/startCodexLogin.ts';
import type { ProviderSignIn } from '../setup/SetupConversation.ts';
import type { ProviderAccountId } from './providerAccounts.ts';

interface ChatgptSignInOptions extends CodexAppServerOptions {
    id?: ProviderAccountId | undefined;
    label?: string | undefined;
}

const FAILURES: Record<CodexLoginFailureReason, string> = {
    timeout: 'ChatGPT sign-in timed out.',
    cliMissing: 'The Codex CLI is missing.',
    exitedWithError: 'ChatGPT sign-in failed.',
    cancelled: 'ChatGPT sign-in was cancelled.',
    refused: 'OpenAI refused the sign-in.',
};

const STATUS_CACHE_MS = 5 * 60 * 1000;

// The ChatGPT subscription signs in by device code in CloudBot's own Codex home, never in the owner's ~/.codex.
function createChatgptSignIn(options: ChatgptSignInOptions): ProviderSignIn {
    let checkedAt = 0;
    let cachedStatus: boolean | undefined;
    let inFlightCheck: Promise<boolean | undefined> | undefined;
    let generation = 0;

    const forgetStatus = (): void => {
        generation += 1;
        checkedAt = 0;
        cachedStatus = undefined;
        inFlightCheck = undefined;
    };

    const runStatusCheck = async (started: number): Promise<boolean | undefined> => {
        try {
            const status = await getCodexAuthStatus(options);

            if (started === generation) {
                cachedStatus = status.isLoggedIn;
                checkedAt = Date.now();
            }

            return status.isLoggedIn;
        } catch {
            // An unavailable status does not mean the owner signed out.
            return undefined;
        }
    };

    return {
        id: options.id ?? 'chatgpt',
        label: options.label ?? 'ChatGPT',
        site: 'OpenAI',
        signOut: async () => {
            await signOutCodex(options);
            forgetStatus();
        },
        start: () => {
            forgetStatus();
            const session = startCodexLogin(options);
            const link = session.deviceCode.then(deviceCode => (deviceCode === null ? null : { url: deviceCode.verificationUrl, code: deviceCode.userCode }));
            const finished = session.finished.then((result) => {
                forgetStatus();

                return result.ok ? { ok: true as const } : { ok: false as const, reason: FAILURES[result.reason] };
            });

            return { link, finished, cancel: session.cancel };
        },
        isSignedIn: () => {
            if (cachedStatus !== undefined && Date.now() - checkedAt < STATUS_CACHE_MS) {
                return Promise.resolve(cachedStatus);
            }

            if (inFlightCheck !== undefined) {
                return inFlightCheck;
            }

            const started = generation;
            const running = runStatusCheck(started)
                .finally(() => {
                    if (inFlightCheck === running) {
                        inFlightCheck = undefined;
                    }
                });

            inFlightCheck = running;

            return running;
        },
    };
}

export { createChatgptSignIn };
export type { ChatgptSignInOptions };
