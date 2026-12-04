import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStore, dispatch, ingestFeed, stateFrom } from '../lib/domain.mjs';
import { DomainError } from '../lib/store.mjs';
import {
  boundaries, crossZoneImpact, evaluateHandback, reconcile, stripView,
} from '../lib/selectors.mjs';

const filename = fileURLToPath(new URL('../inputs.json', import.meta.url));
const input = JSON.parse(await readFile(filename, 'utf8'));

function freshStore() {
  const store = createStore();
  ingestFeed(store, input);
  return store;
}
const reject = (store, command, code) => {
  assert.throws(() => dispatch(store, { type: command.type, data: { at: 50, ...command.data } }),
    (error) => error instanceof DomainError && error.code === code);
};

test('来件归约：槽位占用不产生具名工具，新车遮挡条带不计为已验证', () => {
  const state = stateFrom(freshStore());
  assert.equal(state.tools.T8.status, 'located');
  assert.equal(state.tools.T8.currentSector, 'L');
  assert.equal(state.slots['R-west/A8'].events[0].occupied, true);
  assert.ok(!('tool' in state.slots['R-west/A8'].events[0]));
  const view = stripView(state, 'R-west');
  assert.deepEqual(view.missingStrips, ['sector:R-west']);
  assert.ok(view.blockedStrips.some((b) => b.strip.includes('R-west')));
  // 旧车条带经 survey 映射到 L，只证明走过 L1，不替 R-west 作证
  assert.ok(stripView(state, 'L').provenStrips.some((p) => p.strip === 'line:L1'));
});

test('工具规则：寻找请求不核销、远程签收无效、跨区不能就地核销、原区实物回箱才闭环', () => {
  const store = freshStore();
  reject(store, { type: 'tool.return', data: { toolId: 'T8', sectorId: 'R-west', shift: 'day' } }, 'WRONG_CUSTODIAN');
  dispatch(store, { type: 'search.request', data: { toolId: 'T8', requestingShift: 'night', at: 50 } });
  assert.equal(stateFrom(store).tools.T8.status, 'located');
  reject(store, {
    type: 'tool.custody',
    data: { toolId: 'T8', fromShift: 'day', toShift: 'night', physical: false },
  }, 'REMOTE_NOT_ALLOWED');
  dispatch(store, {
    type: 'tool.custody',
    data: { toolId: 'T8', fromShift: null, toShift: 'night', physical: true, at: 51 },
  });
  reject(store, { type: 'tool.return', data: { toolId: 'T8', sectorId: 'L', shift: 'night' } }, 'WRONG_SECTOR_RETURN');
  dispatch(store, { type: 'tool.return', data: { toolId: 'T8', sectorId: 'R-west', shift: 'night', at: 52 } });
  assert.equal(stateFrom(store).tools.T8.status, 'returned');
  reject(store, { type: 'tool.return', data: { toolId: 'T8', sectorId: 'R-west', shift: 'night' } }, 'TOOL_CLOSED');
});

test('跨区影响：列出原区欠实物、发现区受影响检查与仍有效的独立部分', () => {
  const store = freshStore();
  dispatch(store, {
    type: 'scan.record',
    data: { recordId: 'pre1', source: 'manual', sectorId: 'L', covered: ['L'], blocked: [], at: 14 },
  });
  const impact = crossZoneImpact(stateFrom(store), 'T8');
  assert.equal(impact.crossZone, true);
  assert.equal(impact.originMissingPhysical, true);
  assert.equal(impact.originRecheck.needed, true);
  assert.ok(impact.foundSectorRecheck.affectedInspections.some((x) => x.recordId === 'pre1'));
  assert.ok(impact.independentPartsStillValid.some((p) => p.sector === 'R-east-walk'));
});

test('交还核验：围挡、遮挡条带、未核销具名工具、共用门、双人目击逐项拒绝', () => {
  const store = freshStore();
  const before = evaluateHandback(stateFrom(store), 'R-west');
  assert.equal(before.ok, false);
  const codes = before.reasons.map((r) => r.code);
  assert.ok(codes.includes('BARRIER_KEPT'));
  assert.ok(codes.includes('STRIP_UNVERIFIED'));
  assert.ok(codes.includes('JOINT_GATE_BLOCKED'));
  reject(store, { type: 'sector.handback', data: { handbackId: 'x', sectorId: 'R-west', shift: 'night' } }, 'HANDBACK_REJECTED');

  dispatch(store, { type: 'maintenance.apply', data: { orderId: 'JW', zones: ['L'], mode: 'witness', shift: 'day', at: 40 } });
  const witness = evaluateHandback(stateFrom(store), 'L');
  assert.ok(witness.reasons.some((r) => r.code === 'WITNESS_REQUIRED'));
  assert.equal(evaluateHandback(stateFrom(store), 'L', { witness: true }).reasons
    .some((r) => r.code === 'WITNESS_REQUIRED'), false);
});

