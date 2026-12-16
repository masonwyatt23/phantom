import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../../components/primitives/Toast.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { UpdateStatusRow } from './UpdateStatusRow.js';

const chain = vi.hoisted(() => ({ verdict: 'held', reason: 'Waiting for a signing receipt' }));
vi.mock('../../../data/hooks.js', () => ({
  useQuery: (query: { key: string }) => {
    if (query.key === 'fleet-release-chain') {
      return {
        status: 'success',
        data: { ...chain, latestAutorun: { mtime: new Date(Date.now() - 60_000).toISOString() } },
      };
    }
    if (query.key === 'verse-fleet-workers') {
      return { status: 'success', data: { workers: [], sources: { workers: 'healthy' } } };
    }
    return { status: 'success', data: { behind: 0, canFastForward: true, dirty: false } };
  },
  useRefetch: () => () => {}, useRefresh: () => () => {},
}));
vi.mock('../../../app/desktop-updates.js', () => ({
  useDesktopUpdates: () => ({ phase: 'current', version: null, reason: null }),
  refreshDesktopUpdates: vi.fn(),
}));
vi.mock('../fleet/interject-dialog-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fleet/interject-dialog-store.js')>()), openInterjectDialog: vi.fn(),
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const buttonLabel = 'Tell the leaders about the release chain';

it('opens the interject dialog with the stopped step and reason when the chain is held', () => {
  chain.verdict = 'held';
  render(<ToastProvider><UpdateStatusRow /></ToastProvider>);
  fireEvent.click(screen.getByRole('button', { name: buttonLabel }));

  expect(openInterjectDialog).toHaveBeenCalledTimes(1);
  const prefill = vi.mocked(openInterjectDialog).mock.calls[0]?.[0]?.prefill;
  expect(prefill).toContain('release chain stopped at desktop signing');
  expect(prefill).toContain(chain.reason);
});

it('hides the button when the chain verdict is ok', () => {
  chain.verdict = 'ok';
  render(<ToastProvider><UpdateStatusRow /></ToastProvider>);

  expect(screen.queryByRole('button', { name: buttonLabel })).toBeNull();
});
