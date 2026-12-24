import { useEffect, useState } from 'react';

import type { ProviderUsageSummary } from '../shared/providerTypes.ts';
import { getBotUsage } from './apiClient.ts';

type BotUsage = ProviderUsageSummary | 'loading' | 'failed';

interface KeptUsage {
    changeCount: number;
    usage: ProviderUsageSummary | 'failed';
}

// The server keeps an answer for a minute, so a read just after that gets a new one.
const NEXT_READ_MS = 61_000;
// Nothing is spent here while the bot rests, but another bot or device may use the same plan.
const IDLE_READ_MS = 300_000;

// The plan usage of the provider the bot runs on. It is read again when a turn starts or ends, each minute during a turn,
// once a minute after it, and then now and then. A hidden page asks for nothing until it is back.
function useBotUsage(botId: string, isRunning: boolean, changeCount: number, refreshCount = 0): BotUsage {
    const [kept, setKept] = useState<KeptUsage | undefined>(undefined);

    useEffect(() => {
        let isCurrent = true;
        let nextReadMs = NEXT_READ_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;

        function read(): void {
            clearTimeout(timer);

            if (document.visibilityState === 'hidden') {
                return;
            }

            timer = setTimeout(read, nextReadMs);
            nextReadMs = isRunning ? NEXT_READ_MS : IDLE_READ_MS;

            getBotUsage(botId)
                .then((usage) => {
                    if (isCurrent) {
                        setKept({ changeCount, usage });
                    }
                })
                .catch(() => {
                    // The last numbers of the same provider are better than none. The next read replaces them.
                    if (isCurrent) {
                        setKept(current => (current?.changeCount === changeCount ? current : { changeCount, usage: 'failed' }));
                    }
                });
        }

        read();
        document.addEventListener('visibilitychange', read);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', read);
        };
    }, [botId, isRunning, changeCount, refreshCount]);

    // Numbers from before a change of provider belong to the old one.
    return kept?.changeCount === changeCount ? kept.usage : 'loading';
}

export { useBotUsage };
export type { BotUsage };
