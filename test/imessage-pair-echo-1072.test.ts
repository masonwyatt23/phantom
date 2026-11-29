/**
 * RQ-PHX-PAIRECHOLEAF1072: Phantom's own pairing prompt, echoed back from the
 * owner's self-chat, must not be receipted as an owner order.
 * Hermetic: node:child_process is mocked, HOME and runsDir are tmp dirs, handles are fake.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      cb(null, '[]', '');
      return {} as ReturnType<typeof actual.execFile>;
    },
  };
});

vi.mock('../src/core/comms/imessage-outbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/comms/imessage-outbox.js')>();
  return { ...actual, sendIMessageOutbox: async () => ({ ok: true }) as unknown as Awaited<ReturnType<typeof actual.sendIMessageOutbox>> };
});

import { ingestIMessages, isPairPromptEcho, PAIR_PROMPT_TEXT } from '../src/core/comms/imessage-inbox-bridge.js';
import { PAIR_TEXT } from '../src/core/comms/owner-pair.js';
import { readCursor, writeCursor } from '../src/core/integrations/imessage.js';
import type { AshlrConfig } from '../src/core/types.js';

const MASON = 'owner@example.invalid';
const cfg = { comms: { enabled: true, imessageHandle: MASON } } as unknown as AshlrConfig;
const row = (rowid: number, text: string) => ({ rowid, date: Date.now(), handle: MASON, text });

let home = '';
let runsDir = '';
let previousHome: string | undefined;
const inboxPath = () => join(runsDir, 'leader', 'MASON-INBOX.md');

const ingest = (rows: ReturnType<typeof row>[]) =>
  ingestIMessages(cfg, {
    runsDir,
    platform: 'darwin',
    poll: async () => ({ ok: true, state: 'ok', messages: rows }) as never,
    maxRowId: async () => ({ ok: true, state: 'ok', rowid: 0 }) as never,
    statusReply: null as never,
    busRoot: join(home, 'fleet'),
  });

beforeEach(() => {
  previousHome = process.env['HOME'];
  home = mkdtempSync(join(tmpdir(), 'pair-echo-home-'));
  runsDir = mkdtempSync(join(tmpdir(), 'pair-echo-runs-'));
  process.env['HOME'] = home;
  mkdirSync(join(home, 'Library', 'Messages'), { recursive: true });
  writeFileSync(join(home, 'Library', 'Messages', 'chat.db'), '');
  writeCursor(10, runsDir);
});

afterEach(() => {
  if (previousHome === undefined) delete process.env['HOME']; else process.env['HOME'] = previousHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
});

describe('pairing prompt echo', () => {
  it('skips the echo, receipts real text, advances past both rows', async () => {
    const result = await ingest([row(11, PAIR_PROMPT_TEXT), row(12, 'pause the fleet')]);
    expect(result).toMatchObject({ ok: true, scanned: 2, accepted: 1, duplicate: 0, refused: 0, cursor: 12 });
    expect(readCursor(runsDir)).toBe(12);
    const inbox = readFileSync(inboxPath(), 'utf8');
    expect(inbox).toContain('pause the fleet');
    expect(inbox).not.toContain('reply YES to get fleet updates');
  });

  it('skips the echo with surrounding or doubled whitespace', async () => {
    const result = await ingest([
      row(11, `  ${PAIR_PROMPT_TEXT}\n`),
      row(12, PAIR_PROMPT_TEXT.replace('reply YES', 'reply  YES')),
    ]);
    expect(result).toMatchObject({ ok: true, accepted: 0, refused: 0, cursor: 12 });
    expect(existsSync(inboxPath())).toBe(false);
  });

  it('still receipts "YES" and text that merely starts with the prompt', async () => {
    const result = await ingest([row(11, 'YES'), row(12, `${PAIR_PROMPT_TEXT} also check CI`)]);
    expect(result).toMatchObject({ ok: true, accepted: 2, cursor: 12 });
    const inbox = readFileSync(inboxPath(), 'utf8');
    expect(inbox).toContain('YES');
    expect(inbox).toContain('also check CI');
  });

  it('an echo-only batch is ok, advances the cursor and writes no inbox entry', async () => {
    const result = await ingest([row(11, PAIR_PROMPT_TEXT)]);
    expect(result).toMatchObject({ ok: true, state: 'ingested', accepted: 0, duplicate: 0, refused: 0, cursor: 11 });
    expect(readCursor(runsDir)).toBe(11);
    expect(existsSync(inboxPath())).toBe(false);
  });
});

describe('pair prompt constant', () => {
  it('stays in sync with owner-pair PAIR_TEXT', () => {
    expect(PAIR_PROMPT_TEXT).toBe(PAIR_TEXT);
  });

  it('isPairPromptEcho matches only the exact prompt', () => {
    expect(isPairPromptEcho(PAIR_PROMPT_TEXT)).toBe(true);
    expect(isPairPromptEcho(`\t${PAIR_PROMPT_TEXT}  `)).toBe(true);
    expect(isPairPromptEcho(PAIR_PROMPT_TEXT.replace(/ /g, '  '))).toBe(true);
    expect(isPairPromptEcho(PAIR_PROMPT_TEXT.toLowerCase())).toBe(false);
    expect(isPairPromptEcho('YES')).toBe(false);
    expect(isPairPromptEcho('')).toBe(false);
    expect(isPairPromptEcho(`${PAIR_PROMPT_TEXT} more`)).toBe(false);
    expect(isPairPromptEcho(`note: ${PAIR_PROMPT_TEXT}`)).toBe(false);
  });
});
