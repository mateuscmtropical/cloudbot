import type { ReactElement } from 'react';

import type { BotSummary } from '../../shared/chatTypes.ts';
import type { VoiceCallController } from '../useVoiceCall.ts';
import { CloudMascot } from './CloudMascot.tsx';
import { MicIcon, MicOffIcon, PhoneOffIcon, SettingsIcon } from './icons.tsx';

interface VoiceCallBarProps {
    bot: BotSummary;
    call: VoiceCallController;
}

function describeBarStatus(call: VoiceCallController): string | undefined {
    if (call.botActivity === 'approvalRequired') {
        return 'Approval card in chat';
    }

    if (call.botActivity === 'working') {
        return 'Asking bot...';
    }

    if (call.status === 'connecting') {
        return 'Connecting...';
    }

    if (call.status === 'reconnecting') {
        return call.reconnectReason === 'voiceChange'
            ? `Switching to ${call.settings.voice}...`
            : 'Reconnecting...';
    }

    return undefined;
}

function VoiceCallBar({ bot, call }: VoiceCallBarProps): ReactElement {
    const statusHint = describeBarStatus(call);
    const mascotMood = call.botActivity === 'approvalRequired'
        ? 'waiting'
        : call.botActivity === 'working'
            ? 'thinking'
            : call.isSpeaking
                ? 'done'
                : 'idle';

    return (
        <div
            className="voice-call-bar"
            role="region"
            data-no-pull="true"
            aria-label={`Voice call with ${bot.name}`}
            data-status={call.status}
        >
            <button
                type="button"
                className="voice-call-bar-main"
                aria-label="Expand voice call"
                onClick={() => {
                    call.setExpanded(true);
                }}
            >
                <span className={call.isSpeaking ? 'voice-call-bar-avatar is-speaking' : 'voice-call-bar-avatar'} aria-hidden="true">
                    <CloudMascot
                        color={bot.mascotColor}
                        shape={bot.mascotShape}
                        eyes={bot.mascotEyes}
                        state={mascotMood}
                        size={26}
                    />
                </span>
                <span className="voice-call-bar-center">
                    <span className="voice-call-waveform" aria-hidden="true">
                        {call.waveformLevels.map((level, index) => {
                            const heightPercent = Math.round(14 + level * 86);

                            return (
                                <span
                                    key={index}
                                    className={call.isMuted && !call.isSpeaking ? 'voice-call-wave-bar is-muted' : 'voice-call-wave-bar'}
                                    style={{ height: `${String(heightPercent)}%` }}
                                />
                            );
                        })}
                    </span>
                    {statusHint === undefined
                        ? null
                        : (
                                <span className={call.botActivity === 'approvalRequired' ? 'voice-call-bar-hint is-warning' : 'voice-call-bar-hint'}>
                                    {statusHint}
                                </span>
                            )}
                </span>
            </button>

            <div className="voice-call-bar-actions">
                <button
                    type="button"
                    className="voice-call-circle"
                    aria-label="Voice call settings"
                    onClick={() => {
                        call.setExpanded(true);
                    }}
                >
                    <SettingsIcon />
                </button>
                <button
                    type="button"
                    className={call.isMuted ? 'voice-call-circle is-muted-active' : 'voice-call-circle'}
                    aria-label={call.isMuted ? 'Unmute microphone' : 'Mute microphone'}
                    aria-pressed={call.isMuted}
                    onClick={call.toggleMute}
                >
                    {call.isMuted ? <MicOffIcon /> : <MicIcon />}
                </button>
                <button
                    type="button"
                    className="voice-call-circle is-hangup"
                    aria-label="End voice call"
                    onClick={call.endCall}
                >
                    <PhoneOffIcon />
                </button>
            </div>
        </div>
    );
}

export { VoiceCallBar };
export type { VoiceCallBarProps };
