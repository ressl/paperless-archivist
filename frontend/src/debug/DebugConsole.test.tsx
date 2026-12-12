import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, type DashboardLiveStatus } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { DebugConsole } from './DebugConsole';

const idle = { state: 'idle', title: 'Idle', description: '', last_event_at: null };
const live: DashboardLiveStatus = {
  generated_at: '2026-05-16T10:00:00Z',
  workflow_mode: 'manual_review',
  autopilot_enabled: false,
  workflow_safety: {
    paused: false, dry_run: false, hourly_document_limit: null, hourly_remaining: null,
    daily_document_limit: null, daily_remaining: null
  },
  selector: idle, llm: idle, paperless: idle, next_selector_scan_at: null,
  active_jobs: [], active_runs: [], recent_llm_events: [], recent_failures: [], needs_attention: []
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('shows loading and failure before showing genuine empty panels on retry', async () => {
  vi.spyOn(api, 'dashboardLive').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(live);
  vi.spyOn(api, 'audit').mockResolvedValue({ items: [] });
  render(<I18nProvider><DebugConsole /></I18nProvider>);
  expect(screen.getByText('Loading...')).toBeVisible();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh debug data.');
  expect(screen.queryByText('No active jobs')).toBeNull();
  expect(screen.queryByText(/Live ·/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(await screen.findByText('No active jobs')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(/Live ·/)).toBeVisible();
});

it('marks the previous snapshot stale until a poll succeeds and respects pause', async () => {
  vi.useFakeTimers();
  const audit = vi.spyOn(api, 'audit')
    .mockResolvedValueOnce({ items: [] })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ items: [] });
  vi.spyOn(api, 'dashboardLive').mockResolvedValue(live);
  await act(async () => {
    render(<I18nProvider><DebugConsole /></I18nProvider>);
  });
  expect(screen.getByText(/Live ·/)).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(screen.getByRole('alert')).toBeVisible();
  expect(screen.getByText(/Last refresh/)).toBeVisible();
  expect(screen.queryByText(/Live ·/)).toBeNull();
  expect(screen.getByText('No active jobs')).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(/Live ·/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(audit).toHaveBeenCalledTimes(3);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reload' })); });
  expect(audit).toHaveBeenCalledTimes(4);
  expect(screen.getByText(/Paused/)).toBeVisible();
});
