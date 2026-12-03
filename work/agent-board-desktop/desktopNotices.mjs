import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNoticeTracker, defaultNoticePreferences, noticePreferences } from './sessionNotices.mjs';

export async function desktopNotices(directory, readTasks, display, isForeground) {
  const file = join(directory, 'notification-settings.json');
  let preferences = await readFile(file, 'utf8').then(text => noticePreferences(JSON.parse(text))).catch(() => defaultNoticePreferences);
  let tracker = createNoticeTracker();
  let timer;
  let stopped = false;
  let generation = 0;
  let write = Promise.resolve();

  function schedule(delay) {
    clearTimeout(timer);
    if (!stopped && preferences.enabled && (preferences.question || preferences.completed)) {
      const version = generation;
      timer = setTimeout(async () => {
        try {
          const tasks = await readTasks();
          if (generation !== version || stopped || !Array.isArray(tasks)) return;
          for (const event of tracker(tasks)) {
            if (!isForeground() && preferences[event.kind === 'question' ? 'question' : 'completed']) display(event);
          }
        } catch { /* Continue after a temporary collector or notification error. */ }
        finally { if (generation === version) schedule(isForeground() ? 3500 : 10_000); }
      }, delay);
    }
  }

  schedule(0);
  return {
    read: () => preferences,
    save(value) {
      const next = noticePreferences(value);
      const persist = async () => {
        const temporary = file + '.tmp';
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
        await rename(temporary, file);
        if (preferences.enabled !== next.enabled
          || !(preferences.question || preferences.completed) && (next.question || next.completed)) tracker = createNoticeTracker();
        preferences = next;
        generation++;
        schedule(0);
        return preferences;
      };
      const pending = write.then(persist);
      write = pending.catch(() => {});
      return pending;
    },
    close() { stopped = true; clearTimeout(timer); },
  };
}
