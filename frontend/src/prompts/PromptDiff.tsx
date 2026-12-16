import { memo, useMemo, useState } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { changeBlocks, diffLines, summarizeLines } from './lineDiff';

export function PromptStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="prompt-stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

type Props = { before: string; after: string; version: string };

export const PromptDiff = memo(function PromptDiff({ before, after, version }: Props) {
  const { t } = useI18n();
  const [full, setFull] = useState(false);
  const { stats, blocks } = useMemo(() => {
    const operations = diffLines(before, after);
    return { stats: summarizeLines(operations), blocks: changeBlocks(operations) };
  }, [before, after]);
  const editor = t('prompts.current_editor');
  const changes = t('prompts.diff_changes');
  return (
    <>
      <div className="prompt-diff-summary">
        <PromptStat label={t('prompts.diff_changed')} value={stats.changedLines} />
        <PromptStat label={t('prompts.diff_added')} value={stats.addedLines} />
        <PromptStat label={t('prompts.diff_removed')} value={stats.removedLines} />
      </div>
      <div className="prompt-diff-toggle" role="group" aria-label={t('prompts.version_compare')}>
        <button type="button" aria-pressed={!full} onClick={() => setFull(false)}>{changes}</button>
        <button type="button" aria-pressed={full} onClick={() => setFull(true)}>{t('prompts.diff_full')}</button>
      </div>
      {full ? (
        <div className="prompt-diff">
          <div>
            <strong>{version}</strong>
            <pre tabIndex={0} role="region" aria-label={version}>{before}</pre>
          </div>
          <div>
            <strong>{editor}</strong>
            <pre tabIndex={0} role="region" aria-label={editor}>{after}</pre>
          </div>
        </div>
      ) : blocks.length === 0 ? (
        <p className="field-hint">{t('prompts.diff_same')}</p>
      ) : (
        <div className="prompt-change-view">
          <div className="prompt-change-key">
            <span className="removed">− {version}</span>
            <span className="added">+ {editor}</span>
          </div>
          <div className="prompt-changes" tabIndex={0} role="region" aria-label={changes}>
            {blocks.map((block, index) => block.kind === 'gap' ? (
              <div key={index} className="prompt-gap">{t('prompts.diff_gap', { count: block.count })}</div>
            ) : (
              <div key={index} className={block.kind}>
                <b aria-hidden="true">{block.kind === 'removed' ? '−' : block.kind === 'added' ? '+' : ''}</b>
                {block.kind !== 'equal' && (
                  <span className="sr-only">{block.kind === 'removed' ? version : editor}</span>
                )}
                <code>{block.text}</code>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
});
