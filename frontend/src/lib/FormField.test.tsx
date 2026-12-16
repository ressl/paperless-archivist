import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommaListInput, FormField, NumberField } from './ui';

afterEach(cleanup);

describe('FormField', () => {
  it('keeps the label concise and attaches help and validation to the input, preserving focus', () => {
    const field = (error?: string) => (
      <FormField htmlFor="server" label="Server" help="Include the port" error={error} errorId="invalid-server">
        <input id="server" aria-describedby="hint" list="servers" />
        <datalist id="servers"><option value="Example" /></datalist>
        <span id="hint">HTTPS</span>
      </FormField>
    );
    const { rerender } = render(field());
    const input = screen.getByRole('combobox', { name: 'Server' });
    expect(input).toHaveAccessibleDescription('HTTPS Include the port');
    input.focus();

    rerender(field('Check address'));
    expect(input).toHaveFocus();
    expect(input).toBeInvalid();
    expect(input).toHaveAccessibleDescription('HTTPS Include the port Check address');
    expect(screen.getByRole('alert')).toHaveAttribute('id', 'invalid-server');
    expect(document.querySelector('datalist')).not.toHaveAttribute('aria-describedby');

    rerender(field());
    expect(input).toHaveFocus();
    expect(input).toBeValid();
    expect(input).toHaveAccessibleDescription('HTTPS Include the port');
  });

  it('forwards the description to composite controls and does not duplicate existing references', () => {
    render(
      <>
        <FormField htmlFor="pages" label="Pages" error="Too many" errorId="invalid-pages">
          <NumberField id="pages" aria-describedby="invalid-pages" value={10} onCommit={vi.fn()} />
        </FormField>
        <FormField htmlFor="tags" label="Tags" help="Separate with commas">
          <CommaListInput id="tags" values={[]} onCommit={vi.fn()} />
        </FormField>
      </>
    );
    const pages = screen.getByRole('spinbutton', { name: 'Pages' });
    expect(pages).toHaveAttribute('aria-describedby', 'invalid-pages');
    expect(pages).toHaveAccessibleDescription('Too many');
    expect(pages).toBeInvalid();
    expect(screen.getByRole('textbox', { name: 'Tags' })).toHaveAccessibleDescription('Separate with commas');
  });
});
