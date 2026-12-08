import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function validDraft(value) {
  return value && typeof value.text === 'string' && value.text.length <= 8000
    && (value.requestId === undefined || typeof value.requestId === 'string'
      && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.requestId));
}

export function sessionDrafts(stateDirectory) {
  const directory = join(stateDirectory, 'session-drafts');
  let writing = Promise.resolve();
  function path(id) {
    if (typeof id !== 'string' || !id.length || id.length > 512) throw new TypeError('Invalid session ID');
    return join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  }
  return {
    async read(id) {
      const file = path(id);
      await writing;
      try {
        const value = JSON.parse(await readFile(file, 'utf8'));
        return validDraft(value) ? value : { text: '' };
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return { text: '' };
        throw error;
      }
    },
    save(id, value) {
      const file = path(id);
      if (!validDraft(value)) throw new TypeError('Invalid session draft');
      const next = writing.then(async () => {
        if (!value.text && !value.requestId) { await rm(file, { force: true }); return; }
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(file + '.tmp', JSON.stringify({ text: value.text, requestId: value.requestId }), { mode: 0o600 });
        await rename(file + '.tmp', file);
      });
      writing = next.catch(() => {});
      return next;
    },
  };
}
