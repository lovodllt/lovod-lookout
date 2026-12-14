import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageQueue, ImageFailure } from '../src/logic/imageQueue.ts';

test('image reads are bounded, deduplicated, and cached per origin', async () => {
  let running = 0, max = 0, calls = 0;
  const signal = new AbortController().signal;
  const read = imageQueue(async path => {
    running++; calls++; max=Math.max(max,running);
    await new Promise(r=>setTimeout(r,4));
    running--;return new Blob([path]);
  });
  await Promise.all(['a','b','a','c','d'].map(x=>read(x,signal)));
  assert.equal(max,2);assert.equal(calls,4);
  await read('a',signal);assert.equal(calls,4);
  await read('a',signal,true);assert.equal(calls,5);
});
test('only transient image errors are retried once', async () => {
  const signal = new AbortController().signal;
  for(const status of [404,413,415,403,504,503]){
    let count=0;
    const read=imageQueue(async()=>{count++;throw new ImageFailure(status)},1);
    await assert.rejects(read('url',signal));
    assert.equal(count,status>=500 ? 2 : 1);
  }
});
