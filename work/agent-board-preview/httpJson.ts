import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const compress = promisify(gzip);
const revision = (data: string | Buffer) => '"' + createHash('sha256').update(data).digest('base64url') + '"';

function acceptsGzip(header = '') {
  let wildcard = false;
  for (const item of header.toLowerCase().split(',')) {
    const [name, ...params] = item.trim().split(';');
    const coding = name.trim();
    if (coding !== 'gzip' && coding !== '*') continue;
    const quality = params.find(param => /^\s*q\s*=/.test(param));
    const q = quality === undefined ? 1 : Number(quality.split('=')[1]);
    if (coding === 'gzip') return q > 0 && q <= 1;
    wildcard = q > 0 && q <= 1;
  }
  return wildcard;
}

// Call only for authorized, successful GETs. A prepared response belongs to one immutable payload.
function prepareResponse(encode: () => Buffer, tag?: string, times?: string) {
  let plain: Buffer | undefined;
  let compressed: Promise<Buffer> | undefined;
  return async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Vary', 'Accept-Encoding');
    if (tag) {
      response.setHeader('ETag', 'W/' + tag);
      if (request.headers['if-none-match']?.split(',').some(item => {
        const match = item.trim();
        return match === '*' || match.replace(/^W\//, '') === tag;
      })) {
        if (times) response.setHeader('X-Lookout-Snapshot-Times', times);
        response.writeHead(304).end();
        return;
      }
    }
    let body = plain ??= encode();
    if (body.length >= 1024 && acceptsGzip(request.headers['accept-encoding'])) {
      const zipped = await (compressed ??= compress(body, { level: 5 }));
      if (zipped.length < body.length) {
        body = zipped;
        response.setHeader('Content-Encoding', 'gzip');
      }
    }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
    response.end(body);
  };
}

export function sendJsonGet(request: IncomingMessage, response: ServerResponse, value: unknown, encoded = false) {
  const body = encoded && Buffer.isBuffer(value) ? value
    : Buffer.from(encoded && typeof value === 'string' ? value : JSON.stringify(value));
  return prepareResponse(() => body, revision(body))(request, response);
}

type ClockFields = { generatedAt: number; devices?: readonly { lastSeen?: number }[] };

export function prepareSnapshot<T extends ClockFields>(snapshot: T) {
  const times = JSON.stringify([snapshot.generatedAt, ...(snapshot.devices ?? []).map(device => device.lastSeen ?? null)]);
  const encode = () => Buffer.from(JSON.stringify(snapshot));
  // 304 clients need every clock reading in order. Fall back to the full body for large fleets.
  if (times.length > 4096) return prepareResponse(encode);
  const stable = { ...snapshot, generatedAt: undefined,
    devices: snapshot.devices?.map(({ lastSeen: _lastSeen, ...device }) => device) };
  return prepareResponse(encode, revision(JSON.stringify(stable)), times);
}

export function sendSnapshot<T extends ClockFields>(request: IncomingMessage, response: ServerResponse, snapshot: T) {
  return prepareSnapshot(snapshot)(request, response);
}
