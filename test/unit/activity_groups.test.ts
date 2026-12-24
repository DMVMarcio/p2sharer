import assert from 'node:assert/strict';
import test from 'node:test';
import { ActivityGroups, activityKey } from '../../src/core/ui/activity_groups.ts';
import { chatMessagePreview } from '../../src/core/chat/chat_notifications.ts';

const ana = { id: 'a', name: 'Ana' };
const beto = { id: 'b', name: 'Beto' };

test('messages group by author and start over once the notice ended', () => {
  const groups = new ActivityGroups();
  assert.equal(groups.add('message', ana, 'one').group.count, 1);
  assert.equal(groups.add('message', beto, 'other').group.count, 1);
  const third = groups.add('message', ana, 'two').group;
  assert.deepEqual([third.count, third.preview, third.people], [2, 'two', [ana]]);
  groups.end(third.key);
  assert.equal(groups.add('message', ana, 'three').group.count, 1);
});

test('arrivals and departures group people and never list someone in both', () => {
  const groups = new ActivityGroups();
  groups.add('join', ana);
  assert.deepEqual(groups.add('join', beto).group.people, [ana, beto]);
  assert.equal(groups.add('join', ana).group.count, 2, 'the same person counts once');
  const left = groups.add('leave', ana);
  assert.deepEqual(left.opposite, { reduced: groups.get(activityKey('join')) });
  assert.deepEqual(groups.get(activityKey('join'))?.people, [beto]);
  assert.deepEqual(groups.add('leave', beto).opposite, { emptied: activityKey('join') });
  assert.equal(groups.get(activityKey('join')), undefined);
  assert.equal(groups.remove('leave', 'unknown'), null);
});

test('message previews are plain, single-line and bounded', () => {
  assert.equal(
    chatMessagePreview({ text: '**Oi**, veja\n[o link](https://example.com) e `código`' }),
    'Oi, veja o link e código',
  );
  assert.equal(chatMessagePreview({ text: '# Título\n> citação\n- item' }), 'Título citação item');
  assert.equal(chatMessagePreview({ text: 'snake_case_name e 2 * 3 * 4' }), 'snake_case_name e 2 * 3 * 4');
  assert.equal(chatMessagePreview({ text: '```ts\nconst a = 1;\n```' }), 'const a = 1;');
  assert.equal(chatMessagePreview({ text: '', file: { name: 'foto.png' } as never }), '📎 foto.png');
  assert.equal([...chatMessagePreview({ text: '😀'.repeat(400) })].length, 181);
});
