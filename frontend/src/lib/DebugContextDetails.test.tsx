import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../i18n/I18nProvider';
import { DebugContextDetails } from './DebugContextDetails';

afterEach(cleanup);

describe('Workflow information', () => {
  it.each([
    ['missing_enabled_stage', 'Open step · Metadata'],
    ['no_missing_enabled_stage', 'All enabled steps resolved'],
    ['no_enabled_stages', 'No workflow steps are enabled.'],
    ['waiting_review', 'Waiting review'],
    ['already_active', 'Running'],
    ['missing_include_tag', 'Required tag missing'],
    ['excluded_by_tag', 'Excluded by a tag'],
    ['workflow_paused', 'Paused']
  ])('describes %s and keeps its original code in the details', (code, label) => {
    const { container } = render(
      <I18nProvider>
        <DebugContextDetails compact context={{
          selector_reason: code,
          next_required_stage: code === 'missing_enabled_stage' ? 'metadata' : null,
          workflow_mode: 'full_auto',
          current_run_status: 'running',
          workflow_paused: false,
          dry_run: true
        }} />
      </I18nProvider>
    );
    const summary = container.querySelector('summary')!;
    expect(summary.textContent).toBe(label);
    fireEvent.click(summary);
    expect(container.querySelector('code')).toHaveTextContent(code);
    expect(container.querySelector('dl')).toHaveTextContent('Full autopilot');
  });

  it('distinguishes absent settings from false and keeps unknown reason codes out of the summary', () => {
    const { container } = render(
      <I18nProvider>
        <DebugContextDetails compact context={{ selector_reason: 'future_reason', prompt_language: 'und' }} />
      </I18nProvider>
    );
    const summary = container.querySelector('summary')!;
    expect(summary.textContent).not.toContain('future_reason');
    fireEvent.click(summary);
    expect(container.querySelector('code')).toHaveTextContent('future_reason');
    expect(container.querySelector('dl')).not.toHaveTextContent('No');
    expect(container.querySelector('dl')).toHaveTextContent('Unknown');
  });

  it('shows the current step in a review even if there is no selector reason', () => {
    const { container } = render(
      <I18nProvider>
        <DebugContextDetails context={{ next_required_stage: 'ocr', detected_language: 'de', tag_output_language: 'fr' }} />
      </I18nProvider>
    );
    expect(container.querySelector('summary')?.textContent).toBe('Open step · OCR · Prompt language de · Tag language fr');
  });
});
