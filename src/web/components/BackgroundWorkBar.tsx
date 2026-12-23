import { useEffect, useId, useState } from 'react';
import type { ReactElement } from 'react';

import type { RunningSubagent } from '../../shared/chatTypes.ts';
import { formatElapsed } from '../formatElapsed.ts';
import { ChevronIcon } from './icons.tsx';

interface BackgroundWorkBarProps {
    // What the bot does in the background besides subagents, one description per task.
    tasks: string[];
    // The subagents that work now, also the ones the reply waits for.
    subagents?: RunningSubagent[] | undefined;
    onStop: () => void;
}

interface SubagentListProps {
    id: string;
    subagents: RunningSubagent[];
    tasks: string[];
}

const TICK_MS = 1000;

function describeCount(subagentCount: number, taskCount: number): string {
    const subagentText = subagentCount === 1 ? '1 subagent' : `${String(subagentCount)} subagents`;
    const taskText = taskCount === 1 ? '1 task' : `${String(taskCount)} tasks`;

    if (subagentCount === 0) {
        return `${taskText} in the background`;
    }

    // Short enough for one line on a phone, next to the buttons.
    return taskCount === 0 ? `${subagentText} running` : `${subagentText}, ${taskText}`;
}

// One line per subagent, with how long it has run. The other tasks follow, since the line above counts them too.
function SubagentList({ id, subagents, tasks }: SubagentListProps): ReactElement {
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
            {subagents.map(subagent => (
                <li key={subagent.id}>
                    <span className="background-work-name" title={subagent.description}>{subagent.description}</span>
                    <span className="background-work-time">{formatElapsed(now - subagent.startedAt)}</span>
                </li>
            ))}
            {tasks.map((task, index) => (
                <li key={`${String(index)}-${task}`}>
                    <span className="background-work-name" title={task}>{task}</span>
                </li>
            ))}
        </ul>
    );
}

// Above the message box while subagents work or other work goes on beside the chat: how many, and what each one does. The bot
// can be talked to during background work, so the send button stays a send button, and this is where that work is stopped.
function BackgroundWorkBar({ tasks, subagents = [], onStop }: BackgroundWorkBarProps): ReactElement | null {
    const [isListOpen, setIsListOpen] = useState(true);
    const listId = useId();

    if (tasks.length === 0 && subagents.length === 0) {
        return null;
    }

    const hasSubagents = subagents.length > 0;
    const isListShown = hasSubagents && isListOpen;
    // Stop in the message box ends a subagent the reply waits for, so this Stop is only for work in the background.
    const hasBackgroundWork = tasks.length > 0 || subagents.some(subagent => subagent.isInBackground);
    const names = [...subagents.map(subagent => subagent.description), ...tasks].join(', ');

    return (
        <div className="background-work">
            <div className="background-work-line">
                <span className="background-work-dot" aria-hidden="true" />
                <span className="background-work-count" role="status">{describeCount(subagents.length, tasks.length)}</span>
                <span className="background-work-tasks" title={names}>{isListShown ? '' : names}</span>
                {hasSubagents
                    ? (
                            <button
                                type="button"
                                className="background-work-toggle"
                                aria-label={isListOpen ? 'Hide what runs' : 'Show what runs'}
                                aria-expanded={isListOpen}
                                aria-controls={isListOpen ? listId : undefined}
                                onClick={() => {
                                    setIsListOpen(isOpen => !isOpen);
                                }}
                            >
                                <ChevronIcon />
                            </button>
                        )
                    : null}
                {hasBackgroundWork
                    ? <button type="button" className="background-work-stop" aria-label="Stop the background work" onClick={onStop}>Stop</button>
                    : null}
            </div>
            {isListShown ? <SubagentList id={listId} subagents={subagents} tasks={tasks} /> : null}
        </div>
    );
}

export { BackgroundWorkBar };
