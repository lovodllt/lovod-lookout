import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { linuxDictation } from './linuxDictation.mjs';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'lookout-dictation-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = join(directory, 'offline-dictation');
  await mkdir(join(runtime, 'bin'), { recursive: true });
  for (const filename of ['bin/sherpa-onnx-offline', 'tokens.txt', 'model.int8.onnx']) {
    await writeFile(join(runtime, filename), '', { mode: 0o700 });
  }

  const signals = [];
  const recorded = [];
  const recognized = [];
  const dictation = linuxDictation(directory, {
    maxRecordingMs: options.maxRecordingMs,
    async command(executable, args, execOptions) {
      if (executable === 'pw-record') {
        assert.deepEqual(args, ['--version']);
        return {};
      }
      recognized.push(args.at(-1));
      await access(args.at(-1));
      if (options.recognize) return options.recognize(execOptions);
      return { stderr: 'recognizer output\n{"lang":"zh", "text":"本地听写。"}\ndone\n' };
    },
    record(executable, args) {
      assert.equal(executable, 'pw-record');
      const audio = args.at(-1);
      recorded.push(audio);
      const recorder = new EventEmitter();
      recorder.kill = signal => {
        signals.push(signal);
        recorder.emit('close', signal === 'SIGTERM' ? 0 : null, signal);
      };
      void writeFile(audio, Buffer.alloc(3200)).then(() => recorder.emit('spawn'), error => recorder.emit('error', error));
      return recorder;
    },
  });
  t.after(() => dictation.cancel());
  return { dictation, recorded, recognized, signals };
}

async function assertDiscarded(audio) {
  // Recording expiry and directory removal are separate asynchronous operations.
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    try { await access(dirname(audio)); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    await pause(10);
  }
  assert.fail('Recording directory was not removed');
}

test('offline dictation records on first click and returns text on second click', async t => {
  const { dictation, recorded, recognized, signals } = await fixture(t);
  assert.equal(await dictation.available(), true);
  assert.deepEqual(await dictation.toggle(), { recording: true });
  assert.deepEqual(recognized, []);
  assert.deepEqual(await dictation.toggle(), { recording: false, text: '本地听写。' });
  assert.deepEqual(recognized, recorded);
  assert.deepEqual(signals, ['SIGTERM']);
  await assertDiscarded(recorded[0]);
});

test('closing a chat discards recorded audio without recognition', async t => {
  const { dictation, recorded, recognized, signals } = await fixture(t);
  await dictation.toggle();
  dictation.cancel();
  assert.deepEqual(recognized, []);
  assert.deepEqual(signals, ['SIGKILL']);
  await assertDiscarded(recorded[0]);
});

test('closing a chat aborts transcription and discards its audio', async t => {
  const events = new EventEmitter();
  const { dictation, recorded } = await fixture(t, {
    recognize({ signal }) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        events.emit('recognizing');
      });
    },
  });
  await dictation.toggle();
  const started = once(events, 'recognizing');
  const processing = dictation.toggle();
  await started;
  dictation.cancel();
  assert.deepEqual(await processing, { recording: false });
  await assertDiscarded(recorded[0]);
});

test('the recording deadline stops the recorder and removes its audio', async t => {
  const { dictation, recorded, recognized, signals } = await fixture(t, { maxRecordingMs: 5 });
  await dictation.toggle();
  await assertDiscarded(recorded[0]);
  assert.deepEqual(signals, ['SIGKILL']);
  await assert.rejects(dictation.toggle(), /录音已超过一分钟/);
  assert.deepEqual(recognized, []);
});
