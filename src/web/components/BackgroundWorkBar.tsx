import { useEffect, useId, useState } from 'react';
import type { MouseEvent, ReactElement } from 'react';

import type { RunningBackgroundTask, RunningSubagent } from '../../shared/chatTypes.ts';
import { shortModelName } from '../../shared/shortModelName.ts';
import { formatElapsed } from '../formatElapsed.ts';
import { formatTokenCount } from '../formatTokens.ts';
import { ChevronIcon } from './icons.tsx';

interface StopTaskTarget {
    id: string;
    description: string;
    kind: 'subagent' | 'task';
}

interface BackgroundWorkBarProps {
    // What the bot does in the background besides subagents, one description per task.
    tasks: string[];
    // Structured background tasks with ids, start times and optional live metadata.
    taskItems?: RunningBackgroundTask[] | undefined;
    // The subagents that work now, also the ones the reply waits for.
    subagents?: RunningSubagent[] | undefined;
    onStop: () => void;
    onStopTask?: ((target: StopTaskTarget) => void) | undefined;
}

interface WorkRowItem {
    key: string;
    id?: string | undefined;
    description: string;
    kind: 'subagent' | 'task';
    startedAt?: number | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    contextTokens?: number | undefined;
}

interface SubagentListProps {
    id: string;
    items: WorkRowItem[];
    onStopTask?: ((target: StopTaskTarget) => void) | undefined;
}

const TICK_MS = 1000;
const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea';

function describeCount(subagentCount: number, taskCount: number): string {
    const subagentText = subagentCount === 1 ? '1 subagent' : `${String(subagentCount)} subagents`;
    const taskText = taskCount === 1 ? '1 task' : `${String(taskCount)} tasks`;

    if (subagentCount === 0) {
        return `${taskText} in the background`;
    }

    // Short enough for one line on a phone, next to the buttons.
    return taskCount === 0 ? `${subagentText} running` : `${subagentText}, ${taskText}`;
}

function buildWorkItems(subagents: RunningSubagent[], tasks: string[], taskItems: RunningBackgroundTask[] | undefined): WorkRowItem[] {
    const subagentRows: WorkRowItem[] = subagents.map(subagent => ({
        key: `subagent-${subagent.id}`,
        id: subagent.id,
        description: subagent.description,
        kind: 'subagent',
        startedAt: subagent.startedAt,
        model: subagent.model,
        effort: subagent.effort,
        contextTokens: subagent.contextTokens,
    }));

    if (taskItems !== undefined && taskItems.length > 0) {
        const taskRows: WorkRowItem[] = taskItems.map(task => ({
            key: `task-${task.id}`,
            id: task.id,
            description: task.description,
            kind: 'task',
            startedAt: task.startedAt,
            model: task.model,
            effort: task.effort,
            contextTokens: task.contextTokens,
        }));

        return [...subagentRows, ...taskRows];
    }

    const legacyTaskRows: WorkRowItem[] = tasks.map((description, index) => ({
        key: `task-legacy-${String(index)}-${description}`,
        description,
        kind: 'task',
    }));

    return [...subagentRows, ...legacyTaskRows];
}

// One row per running subagent or background task, with live elapsed time, known metadata, and its own stop button.
function SubagentList({ id, items, onStopTask }: SubagentListProps): ReactElement {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => {
            const time = Date.now();

            setNow(time);
        }, TICK_MS);

        return () => {
            clearInterval(timer);
        };
    }, []);

    return (
        <ul id={id} className="background-work-list" aria-label="Running now">
            {items.map((item) => {
                const metaParts: string[] = [];
                const displayModel = shortModelName(item.model);

                if (displayModel !== null) {
                    metaParts.push(displayModel);
                }

                if (item.effort !== undefined) {
                    metaParts.push(item.effort);
                }

                if (item.contextTokens !== undefined) {
                    const formattedTokens = formatTokenCount(item.contextTokens);

                    metaParts.push(`${formattedTokens} tokens`);
                }

                const stopId = item.id;
                const canStopItem = stopId !== undefined && onStopTask !== undefined;

                return (
                    <li key={item.key} className="background-work-item">
                        <div className="background-work-item-main">
                            <span className="background-work-name" title={item.description}>{item.description}</span>
                            {metaParts.length > 0
                                ? (
                                        <span className="background-work-meta">
                                            {metaParts.join(' · ')}
                                        </span>
                                    )
                                : null}
                        </div>
                        {item.startedAt === undefined
                            ? null
                            : <span className="background-work-time">{formatElapsed(now - item.startedAt)}</span>}
                        {canStopItem
                            ? (
                                    <button
                                        type="button"
                                        className="background-work-item-stop"
                                        aria-label={`Stop ${item.description}`}
                                        onClick={() => {
                                            onStopTask({ id: stopId, description: item.description, kind: item.kind });
                                        }}
                                    >
                                        Stop
                                    </button>
                                )
                            : null}
                    </li>
                );
            })}
        </ul>
    );
}

// Above the message box while subagents work or other work goes on beside the chat: how many, and what each one does. The bot
// can be talked to during background work, so the send button stays a send button, and this is where that work is stopped.
function BackgroundWorkBar({ tasks, taskItems, subagents = [], onStop, onStopTask }: BackgroundWorkBarProps): ReactElement | null {
    const [isListOpen, setIsListOpen] = useState(false);
    const listId = useId();
    const taskCount = taskItems !== undefined && taskItems.length > 0 ? taskItems.length : tasks.length;
    const hasWork = taskCount > 0 || subagents.length > 0;

    // Reset to closed whenever all background work ends, so the next wave of tasks or subagents starts closed too.
    if (!hasWork && isListOpen) {
        setIsListOpen(false);
    }

    if (!hasWork) {
        return null;
    }

    const items = buildWorkItems(subagents, tasks, taskItems);
    const isListShown = isListOpen;
    // Stop in the message box ends a subagent the reply waits for, so this Stop is only for work in the background.
    const hasBackgroundWork = taskCount > 0 || subagents.some(subagent => subagent.isInBackground);
    const names = items.map(item => item.description)
        .join(', ');
    const toggleList = (): void => {
        setIsListOpen(isOpen => !isOpen);
    };
    const handleCardClick = (event: MouseEvent<HTMLDivElement>): void => {
        const target = event.target instanceof Element ? event.target : null;

        if (target?.closest(INTERACTIVE_SELECTOR) !== null) {
            return;
        }

        toggleList();
    };

    return (
        <div className="background-work" onClick={handleCardClick}>
            <div className="background-work-line">
                <button
                    type="button"
                    className="background-work-toggle"
                    aria-label={isListOpen ? 'Hide what runs' : 'Show what runs'}
                    aria-expanded={isListOpen}
                    aria-controls={isListOpen ? listId : undefined}
                    onClick={toggleList}
                >
                    <span className="background-work-dot" aria-hidden="true" />
                    <span className="background-work-count" role="status">{describeCount(subagents.length, taskCount)}</span>
                    <span className="background-work-tasks" title={names}>{isListShown ? '' : names}</span>
                    <span className="background-work-chevron" aria-hidden="true"><ChevronIcon /></span>
                </button>
                {hasBackgroundWork
                    ? <button type="button" className="background-work-stop" aria-label="Stop the background work" onClick={onStop}>Stop</button>
                    : null}
            </div>
            {isListShown ? <SubagentList id={listId} items={items} onStopTask={onStopTask} /> : null}
        </div>
    );
}

export { BackgroundWorkBar };
export type { BackgroundWorkBarProps, StopTaskTarget };
