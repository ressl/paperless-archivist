import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ModelCatalogEntry } from '../../api/client';
import { I18nProvider } from '../../i18n/I18nProvider';
import { ModelCatalogEditor } from './ModelCatalogEditor';

function Catalog({ size }: { size: number }) {
  const [catalog, setCatalog] = useState(() => Array.from({ length: size }, (_, index): ModelCatalogEntry => ({
    provider_kind: index % 2 ? 'openai' : 'ollama',
    capability: 'text',
    model_id: 'model-' + index,
    recommended: false
  })));
  return <I18nProvider><ModelCatalogEditor catalog={catalog} onChange={setCatalog} /></I18nProvider>;
}

async function openCatalog(size: number) {
  render(<Catalog size={size} />);
  expect(document.querySelector('.catalog-table')).toBeNull();
  fireEvent.click(screen.getByText(/Model catalog/));
  return screen.findByRole('searchbox', { name: 'Search models or providers' });
}

afterEach(cleanup);

describe('Model catalog editor', () => {
  it('keeps an edited search result mounted and deletes the matching item on the second page', async () => {
    const search = await openCatalog(42);
    fireEvent.change(search, { target: { value: '  OPENAI text ' } });
    expect(screen.getByRole('status')).toHaveTextContent('1–20 of 21');
    fireEvent.click(screen.getByRole('button', { name: 'Next models' }));
    const id = screen.getByRole('textbox', { name: 'Model ID' });
    expect(id).toHaveValue('model-41');
    fireEvent.change(search, { target: { value: 'model-41' } });
    const hit = screen.getByRole('textbox', { name: 'Model ID' });
    expect(hit).toHaveValue('model-41');
    hit.focus();
    fireEvent.change(hit, { target: { value: 'local' } });
    fireEvent.change(hit, { target: { value: 'local-test' } });
    expect(hit).toHaveFocus();
    fireEvent.change(search, { target: { value: 'openai' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next models' }));
    expect(screen.getByDisplayValue('local-test')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Remove model' }));
    expect(screen.getByRole('status')).toHaveTextContent('1–20 of 20');
    expect(screen.getByDisplayValue('model-39')).toHaveFocus();
    fireEvent.change(search, { target: { value: 'model-40' } });
    expect(screen.getByRole('textbox', { name: 'Model ID' })).toHaveValue('model-40');
    fireEvent.change(search, { target: { value: 'local-test' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matching models');
  });

  it('shows and focuses an added model beyond the page boundary even with no search hits', async () => {
    const search = await openCatalog(20);
    fireEvent.change(search, { target: { value: 'missing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    expect(search).toHaveValue('');
    expect(screen.getByRole('status')).toHaveTextContent('21–21 of 21');
    const table = within(screen.getByRole('table', { name: 'Model catalog' }));
    const input = table.getByRole('textbox', { name: 'Model ID' });
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'custom' } });
    fireEvent.click(screen.getByRole('button', { name: 'Previous models' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next models' }));
    expect(table.getByRole('textbox', { name: 'Model ID' })).toHaveValue('custom');
  });

  it('returns focus to search after removing the last model', async () => {
    const search = await openCatalog(1);
    fireEvent.click(screen.getByRole('button', { name: 'Remove model' }));
    expect(screen.queryByRole('table')).toBeNull();
    expect(search).toHaveFocus();
  });
});
