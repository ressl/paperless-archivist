import { fireEvent } from '@testing-library/react';

/** Click the first time the control appears, before a pending passive effect
 * can hide a race that a later findByRole followed by a click would miss. */
export async function clickOnMount(
  findButton: () => HTMLElement | null,
  mount: () => Promise<unknown>
): Promise<HTMLElement> {
  let clicked: HTMLElement | null = null;
  const observer = new MutationObserver(() => {
    const button = findButton();
    if (!button) return;
    observer.disconnect();
    clicked = button;
    fireEvent.click(button);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    await mount();
    if (!clicked) throw new Error('The button did not appear during mount');
    return clicked;
  } finally {
    observer.disconnect();
  }
}
