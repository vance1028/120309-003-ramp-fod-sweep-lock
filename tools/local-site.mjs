import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createStore, dispatch, ingestFeed, stateFrom } from '../lib/domain.mjs';
import { DomainError } from '../lib/store.mjs';
import {
  boundaries, crossZoneImpact, evaluateHandback, reconcile, stripView,
} from '../lib/selectors.mjs';

const [filename, setting = '0', storeFile = ''] = process.argv.slice(2);
const port = Number(setting);
if (!filename || !Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('需要资料路径和有效端口；第三参数可选事件 JSONL 路径');
}
const input = JSON.parse(await readFile(filename, 'utf8'));
const store = createStore(storeFile ? { file: storeFile } : {});
// 首次启动把合成来件固化为只增领域事件；已有事件存储则不重复入库
if (store.events.length === 0) ingestFeed(store, input);

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error('报文过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const path = url.pathname;

  /* ---------------- 既有来件终端能力（保持不变） ---------------- */
  if (path === '/observations' && request.method === 'GET') {
    const stream = url.searchParams.get('stream');
    const cursor = url.searchParams.get('cursor') ?? '0';
    const size = url.searchParams.get('size') ?? '50';
    const events = stream && Object.hasOwn(input, stream) && input[stream];
    const start = Number(cursor);
    const limit = Number(size);
    if (!Array.isArray(events) || !/^\d+$/.test(cursor) || !/^\d+$/.test(size) ||
        !Number.isSafeInteger(start) || start > events.length || limit < 1 || limit > 100) {
      reply(response, 400, { error: '来件流或游标范围错误' });
      return;
    }
    const records = events.slice(start, start + limit);
    const next = start + records.length;
    reply(response, 200, { records, next, complete: next === events.length });
    return;
  }
  if (path === '/receipt' && request.method === 'POST') {
    try {
      const wire = await readJson(request);
      if (!wire || Array.isArray(wire) || typeof wire !== 'object' ||
          typeof wire.id !== 'string' || !wire.id || !Object.hasOwn(wire, 'payload')) {
        throw new Error('缺少 id 或 payload');
      }
      console.log(JSON.stringify({ received: wire }));
      reply(response, 202, { id: wire.id, kind: 'received' });
    } catch (error) {
      reply(response, 400, { error: error.message });
    }
    return;
  }

  /* ---------------- 编排 API ---------------- */
  if (path === '/api/commands' && request.method === 'POST') {
    try {
      const command = await readJson(request);
      if (!command || typeof command.type !== 'string' || !command.type) {
        throw new DomainError('BAD_COMMAND', '命令须含 type');
      }
      const event = dispatch(store, command);
      reply(response, 201, { accepted: true, event });
    } catch (error) {
      if (error instanceof DomainError) {
        reply(response, 422, { accepted: false, code: error.code, msg: error.message });
        return;
      }
      reply(response, 400, { error: error.message });
    }
    return;
  }
  if (path === '/api/state' && request.method === 'GET') {
    reply(response, 200, stateFrom(store));
    return;
  }
  if (path === '/api/boundaries' && request.method === 'GET') {
    reply(response, 200, boundaries(stateFrom(store)));
    return;
  }
  if (path.startsWith('/api/handback/') && request.method === 'GET') {
    const sectorId = decodeURIComponent(path.slice('/api/handback/'.length));
    const result = evaluateHandback(stateFrom(store), sectorId, {
      witness: url.searchParams.get('witness') === 'true',
    });
    reply(response, result.ok ? 200 : 409, result);
    return;
  }
  if (path.startsWith('/api/coverage/') && request.method === 'GET') {
    const sectorId = decodeURIComponent(path.slice('/api/coverage/'.length));
    const view = stripView(stateFrom(store), sectorId);
    reply(response, view ? 200 : 404, view ?? { error: '场区不存在' });
    return;
  }
  if (path.startsWith('/api/impact/') && request.method === 'GET') {
    const toolId = decodeURIComponent(path.slice('/api/impact/'.length));
    const impact = crossZoneImpact(stateFrom(store), toolId);
    reply(response, impact ? 200 : 404, impact ?? { error: '工具无台账' });
    return;
  }
  if (path === '/api/reconcile' && request.method === 'GET') {
    reply(response, 200, reconcile(stateFrom(store), store.verify()));
    return;
  }
  if (path === '/api/events' && request.method === 'GET') {
    reply(response, 200, { chain: store.verify(), events: store.events });
    return;
  }
  if (path === '/api/feed/ingest' && request.method === 'POST') {
    try {
      const extra = await readJson(request);
      const added = ingestFeed(store, extra);
      reply(response, 201, { ingested: added.length, events: added });
    } catch (error) {
      reply(response, 400, { error: error.message });
    }
    return;
  }
  if (path === '/health' && request.method === 'GET') {
    reply(response, 200, { ok: true, events: store.events.length, chain: store.verify() });
    return;
  }
  reply(response, 404, { error: '无此地址' });
});

server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
