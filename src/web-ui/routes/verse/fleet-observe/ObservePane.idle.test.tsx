import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const snapshot = (lanes: unknown[]) => ({ v: 1, generatedAt: new Date().toISOString(), lanes, workers: [], mergesLastHour: { items: [] } });
const held = { lane: 'devin', running: 0, target: 1, queued: 2, held: true, heldReason: 'quota', tokensLastHour: null };
const idle = { lane: 'claude', running: 0, target: 4, queued: 7, held: false, heldReason: null, tokensLastHour: null };

function stub(lanes: unknown[]) {
  const map: Record<string, unknown> = { '/api/verse/fleet/runs': snapshot(lanes) };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const hit = Object.entries(map).find(([path]) => String(input).includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}
beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('observe idle: shows held and idle lanes as incidents with idle in warn tone', async () => {
  stub([held, idle]);
  render(<ObservePane {...props} />);
  const region = await screen.findByRole('region', { name: 'Incidents' });
  expect(within(region).getByText('devin held: quota')).toBeInTheDocument();
  const row = within(region).getByText('claude idle: 7 queued, 0 of 4 running').closest('li');
  expect(row).toHaveAttribute('data-tone', 'warn');
  expect(within(region).queryByText('No open incidents.')).toBeNull();
});

it('observe idle: an idle lane alone still hides the empty state', async () => {
  stub([idle]);
  render(<ObservePane {...props} />);
  const region = await screen.findByRole('region', { name: 'Incidents' });
  expect(within(region).getByText('claude idle: 7 queued, 0 of 4 running')).toBeInTheDocument();
  expect(within(region).queryByText('No open incidents.')).toBeNull();
});
