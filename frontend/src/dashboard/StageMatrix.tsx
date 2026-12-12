import { memo, useMemo } from 'react';
import { DashboardStats } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { stageLabel } from '../lib/format';
import { ChartPanel, useSortableColumns } from './Primitives';
import { StageMatrixRow, buildStageMatrix } from './helpers';

type StageMatrixSortKey = 'stage' | 'queued' | 'running' | 'failed' | 'avg_ms' | 'p95_ms' | 'throughput_per_hour';

export const StageMatrix = memo(function StageMatrix({
  stats,
  onStageSelect
}: {
  stats: DashboardStats | null;
  onStageSelect?: (stage: string) => void;
}) {
  const { t, formatMs, formatNumber } = useI18n();
  const { sortKey, sortDir, column } = useSortableColumns<StageMatrixSortKey>('queued');
  const rows = useMemo(() => buildStageMatrix(stats), [stats]);
  const sorted = useMemo(() => {
    const arr = [...rows];
    arr.sort((a, b) => {
      const va = a[sortKey];
      const vb = b[sortKey];
      if (typeof va === 'string' && typeof vb === 'string') {
        return sortDir === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va);
      }
      const diff = (va as number) - (vb as number);
      return sortDir === 'asc' ? diff : -diff;
    });
    return arr;
  }, [rows, sortKey, sortDir]);
  const bottleneckStage = useMemo(() => {
    let pick: StageMatrixRow | null = null;
    for (const row of rows) {
      if (row.bottleneck_score > 0 && (!pick || row.bottleneck_score > pick.bottleneck_score)) {
        pick = row;
      }
    }
    return pick?.queued && pick.bottleneck_score > 1 ? pick.stage : null;
  }, [rows]);

  return (
    <ChartPanel title={t('dashboard.stage_matrix.title')} wide>
      <p className="chart-panel-subtitle">{t('dashboard.stage_matrix.subtitle')}</p>
      <div className="table-wrap data-table sortable-table stage-matrix-table">
        <table>
          <thead>
            <tr>
              {column('stage', t('dashboard.stage_matrix.stage'))}
              {column('queued', t('dashboard.stage_matrix.queued'))}
              {column('running', t('dashboard.stage_matrix.running'))}
              {column('failed', t('dashboard.stage_matrix.failed'))}
              {column('avg_ms', t('dashboard.stage_matrix.avg'))}
              {column('p95_ms', t('dashboard.stage_matrix.p95'))}
              {column('throughput_per_hour', t('dashboard.stage_matrix.throughput_per_hour'))}
              <th>{t('dashboard.stage_matrix.complete')}</th>
              {bottleneckStage && <th scope="col">{t('dashboard.stage_matrix.bottleneck')}</th>}
            </tr>
          </thead>
          <tbody>
            {sorted.map((row) => (
              <tr key={row.stage} className={bottleneckStage === row.stage ? 'is-bottleneck' : ''}>
                <td data-label={t('dashboard.stage_matrix.stage')}>
                  {onStageSelect ? (
                    <button className="link-button" type="button" onClick={() => onStageSelect(row.stage)}>
                      {stageLabel(row.stage, t)}
                    </button>
                  ) : (
                    stageLabel(row.stage, t)
                  )}
                </td>
                <td data-label={t('dashboard.stage_matrix.queued')}>{formatNumber(row.queued)}</td>
                <td data-label={t('dashboard.stage_matrix.running')}>{formatNumber(row.running)}</td>
                <td data-label={t('dashboard.stage_matrix.failed')} className={row.failed > 0 ? 'cell-danger' : ''}>{formatNumber(row.failed)}</td>
                <td data-label={t('dashboard.stage_matrix.avg')}>{formatMs(row.avg_ms)}</td>
                <td data-label={t('dashboard.stage_matrix.p95')}>{formatMs(row.p95_ms)}</td>
                <td data-label={t('dashboard.stage_matrix.throughput_per_hour')}>{row.throughput_per_hour > 0 ? formatNumber(Math.round(row.throughput_per_hour)) : '-'}</td>
                <td data-label={t('dashboard.stage_matrix.complete')}>{formatNumber(row.complete)}</td>
                {bottleneckStage && (
                  <td data-label={t('dashboard.stage_matrix.bottleneck')}>
                    {bottleneckStage === row.stage && <span className="bottleneck-badge">{t('dashboard.stage_matrix.bottleneck')}</span>}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </ChartPanel>
  );
});
