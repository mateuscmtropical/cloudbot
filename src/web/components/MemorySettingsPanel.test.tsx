// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryMaintenanceReport, MemorySettingsOverview } from '../../shared/memorySettingsTypes.ts';
import * as apiClient from '../apiClient.ts';
import { MemorySettingsPanel } from './MemorySettingsPanel.tsx';

function makeOverview(overrides: Partial<MemorySettingsOverview> = {}): MemorySettingsOverview {
    return {
        isGroup: false,
        canManage: true,
        isServiceReady: true,
        observationRetentionDays: 90,
        bots: [
            { botId: 'bot-1', botName: 'Ana', captureEnabled: true },
        ],
        profile: {
            enabled: true,
            isGroup: false,
            entriesCount: 1,
            digestBytes: 90,
            entries: [
                { path: 'profile/style.md', category: 'style', statement: 'Keep answers short.' },
            ],
            doNotRecord: ['salary'],
        },
        ...overrides,
    };
}

describe('MemorySettingsPanel', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(cleanup);

    it('toggles per-bot automatic capture and saves observation retention', async () => {
        vi.spyOn(apiClient, 'getMemorySettings')
            .mockResolvedValue(makeOverview());
        const updateSpy = vi.spyOn(apiClient, 'updateMemorySettings')
            .mockImplementation(payload => Promise.resolve(makeOverview({
                observationRetentionDays: payload.observationRetentionDays ?? 90,
                bots: [
                    { botId: 'bot-1', botName: 'Ana', captureEnabled: payload.botCapture?.enabled ?? true },
                ],
            })));

        render(<MemorySettingsPanel onClose={vi.fn()} />);

        const toggle = await screen.findByRole('switch', { name: 'Automatic capture for Ana' });

        fireEvent.click(toggle);

        await waitFor(() => {
            expect(updateSpy)
                .toHaveBeenCalledWith({ botCapture: { botId: 'bot-1', enabled: false } });
        });

        const retentionInput = screen.getByLabelText(/Raw observation retention/);

        fireEvent.change(retentionInput, { target: { value: '30' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save retention' }));

        await waitFor(() => {
            expect(updateSpy)
                .toHaveBeenCalledWith({ observationRetentionDays: 30 });
        });
    });

    it('saves the profile blocklist, confirms forgetting an entry and runs report-only maintenance', async () => {
        vi.spyOn(apiClient, 'getMemorySettings')
            .mockResolvedValue(makeOverview());
        const saveBlocklistSpy = vi.spyOn(apiClient, 'saveMemoryProfileDoNotRecord')
            .mockResolvedValue({
                enabled: true,
                isGroup: false,
                entriesCount: 1,
                digestBytes: 90,
                entries: [{ path: 'profile/style.md', category: 'style', statement: 'Keep answers short.' }],
                doNotRecord: ['salary', 'medical'],
            });
        const deleteSpy = vi.spyOn(apiClient, 'deleteMemoryProfileEntry')
            .mockResolvedValue({
                enabled: true,
                isGroup: false,
                entriesCount: 0,
                digestBytes: 0,
                entries: [],
                doNotRecord: ['salary', 'medical'],
            });
        const report: MemoryMaintenanceReport = {
            ranAt: '2026-12-25T10:00:00.000Z',
            trigger: 'manual',
            dryRun: true,
            totalLintFindings: 1,
            totalSweepCandidates: 0,
            hasActionableItems: true,
            bots: [{
                botId: 'bot-1',
                botName: 'Ana',
                lintFindings: [{ kind: 'empty', severity: 'warning', message: 'Empty note page.', pages: ['notes/a.md'] }],
                sweep: {
                    candidatesEvaluated: 1,
                    evictedCount: 0,
                    compactedCount: 0,
                    mergedCount: 0,
                    expiredCount: 0,
                    observationsPrunable: 0,
                    ledgersPrunable: 0,
                    evictedPages: [],
                    expiredPages: [],
                },
                hasActionableItems: true,
            }],
        };
        const runSpy = vi.spyOn(apiClient, 'runMemoryMaintenance')
            .mockResolvedValue(report);

        render(<MemorySettingsPanel onClose={vi.fn()} />);

        await screen.findByText('Keep answers short.');

        const textarea = screen.getByLabelText(/Do not record/);

        fireEvent.change(textarea, { target: { value: 'salary\nmedical' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save blocklist' }));

        await waitFor(() => {
            expect(saveBlocklistSpy)
                .toHaveBeenCalledWith(['salary', 'medical']);
        });

        fireEvent.click(screen.getByRole('button', { name: 'Forget' }));
        expect(screen.getByText('Forget profile item?'))
            .toBeTruthy();
        const forgetButtons = screen.getAllByRole('button', { name: 'Forget' });

        fireEvent.click(forgetButtons[forgetButtons.length - 1]!);

        await waitFor(() => {
            expect(deleteSpy)
                .toHaveBeenCalledWith('profile/style.md');
        });

        fireEvent.click(screen.getByRole('button', { name: 'Run check now' }));

        await waitFor(() => {
            expect(runSpy)
                .toHaveBeenCalledOnce();
        });
        await screen.findByText(/Nothing was deleted/);
    });

    it('hides personal profile editing in shared groups', async () => {
        vi.spyOn(apiClient, 'getMemorySettings')
            .mockResolvedValue(makeOverview({
                isGroup: true,
                profile: {
                    enabled: false,
                    isGroup: true,
                    entriesCount: 0,
                    digestBytes: 0,
                    entries: [],
                    doNotRecord: [],
                    unavailableReason: 'Personal profile learning is off in shared groups.',
                },
            }));

        render(<MemorySettingsPanel onClose={vi.fn()} />);

        await screen.findByText('Off in shared groups');
        expect(screen.queryByRole('button', { name: 'Save blocklist' }))
            .toBeNull();
    });

    it('rejects empty retention input and keeps unsaved blocklist edits when toggling capture or saving retention', async () => {
        vi.spyOn(apiClient, 'getMemorySettings')
            .mockResolvedValue(makeOverview());
        const updateSpy = vi.spyOn(apiClient, 'updateMemorySettings')
            .mockResolvedValue(makeOverview({
                bots: [{ botId: 'bot-1', botName: 'Ana', captureEnabled: false }],
                observationRetentionDays: 45,
            }));

        render(<MemorySettingsPanel onClose={vi.fn()} />);

        await screen.findByText('Ana');

        const retentionInput = screen.getByLabelText(/Raw observation retention/);
        const blocklistInput = screen.getByLabelText<HTMLTextAreaElement>(/Do not record/);

        fireEvent.change(blocklistInput, { target: { value: 'salary\nunsaved-line' } });
        fireEvent.change(retentionInput, { target: { value: '   ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save retention' }));

        await screen.findByText(/Enter 0 \(off\) or a whole number/);
        expect(updateSpy)
            .not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('switch'));

        await waitFor(() => {
            expect(updateSpy)
                .toHaveBeenCalledWith({ botCapture: { botId: 'bot-1', enabled: false } });
        });
        expect(blocklistInput.value)
            .toBe('salary\nunsaved-line');

        fireEvent.change(retentionInput, { target: { value: '45' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save retention' }));

        await waitFor(() => {
            expect(updateSpy)
                .toHaveBeenCalledWith({ observationRetentionDays: 45 });
        });
        expect(blocklistInput.value)
            .toBe('salary\nunsaved-line');
    });
});
