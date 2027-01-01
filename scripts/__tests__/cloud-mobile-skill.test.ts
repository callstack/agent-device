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
  const approval = skill.slice(
    skill.indexOf('agent-device connection status'),
    skill.indexOf(booking),
  );
  assert.match(approval, /user approved this provider, duration and exact USD cap/);
  assert.match(approval, /duration is under five minutes, stop/);
  assert.ok(approval.includes('if [[ -n "${os:-}" ]]; then options+=(--os "$os"); fi'));
  assert.ok(approval.includes('if [[ -n "${build:-}" ]]; then options+=(--needs app-install); fi'));
  assert.doesNotMatch(booking, /--os|--needs/);
  for (const flag of [
    '"${options[@]}"',
    '--vendor "$vendor"',
    '--max-minutes "$minutes"',
    '--max-usd "$cap"',
    '--no-login',
  ]) {
    assert.ok(booking.includes(flag), flag);
  }
  for (const line of commands.slice(before.length, -1)) {
    assert.ok(line.includes('--session "$name"'), line);
  }
  assert.equal(commands.at(-2), 'agent-device disconnect --session "$name" --json');
  assert.equal(commands.at(-1), 'agent-device connection cost "$cloudSessionId" --json');
  assert.doesNotMatch(commands.join('\n'), /--force|--forget|auth login|[;&|]/);
});
