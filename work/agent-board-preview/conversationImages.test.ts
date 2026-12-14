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

test('relative markdown links retain existing indexes and cannot escape the project', async t => {
  const {resolveMarkdownImage}=await import('./conversationImages.ts');
  const work=await mkdtemp(join(tmpdir(),'lookout-relative-'));
  t.after(()=>rm(work,{recursive:true,force:true}));
  const absolute=join(work,'other.png');
  assert.deepEqual(markdownImagePaths('![a](pic.jpg) ![b]('+absolute+') ![c](../hidden.png)'),[absolute,'pic.jpg']);
  await writeFile(join(work,'pic.jpg'),Buffer.from('89504e470d0a1a0a','hex'));
  const image=await resolveMarkdownImage('pic.jpg',work);
  assert.equal(image.status,200);
  assert.match(image.data!,/^data:image\/png/);
  assert.equal((await resolveMarkdownImage('../hidden.png',work)).status,403);
  assert.equal((await resolveMarkdownImage('pic.jpg',null)).status,403);
});
test('only indexed assistant images can fall back from home or unknown cwd to a known workspace', async t=>{
  const {resolveMarkdownImage}=await import('./conversationImages.ts');
  const dir=await mkdtemp(join(homedir(),'lookout-session-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'artifact.png');
  await writeFile(file,Buffer.from('89504e470d0a1a0a','hex'));
  const context={assistant:true,workspaces:[homedir(),dir]};
  assert.equal((await resolveMarkdownImage(file,homedir(),context)).status,200);
  assert.equal((await resolveMarkdownImage(file,null,context)).status,200);
  assert.equal((await resolveMarkdownImage(file,null,{...context,assistant:false})).status,403);
  assert.equal((await resolveMarkdownImage(file,null,{assistant:true,workspaces:[homedir()]})).status,403);
  assert.equal((await resolveMarkdownImage(file,tmpdir(),context)).status,403);
  assert.equal((await resolveMarkdownImage(file+'.png',null,context)).status,404);
  await writeFile(file,'not an image');
  assert.equal((await resolveMarkdownImage(file,null,context)).status,415);
});

test('home-based sessions resolve indexed project exports but cannot read arbitrary home images or symlinks', async t=>{
  const {resolveMarkdownImage}=await import('./conversationImages.ts');
  const {mkdir,truncate}=await import('node:fs/promises');
  const dir=await mkdtemp(join(homedir(),'lookout-project-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const output=join(dir,'output');
  await mkdir(output);
  const png=Buffer.from('89504e470d0a1a0a','hex');
  const image=join(output,'image.png');
  const privateFile=join(dir,'private.png');
  const read=(path:string)=>resolveMarkdownImage(path,homedir(),{assistant:true});
  await writeFile(image,png);
  await writeFile(privateFile,png);
  assert.equal((await read(image)).status,403);
  await writeFile(join(dir,'AGENTS.md'),'');
  assert.equal((await read(image)).status,200);
  assert.equal((await read(privateFile)).status,403);
  assert.equal((await resolveMarkdownImage(image,homedir(),{})).status,403);
  if(process.platform!=='win32'){
    const alias=join(output,'symlink.png');
    await symlink(privateFile,alias);
    assert.equal((await read(alias)).status,403);
  }
  await truncate(image,9 * 1024 * 1024);
  assert.equal((await read(image)).status,413);
});

test('only the current Codex thread can reference generated images outside the project',async t=>{
  const {resolveMarkdownImage,historyImage,chatImageKey}=await import('./conversationImages.ts');
  const {mkdir}=await import('node:fs/promises');
  const home=await mkdtemp(join(homedir(),'.lookout-thread-test-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const id='12345678-1234-1234-1234-123456789abc';
  const project=join(home,'workspace');
  await mkdir(project);
  for(const dir of [join(home,'generated_images',id),join(home,'visualizations','2026','12','14',id)]) {
    await mkdir(dir,{recursive:true});
    const image=join(dir,'image.png');
    await writeFile(image,Buffer.from('89504e470d0a1a0a','hex'));
    assert.equal(historyImage(pathToFileURL(image).href),image);
    const read=(thread:string,assistant:boolean)=>resolveMarkdownImage(image,project,{assistant,codex:{home,id:thread}});
    assert.equal((await read(id,true)).status,200);
    assert.equal((await read(id,false)).status,403);
    assert.equal((await read('87654321'+id.slice(8),true)).status,403);
  }
  for(const invalid of ['../escape.png','//host/x.jpg','file://host/x.jpg','https://example.test/img.png','a.pdf'])
    assert.equal(historyImage(invalid),null);
  assert.equal(chatImageKey('m',-1,undefined),undefined);
  assert.equal(chatImageKey('m',0,'path'),undefined);
});

test('Markdown image paths can include a space and a parenthesized version',()=>{
  const path=join(tmpdir(),'chart (2).png');
  assert.deepEqual(markdownImagePaths('![图]('+path+')'),[path]);
});
