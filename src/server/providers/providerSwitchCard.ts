import type { ChoiceBody } from '../../shared/chatTypes.ts';
import { fallbackProviderAccountLabel } from './providerAccounts.ts';
import type { ProviderAccountId } from './providerAccounts.ts';

// The answer that keeps the bot on its provider and lets the usage wait run out.
const KEEP_WAITING_CHOICE_ID = 'wait';

// The card posted after a usage limit. It has one button for each other connected provider, and one to keep waiting.
// Switching is always a manual choice by the owner, never automatic rotation.
function buildProviderSwitchCard(
    current: ProviderAccountId,
    others: ProviderAccountId[],
    labelFor: (provider: ProviderAccountId) => string = fallbackProviderAccountLabel,
): ChoiceBody {
    const switchOptions = others.map(provider => ({ id: provider, label: labelFor(provider) }));

    return {
        kind: 'choice',
        prompt: `${labelFor(current)} reached its usage limit. Switch to another provider?`,
        options: [...switchOptions, { id: KEEP_WAITING_CHOICE_ID, label: 'Keep waiting' }],
        isProviderSwitch: true,
    };
}

export { KEEP_WAITING_CHOICE_ID, buildProviderSwitchCard };
