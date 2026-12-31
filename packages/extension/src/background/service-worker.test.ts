import { beforeAll, expect, it, vi } from 'vitest';

const setBadgeText = vi.fn();
const setBadgeBackgroundColor = vi.fn();
let onMessage: (msg: unknown) => void;
let onUpdated: (tabId: number, change: { status?: string }) => void;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    runtime: { onMessage: { addListener: (f: typeof onMessage) => { onMessage = f; } } },
    tabs: { onUpdated: { addListener: (f: typeof onUpdated) => { onUpdated = f; } } },
    action: { setBadgeText, setBadgeBackgroundColor },
  });
  // @ts-expect-error: the service worker is a script with no exports.
  await import('./service-worker.js');
});

it('shows a score only on the tab it belongs to', () => {
  onMessage({ type: 'SET_BADGE', score: 9, tabId: 7 });
  expect(setBadgeText).toHaveBeenLastCalledWith({ text: '9', tabId: 7 });
  expect(setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: '#22c55e', tabId: 7 });
});

it('another tab loading does not clear the score', () => {
  onUpdated(8, { status: 'loading' });
  expect(setBadgeText).toHaveBeenLastCalledWith({ text: '', tabId: 8 });
});
