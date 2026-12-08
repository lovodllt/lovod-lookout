import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sessionDrafts } from './sessionDrafts.mjs';

test('the last saved draft and request ID survive a new desktop instance', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lookout-drafts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const drafts = sessionDrafts(directory);
  const id = 'device|codex:example';
  const receipt = { text: '正在核对的消息', requestId: randomUUID() };
  await Promise.all([drafts.save(id, { text: '开始写草稿' }), drafts.save(id, receipt)]);
  const reopened = sessionDrafts(directory);
  assert.deepEqual(await reopened.read(id), receipt);
  assert.deepEqual(await reopened.read('another-device|codex:example'), { text: '' });
  await reopened.save(id, { text: '' });
  assert.deepEqual(await drafts.read(id), { text: '' });
});
