import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { InfoTooltip } from './ui';

afterEach(cleanup);

it('keeps help open through hover, focus and the first click, then closes on Escape or outside tap', () => {
  render(<InfoTooltip label="Help">Details</InfoTooltip>);
  const button = screen.getByRole('button', { name: 'Help' });
  fireEvent.mouseEnter(button);
  fireEvent.focus(button);
  fireEvent.click(button);
  fireEvent.mouseLeave(button);
  expect(button).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id);
  expect(button).toHaveAccessibleDescription('Details');
  fireEvent.keyDown(button, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(button).not.toHaveAttribute('aria-describedby');
  fireEvent.click(button);
  fireEvent.touchStart(document.body);
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('dismisses pinned help once the button scrolls off screen', () => {
  render(<InfoTooltip label="Help">Details</InfoTooltip>);
  const button = screen.getByRole('button');
  const rect = vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 50, 24, 24));
  fireEvent.click(button);
  expect(screen.getByRole('tooltip')).toBeVisible();
  rect.mockReturnValue(new DOMRect(40, -30, 24, 24));
  fireEvent.scroll(window);
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(button).toHaveAttribute('aria-expanded', 'false');
});

it('shows help on keyboard focus and dismisses the preview on blur', () => {
  render(<InfoTooltip label="Help">Details</InfoTooltip>);
  const button = screen.getByRole('button');
  fireEvent.focus(button);
  expect(screen.getByRole('tooltip')).toBeVisible();
  fireEvent.blur(button);
  expect(screen.queryByRole('tooltip')).toBeNull();
});
