import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, type StatisticsResponse } from '../api/client';
import { I18nProvider } from '../i18n/I18nProvider';
import { Statistics } from './Statistics';

const empty: StatisticsResponse = {
  from: '2026-06-10T00:00:00Z',
  to: '2026-06-11T00:00:00Z',
  bucket: 'day',
  summary: {
    request_count: 0, input_tokens: 0, output_tokens: 0, avg_duration_ms: 0,
    jobs_succeeded: 0, jobs_failed: 0, jobs_cancelled: 0
  },
  time_series: [], throughput_series: [], by_provider: [], by_model: [], by_stage: []
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows token inputs and priced subtotals with a per-row note for missing prices', async () => {
  const usage = { request_count: 3, input_tokens: 12500, output_tokens: 60, estimated_cost_usd: 14, avg_duration_ms: null, unpriced_request_count: 1 };
  vi.spyOn(api, 'statistics').mockResolvedValue({
    ...empty,
    summary: { ...empty.summary, ...usage },
    by_model: [{ ...usage, model: 'shared' }],
    by_stage: [{ ...usage, stage: 'ocr' }]
  });
  render(<I18nProvider><Statistics /></I18nProvider>);
  expect(await screen.findByText(/Requests without token prices \(1\)/)).toBeVisible();
  const model = within(screen.getByText('shared').closest('tr')!);
  expect(model.getByText('12,500')).toBeVisible();
  expect(model.getByText('1 unpriced')).toBeVisible();
  expect(model.getByText('$14.00')).toBeVisible();
  expect(model.getByText('—')).toBeVisible();
  expect(screen.getAllByRole('columnheader', { name: 'Input tokens' })).toHaveLength(2);
});

it('clears old data, distinguishes a failed load from an empty range and retries the hourly query', async () => {
  const stats = vi.spyOn(api, 'statistics')
    .mockResolvedValueOnce(empty)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...empty, bucket: 'hour' });
  render(<I18nProvider><Statistics /></I18nProvider>);
  const noData = await screen.findByText('No activity in the selected range.');
  fireEvent.click(screen.getByRole('button', { name: 'Last 24 hours' }));
  expect(noData).not.toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load statistics.');
  expect(screen.getByRole('button', { name: 'Hour' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText(/grouped by/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/grouped by Hour/)).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(stats.mock.calls.map(([query]) => query?.bucket)).toEqual(['day', 'hour', 'hour']);
});

it('shows the selected day once per bound, even when the API returns exclusive midnight tomorrow', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-11T12:00:00Z'));
  try {
    const stats = vi.spyOn(api, 'statistics').mockResolvedValue(empty);
    render(<I18nProvider><Statistics /></I18nProvider>);
    await screen.findByText(/grouped by/);
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-06-10' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-06-10' } });
    await waitFor(() => expect(stats.mock.lastCall?.[0]).toEqual({ from: '2026-06-10', to: '2026-06-10', bucket: 'day' }));
    expect(await screen.findByText('Jun 10, 2026 to Jun 10, 2026 UTC, grouped by Day')).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
