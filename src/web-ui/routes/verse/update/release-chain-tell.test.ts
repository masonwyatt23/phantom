import { expect, it } from 'vitest';
import { releaseChainTellPrefill } from './release-chain-tell.js';

const line = { step: 'desktop signing', reason: 'Waiting for a receipt', ageText: '4m ago' };

it('formats the stopped step, age, reason, and running version', () => {
  expect(releaseChainTellPrefill(line, '9.9.9')).toBe(
    'Phantom release chain stopped at desktop signing 4m ago: Waiting for a receipt. Running 9.9.9. ',
  );
});

it.each(['.', '!', '?', '…'])('preserves a reason ending in %s', (punctuation) => {
  expect(releaseChainTellPrefill({ ...line, reason: `${line.reason}${punctuation}` }, '9.9.9')).toBe(
    `Phantom release chain stopped at desktop signing 4m ago: Waiting for a receipt${punctuation} Running 9.9.9. `,
  );
});

it('flattens multiline reasons and replaces em dashes and home directory prefixes', () => {
  const reason = 'Waiting for a receipt\n\t— see /Users/someone/x and /home/example/y';
  expect(releaseChainTellPrefill({ ...line, reason }, '9.9.9')).toBe(
    'Phantom release chain stopped at desktop signing 4m ago: Waiting for a receipt - see ~/x and ~/y. Running 9.9.9. ',
  );
});

it('caps the prefill at 400 characters and ends it with an ellipsis and space', () => {
  const prefill = releaseChainTellPrefill({ ...line, reason: 'x'.repeat(500) }, '9.9.9');
  expect(prefill.length).toBeLessThanOrEqual(400);
  expect(prefill.endsWith('… ')).toBe(true);
});

it('omits the running version when it is blank', () => {
  expect(releaseChainTellPrefill(line, ' \t')).toBe(
    'Phantom release chain stopped at desktop signing 4m ago: Waiting for a receipt. ',
  );
});
