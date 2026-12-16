const MAX_PREFILL_LENGTH = 400;

function singleLine(text: string): string {
  return text
    .replaceAll('—', '-')
    .replace(/(?:\/Users|\/home)\/[^/\s]+(?=\/|\s|$)/g, '~')
    .replace(/\s+/g, ' ')
    .trim();
}

export function releaseChainTellPrefill(
  line: { step: string; reason: string; ageText: string },
  appVersion: string,
): string {
  const reason = singleLine(line.reason);
  const punctuation = /[.!?…]$/.test(reason) ? '' : '.';
  const running = singleLine(appVersion);
  const stopped = `Phantom release chain stopped at ${singleLine(line.step)} ${singleLine(line.ageText)}: ${reason}${punctuation}`;
  const body = running ? `${stopped} Running ${running}.` : stopped;
  if (body.length + 1 <= MAX_PREFILL_LENGTH) return `${body} `;

  let truncated = '';
  for (const char of body) {
    if (truncated.length + char.length > MAX_PREFILL_LENGTH - 2) break;
    truncated += char;
  }
  return `${truncated.trimEnd()}… `;
}
