import { createHash, randomUUID } from 'node:crypto';
import { access, link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeImage } from './conversationImages.ts';

export type ChatImageKey = { message: string; index: number; markdown: boolean };

export function chatImageKey(message: unknown, index: unknown, source: unknown): ChatImageKey | undefined {
  if (typeof message !== 'string' || !message.length || message.length > 512
    || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 9999
    || (source !== undefined && source !== 'markdown')) return;
  return { message, index, markdown: source === 'markdown' };
}

export function chatImageArchive(directory = join(dirname(process.env.BOARD_INTERVENTION_DB
  || fileURLToPath(new URL('../../logs/session-messages.sqlite', import.meta.url))), 'chat-images')) {
  const path = (task: string, key: ChatImageKey) =>
    join(directory, createHash('sha256').update(JSON.stringify([task, key.message, key.index, key.markdown])).digest('hex'));
  return {
    has: (task: string, key: ChatImageKey) => access(path(task, key)).then(() => true, () => false),
    async read(task: string, key: ChatImageKey) {
      const data = await readFile(path(task, key), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      return data ? decodeImage(data) : undefined;
    },
    async save(task: string, key: ChatImageKey, data: string) {
      const file = path(task, key);
      const temporary = file + '.' + randomUUID() + '.tmp';
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
        await link(temporary, file).catch(error => { if (error.code !== 'EEXIST') throw error; });
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
