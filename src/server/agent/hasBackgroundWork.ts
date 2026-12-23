import type { RunningSubagent } from '../../shared/chatTypes.ts';

interface ReportedWork {
    // The background work that is no subagent.
    tasks: string[];
    subagents?: RunningSubagent[] | undefined;
}

// True while anything goes on that does not end with the reply. A subagent the reply waits for does not count.
function hasBackgroundWork({ tasks, subagents = [] }: ReportedWork): boolean {
    return tasks.length > 0 || subagents.some(subagent => subagent.isInBackground);
}

export { hasBackgroundWork };
