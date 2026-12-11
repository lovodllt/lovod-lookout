import assert from "node:assert/strict";
import { test } from "node:test";
import { detailReader, pollDelay } from "../src/logic/poll.ts";

test("a validator belongs to a single task and query and a 304 preserves object identity", async () => {
  const signal = new AbortController().signal;
  const headers = [];
  const read = detailReader(async (url, init) => {
    headers.push(init.headers);
    if (init.headers["If-None-Match"]) return new Response(null, { status: 304 });
    return Response.json({ url }, { headers: { etag: 'W/"one"' } });
  });
  const a = await read("/a?limit=1", signal);
  assert.equal(await read("/a?limit=1", signal), a);
  await read("/a?limit=5", signal);
  await read("/b?limit=5", signal);
  assert.deepEqual(headers, [{}, { "If-None-Match": 'W/"one"' }, {}, {}]);
});

test("aborts, invalid bodies and error responses never replace the last good data", async () => {
  const signal = new AbortController().signal;
  const ctrl = new AbortController();
  const replies = [Response.json({ ok: true }, { headers: { etag: '"v1"' } }), new Response(null, { status: 503 }),
    new Response("invalid"), Response.json({ ok: false }), new Response(null, { status: 304 })];
  const read = detailReader(async () => replies.shift());
  const good = await read("/a", signal);
  await assert.rejects(read("/a", signal), /503/);
  await assert.rejects(read("/a", signal), SyntaxError);
  ctrl.abort();
  await assert.rejects(read("/a", ctrl.signal), { name: "AbortError" });
  assert.equal(await read("/a", signal), good);
  assert.deepEqual([0,1,2,3,4,5,100,0].map(n => pollDelay(1500, n)), [1500,3000,6000,12000,24000,30000,30000,1500]);
});
