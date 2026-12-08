import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { decodeImage, markdownImagePaths, readMarkdownImage } from './conversationImages.ts';

test('assistant Markdown exposes local image links without changing existing attachment indexes', () => {
  const existing = join(tmpdir(), 'published.png');
  const spaced = join(tmpdir(), 'chart with spaces.jpg');
  const linked = join(tmpdir(), '荒废教室-底图-V6.png');
  const fromFileUrl = join(tmpdir(), 'Gemini chart.png');
  const markdown = [
    `[Preview](<${linked}>)`,
    `![Gemini chart](${pathToFileURL(fromFileUrl)})`,
    `[Also linked](<${existing}>)`,
    `![Release](${existing})`,
    `![Chart](<${spaced}> "A title")`,
    `![Duplicate](${existing})`,
    `[Duplicate preview](<${linked}>)`,
    `[Document](${join(tmpdir(), 'report.pdf')})`,
    '[Remote](https://example.test/remote.png)',
    '![Remote](https://example.test/remote.png)',
    '[Network share](file://server/share/logo.png)',
    `\`[Code](${join(tmpdir(), 'inline.png')})\``,
    '```md', `[Fenced](${join(tmpdir(), 'fence.png')})`, '```',
  ].join('\n');
  assert.deepEqual(markdownImagePaths(markdown), [existing, spaced, linked, fromFileUrl]);
});

test('a Markdown attachment is bounded to the session workspace and temporary outputs', async t => {
  const work = await mkdtemp(join(homedir(), '.lookout-image-test-'));
  const scratch = await mkdtemp(join(tmpdir(), 'lookout-image-test-'));
  t.after(async () => Promise.all([work, scratch].map(dir => rm(dir, { recursive: true, force: true }))));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const path = join(work, 'artifact.png');
  const temporary = join(scratch, 'screenshot.png');
  await Promise.all([writeFile(path, png), writeFile(temporary, png)]);
  assert.equal(await readMarkdownImage(path, null), undefined);
  assert.deepEqual(decodeImage((await readMarkdownImage(path, work))!), { type: 'image/png', body: png });
  assert.deepEqual(decodeImage((await readMarkdownImage(temporary, null))!)?.body, png);
  if (process.platform !== 'win32') {
    const alias = join(scratch, 'outside.png');
    await symlink(path, alias);
    assert.equal(await readMarkdownImage(alias, null), undefined);
  }
});
