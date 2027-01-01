import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

test('cloud-mobile checks ownership, caps one booking and disconnects the same session', () => {
  const skill = readFileSync(
    new URL('../../skills/cloud-mobile/SKILL.md', import.meta.url),
    'utf8',
  );
  const commands = [...skill.matchAll(/(?:^|`)(agent-device [^`\n]+)/gm)].map(
    (match) => match[1] ?? '',
  );
  const bookings = commands.filter((line) => line.startsWith('agent-device connect cloud --'));
  assert.equal(bookings.length, 1);
  const [booking] = bookings;
  assert.ok(booking);
  const before = commands.slice(0, commands.indexOf(booking));
  assert.ok(
    before.includes('agent-device connect cloud list --platform "$platform" --live --json'),
  );
  assert.ok(before.includes('agent-device session list'));
  assert.ok(before.includes('agent-device connection status --session "$name" --json'));
  for (const flag of [
    '--vendor "$vendor"',
    '--max-minutes "$minutes"',
    '--max-usd "$cap"',
    '--no-login',
  ]) {
    assert.ok(booking.includes(flag), flag);
  }
  for (const line of commands.slice(before.length)) {
    assert.ok(line.includes('--session "$name"'), line);
  }
  assert.equal(commands.at(-1), 'agent-device disconnect --session "$name"');
  assert.doesNotMatch(commands.join('\n'), /--force|--forget|auth login|[;&|]/);
});