test('侧门规则：父区共用门隔离不连坐人行子区；无旁路决定或未走查不得按侧门交还', () => {
  const store = freshStore();
  const state = stateFrom(store);
  // R-east 未隔离；即使 R-east 隔离，side 门也只看 R-east-walk 子区
  assert.deepEqual(boundaries(state).gates.find((g) => g.gate === 'side').blockingSectors, []);
  reject(store, {
    type: 'sector.handback',
    data: { handbackId: 'h1', sectorId: 'R-east-walk', gate: 'side', shift: 'night' },
  }, 'NO_BYPASS_DECISION');
});

test('设备替身失联：设备扫描被拒且不判开放，人工条带仍可办理；恢复后设备扫描回来', () => {
  const store = freshStore();
  dispatch(store, { type: 'proxy.offline', data: { proxyId: 'y', at: 60 } });
  reject(store, {
    type: 'scan.record',
    data: { recordId: 'a9', boot: 'y', source: 'device', sectorId: 'R-east', covered: ['R-east'], blocked: [] },
  }, 'PROXY_OFFLINE');
  dispatch(store, {
    type: 'scan.record',
    data: { recordId: 'm9', source: 'manual', sectorId: 'R-east', covered: ['R-east'], blocked: [], at: 61 },
  });
  dispatch(store, { type: 'proxy.restore', data: { proxyId: 'y', at: 62 } });
  dispatch(store, {
    type: 'scan.record',
    data: { recordId: 'a10', boot: 'y', source: 'device', sectorId: 'R-east', covered: ['R-east'], blocked: [], at: 63 },
  });
  const scans = stateFrom(store).sectors['R-east'].scans;
  assert.ok(scans.some((s) => s.recordId === 'm9' && s.source === 'manual'));
  assert.ok(scans.some((s) => s.recordId === 'a10'));
});

test('证据只增：重复编号拒绝、纠正保留旧件、跨区影像挂原检验单复核', () => {
  const store = freshStore();
  dispatch(store, {
    type: 'evidence.add',
    data: { evidenceId: 'e1', kind: 'inspection', sectorId: 'L', strips: ['sector:L'], inspectionId: 'h1', at: 70 },
  });
  reject(store, {
    type: 'evidence.add',
    data: { evidenceId: 'e1', kind: 'inspection', sectorId: 'L', strips: [], at: 71 },
  }, 'EVIDENCE_EXISTS');
  dispatch(store, {
    type: 'evidence.add',
    data: {
      evidenceId: 'e2', kind: 'late-image', sectorId: 'R-east', claimedSector: 'L',
      strips: ['sector:R-east'], inspectionId: 'h1', at: 72,
    },
  });
  const linked = stateFrom(store).evidence.find((e) => e.id === 'e2');
  assert.equal(linked.linkReview.inspectionId, 'h1');
  assert.equal(linked.linkReview.actualSector, 'R-east');
  dispatch(store, {
    type: 'evidence.correct',
    data: {
      evidenceId: 'e2', correctionId: 'e2b', reason: '标注纠正',
      newCoverage: { sector: 'R-east', strips: ['sector:R-east'] }, at: 73,
    },
  });
  const after = stateFrom(store).evidence;
  assert.equal(after.find((e) => e.id === 'e2').supersededBy, 'e2b');
  assert.equal(after.length, 3);
  assert.equal(store.verify().ok, true);
});

test('哈希链：事件被改动可被 verify 发现', () => {
  const store = freshStore();
  const events = store.events;
  const original = events[5].data;
  events[5].data = { ...original, tampered: true };
  assert.equal(store.verify().ok, false);
  assert.equal(store.verify().brokenAt, 5);
});

test('复检岗次与异物：岗次不齐不能关单，异物闭环并复检后才放行', () => {
  const store = freshStore();
  dispatch(store, { type: 'fod.report', data: { fodId: 'F1', sectorId: 'L', at: 80 } });
  dispatch(store, {
    type: 'recheck.open',
    data: { recheckId: 'R1', sectorId: 'L', reason: 'fod', posts: [{ post: 'P1' }], at: 81 },
  });
  reject(store, { type: 'recheck.close', data: { recheckId: 'R1', at: 82 } }, 'POSTS_PENDING');
  dispatch(store, { type: 'recheck.post', data: { recheckId: 'R1', post: 'P1', shift: 'night', at: 83 } });
  dispatch(store, { type: 'fod.clear', data: { fodId: 'F1', at: 84 } });
  dispatch(store, { type: 'recheck.close', data: { recheckId: 'R1', at: 85 } });
  assert.equal(stateFrom(store).rechecks.R1.status, 'closed');
});

test('核对单：找回有效证据、失物影响与当前通行条件，且链校验随附', () => {
  const store = freshStore();
  const sheet = reconcile(stateFrom(store), store.verify());
  assert.equal(sheet.chain.ok, true);
  assert.ok(sheet.outstandingTools.some((t) => t.toolId === 'T8'));
  assert.ok(sheet.currentAccess.some((g) => g.gate === 'joint' && g.releasable === false));
  assert.ok(sheet.sectors.some((s) => s.sector === 'R-west' && s.coverage.missing.length));
});
