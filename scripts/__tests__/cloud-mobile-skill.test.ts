import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

test('cloud-mobile uses only bookable flags and checks approval before a single booking', () => {
  const skill = readFileSync(
    new URL('../../skills/cloud-mobile/SKILL.md', import.meta.url),
    'utf8',
  );
  const bookings = skill.match(/^agent-device connect cloud .*$/gm);
  const booking =
    'agent-device connect cloud <book flags> --session <name> --max-minutes <minutes> --max-usd <cap> --no-login --json';
  assert.deepEqual(bookings, [booking]);
  const [before = '', after = ''] = skill.split(booking);
  assert.match(before, /connect cloud list --platform <platform> --live --json/);
  assert.match(before, /offers without `book`/);
  assert.match(before, /Add `--platform` if missing/);
  assert.match(before, /Never infer `--os`/);
  assert.match(before, /--needs app-install/);
  assert.match(before, /session list.*connection status --session <name>.*unused and disconnected/);
  const approval = before.slice(before.indexOf('unused and disconnected'));
  assert.match(approval, /user approval.*duration and exact USD cap/);
  assert.match(approval, /under five minutes, stop/);
  assert.doesNotMatch(skill, /--force|--forget/);
  assert.match(after, /ready: true/);
  assert.match(after, /disconnect --session <name> --json/);
  assert.match(after, /released: false.*retry disconnect/);
  assert.match(after, /connection cost <cloud-session-id> --json/);
});
