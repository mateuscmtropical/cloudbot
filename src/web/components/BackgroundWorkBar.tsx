import type { ReactElement } from 'react';

interface BackgroundWorkBarProps {
    // What the bot does in the background, one description per task.
    tasks: string[];
    onStop: () => void;
}

// A line above the message box while work goes on beside the chat. The bot can be talked to meanwhile, so the send button
// stays a send button, and this is where that work is stopped.
function BackgroundWorkBar({ tasks, onStop }: BackgroundWorkBarProps): ReactElement | null {
    if (tasks.length === 0) {
        return null;
    }

    const countText = tasks.length === 1 ? '1 task in the background' : `${String(tasks.length)} tasks in the background`;
    const taskList = tasks.join(', ');

    return (
        <div className="background-work" role="status">
            <span className="background-work-dot" aria-hidden="true" />
            <span className="background-work-count">{countText}</span>
            <span className="background-work-tasks" title={taskList}>{taskList}</span>
            <button type="button" className="background-work-stop" aria-label="Stop the background work" onClick={onStop}>Stop</button>
        </div>
    );
}

export { BackgroundWorkBar };
