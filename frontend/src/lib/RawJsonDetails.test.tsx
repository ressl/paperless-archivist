import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RawJsonDetails } from './RawJsonDetails';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('raw snapshot disclosure', () => {
  it('only formats an expanded value and clears the rendered text on collapse', async () => {
    const toJSON = vi.fn(() => ({ title: 'Old' }));
    const { rerender } = render(<RawJsonDetails label="Snapshots" value={{ toJSON }} />);
    expect(toJSON).not.toHaveBeenCalled();
    const summary = screen.getByText('Snapshots');
    fireEvent.click(summary);
    const text = await screen.findByRole('group', { name: 'Snapshots' });
    expect(text).toHaveTextContent('"title": "Old"');
    expect(text).not.toHaveAttribute('tabindex');
    rerender(<RawJsonDetails label="Snapshots" value={{ title: 'New' }} />);
    expect(text).toHaveTextContent('"title": "New"');
    fireEvent.click(summary);
    await waitFor(() => expect(text).not.toBeInTheDocument());
  });

  it('puts overflowing text in the keyboard focus order', async () => {
    vi.spyOn(HTMLPreElement.prototype, 'scrollHeight', 'get').mockReturnValue(501);
    vi.spyOn(HTMLPreElement.prototype, 'clientHeight', 'get').mockReturnValue(280);
    render(<RawJsonDetails label="Raw suggestion" value={{ title: 'a'.repeat(500) }} />);
    fireEvent.click(screen.getByText('Raw suggestion'));
    expect(await screen.findByRole('group', { name: 'Raw suggestion' })).toHaveAttribute('tabindex', '0');
  });
});
