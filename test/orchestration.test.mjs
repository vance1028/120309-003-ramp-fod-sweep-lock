import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const filename = fileURLToPath(new URL('../inputs.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));

async function start(args) {
  const child = spawn(process.execPath, [program, filename, '0', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  const first = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  const call = async (method, path, body) => {
    const response = await fetch(root + path, {
      method,
      headers: { connection: 'close', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(2500),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    root, call,
    stop: async () => { child.kill(); await exit; },
  };
}

test('编排 API：状态、边界、核验、影响、核对单与命令拒绝路径', { timeout: 10000 }, async (t) => {
  const site = await start([]);
  t.after(site.stop);
  const health = await site.call('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.chain.ok, true);
  assert.ok(health.body.events > 0);

  const coverage = await site.call('GET', '/api/coverage/R-west');
  assert.equal(coverage.status, 200);
  assert.deepEqual(coverage.body.missingStrips, ['sector:R-west']);

  const verdict = await site.call('GET', '/api/handback/R-west');
  assert.equal(verdict.status, 409);
  assert.ok(verdict.body.reasons.some((r) => r.code === 'STRIP_UNVERIFIED'));

  const impact = await site.call('GET', '/api/impact/T8');
  assert.equal(impact.status, 200);
  assert.equal(impact.body.originSector, 'R-west');
  assert.equal(impact.body.foundSector, 'L');

  const rejected = await site.call('POST', '/api/commands', {
    type: 'tool.return', data: { toolId: 'T8', sectorId: 'R-west', shift: 'day', at: 90 },
  });
  assert.equal(rejected.status, 422);
  assert.equal(rejected.body.code, 'WRONG_CUSTODIAN');

  const offline = await site.call('POST', '/api/commands', { type: 'proxy.offline', data: { proxyId: 'y', at: 91 } });
  assert.equal(offline.status, 201);
  const blockedScan = await site.call('POST', '/api/commands', {
    type: 'scan.record',
    data: { recordId: 'a99', boot: 'y', source: 'device', sectorId: 'R-east', covered: ['R-east'], blocked: [], at: 92 },
  });
  assert.equal(blockedScan.status, 422);
  assert.equal(blockedScan.body.code, 'PROXY_OFFLINE');

  const boundaries = await site.call('GET', '/api/boundaries');
  assert.equal(boundaries.status, 200);
  assert.ok(boundaries.body.gates.some((g) => g.gate === 'joint' && g.releasable === false));
  assert.equal(boundaries.body.proxies.y.offline, true);

  const reconcile = await site.call('GET', '/api/reconcile');
  assert.equal(reconcile.status, 200);
  assert.equal(reconcile.body.chain.ok, true);
  assert.ok(reconcile.body.outstandingTools.some((t) => t.toolId === 'T8'));

  const events = await site.call('GET', '/api/events');
  assert.equal(events.body.events.length, health.body.events + 1); // 仅多一条 proxy.offline
});

test('JSONL 持久化：终端重启后事件与哈希链保留，重复来件不重复入库', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ramp-'));
  const journal = join(dir, 'events.jsonl');
  const first = await start([journal]);
  const before = (await first.call('GET', '/health')).body.events;
  const made = await first.call('POST', '/api/commands', {
    type: 'maintenance.apply',
    data: { orderId: 'JX', zones: ['R-east'], mode: 'equipment', shift: 'day', at: 95 },
  });
  assert.equal(made.status, 201);
  await first.stop();

  const lines = (await readFile(journal, 'utf8')).trim().split('\n');
  assert.equal(lines.length, before + 1);

  const second = await start([journal]);
  const health2 = await second.call('GET', '/health');
  assert.equal(health2.body.events, before + 1);
  assert.equal(health2.body.chain.ok, true);
  const state = await second.call('GET', '/api/state');
  assert.equal(state.body.orders.JX.status, 'active');
  // 同一命令再办一次应被业务规则拒绝，而不是产生重复单
  const dup = await second.call('POST', '/api/commands', {
    type: 'maintenance.apply',
    data: { orderId: 'JX', zones: ['R-east'], mode: 'equipment', shift: 'day', at: 96 },
  });
  assert.equal(dup.status, 422);
  assert.equal(dup.body.code, 'ORDER_EXISTS');
  await second.stop();
  await rm(dir, { recursive: true, force: true });
});
