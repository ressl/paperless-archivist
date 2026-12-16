import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SearchableSelect } from './SearchableSelect';

function renderSelect(value = 2) {
  const onChange = vi.fn();
  const options = Array.from({ length: 72 }, (_, i) => ({ id: i + 1, name: `Account ${i + 1}` }));
  const view = render(
    <SearchableSelect
      label="Correspondent"
      options={options}
      value={value}
      onChange={onChange}
      noneLabel="None"
      noMatchesLabel="No matches"
      moreLabel={(count) => `${count} more`}
    />
  );
  const input = screen.getByRole('combobox');
  const type = (query: string) => fireEvent.change(input, { target: { value: query } });
  const key = (key: string) => fireEvent.keyDown(input, { key });
  const active = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
  return { ...view, input, onChange, key, type, active };
}

describe('SearchableSelect', () => {
  it('never treats Enter after an unsuccessful search as a request to clear the field', () => {
    const { input, onChange, key, type, active } = renderSelect();
    type('No company');
    expect(screen.getByText('No matches')).toBeVisible();
    key('ArrowDown');
    key('Enter');
    expect(onChange).not.toHaveBeenCalled();
    expect(active()).toBeNull();
    key('Escape');
    expect(input).toHaveValue('Account 2');
    expect(input).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the current selection reachable beyond the visible limit', () => {
    const { key, active } = renderSelect(72);
    key('ArrowDown');
    expect(active()).toHaveTextContent('Account 72');
    expect(screen.getAllByRole('option')).toHaveLength(51);
    expect(screen.getByText('22 more')).toBeInTheDocument();
  });

  it('preserves a value absent from the synced catalog until a choice is made', () => {
    const { input, key, onChange } = renderSelect(89);
    expect(input).toHaveValue('#89');
    key('ArrowDown');
    key('Enter');
    expect(onChange).not.toHaveBeenCalled();
    key('ArrowDown');
    key('Enter');
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('lets the user explicitly clear the field with a click or assistive activation', () => {
    const { key, onChange } = renderSelect();
    key('ArrowDown');
    fireEvent.click(screen.getByRole('option', { name: 'None' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('does not accept an unfinished text composition as a selection', () => {
    const { input, type, key, onChange } = renderSelect();
    type('account 63');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    key('Enter');
    expect(onChange).toHaveBeenCalledExactlyOnceWith(63);
  });
});
