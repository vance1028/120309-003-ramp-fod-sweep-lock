import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DomainError } from '../lib/store.mjs';
import { createStore, dispatch, ingestFeed, stateFrom } from '../lib/domain.mjs';
import {
  boundaries, crossZoneImpact, evaluateHandback, reconcile, stripView,
} from '../lib/selectors.mjs';

const root = new URL('..', import.meta.url);
const load = (name) => fileURLToPath(new URL(name, root));

let clock = 100;
const at = (step = 1) => (clock += step);

const store = createStore();
const lines = [];
const title = (text) => lines.push('', `── ${text} ${'─'.repeat(Math.max(4, 60 - text.length))}`);
const note = (text) => lines.push(`   · ${text}`);

function cmd(command) {
  try {
    const event = dispatch(store, { type: command.type, data: { ...command.data, at: command.data.at ?? at(1) } });
    lines.push(`   ✓ ${command.type} → #${event.seq}`);
    return event;
  } catch (error) {
    if (error instanceof DomainError) {
      lines.push(`   ✗ ${command.type} 被拒 [${error.code}] ${error.message}`);
      return error;
    }
    throw error;
  }
}
function expectReject(command, expectedCode) {
  try {
    dispatch(store, { type: command.type, data: { ...command.data, at: command.data.at ?? at(1) } });
    lines.push(`   ✗ ${command.type} 应被 ${expectedCode} 拒绝却通过了`);
    process.exitCode = 1;
  } catch (error) {
    lines.push(`   ✓ ${command.type} 如期被拒 [${error.code}] ${error.message}`);
    if (error.code !== expectedCode) {
      lines.push(`     （期望 ${expectedCode}，得到 ${error.code}）`);
      process.exitCode = 1;
    }
  }
}

/* ================= 场景一：基线场区（inputs.json） ================= */
title('装载合成来件：旧车条带、新车遮挡、跨区工具 T8、独立/共用/侧门');
const baseline = JSON.parse(await readFile(load('inputs.json'), 'utf8'));
ingestFeed(store, baseline);
const state0 = stateFrom(store);
note(`T8 台账：原区 ${state0.tools.T8.originSector}，状态 ${state0.tools.T8.status}，发现于 ${state0.tools.T8.currentSector}`);
note('工具板 A8 仅记录槽位占用，无工具序列号（槽位占着 ≠ 本班那件已还）');
const blocked = state0.sectors['R-west'].scans.filter((s) => s.blocked.length);
note(`R-west 存在 ${blocked.length} 条被遮扫描，最新扫描不能判其开放`);
// 发现 T8 之前，L 区做过一轮人工条带检查——找到后该检查必须列入受影响范围
cmd({
  type: 'scan.record',
  data: { recordId: 'pre1', source: 'manual', sectorId: 'L', covered: ['L'], blocked: [], at: 14 },
});
note('pre1 是 T8 被发现（来件 t15）之前的 L 区检查，稍后须出现在受影响清单里');

title('跨区工具 T8：找清原区缺哪份实物、此区是否重检、哪些独立部分仍有效');
const impact = crossZoneImpact(stateFrom(store), 'T8');
note(`跨区=${impact.crossZone}；原区 ${impact.originSector} 缺实物=${impact.originMissingPhysical}`);
note(`发现区 ${impact.foundSector} 受影响检查 ${impact.foundSectorRecheck.affectedInspections.length} 份，需重检=${impact.foundSectorRecheck.needed}`);
for (const part of impact.independentPartsStillValid) {
  note(`独立部分仍有效：${part.sector}（${part.entrance}，旁路实证=${part.verifiedBypass}）`);
}

title('规则一：槽位占用 / 寻找请求都不能核销，远程签收不能转移保管');
expectReject({ type: 'tool.return', data: { toolId: 'T8', sectorId: 'R-west', shift: 'day' } }, 'WRONG_CUSTODIAN');
cmd({ type: 'search.request', data: { toolId: 'T8', requestingShift: 'night', at: at() } });
note('寻找请求只登记：T8 保管班仍为 null（来件 locate 未指定班），不自动核销');
expectReject({
  type: 'tool.custody',
  data: { toolId: 'T8', fromShift: 'day', toShift: 'night', physical: false },
}, 'REMOTE_NOT_ALLOWED');
cmd({ type: 'tool.custody', data: { toolId: 'T8', fromShift: null, toShift: 'night', physical: true } });
expectReject({ type: 'tool.return', data: { toolId: 'T8', sectorId: 'L', shift: 'night' } }, 'WRONG_SECTOR_RETURN');
cmd({ type: 'tool.return', data: { toolId: 'T8', sectorId: 'R-west', shift: 'night' } });
note('实物回原区后，原区欠的实物核销闭环；发现区检查仍需按受影响清单重检');

title('规则二：被遮条带未补扫前，R-west 交还被拒；L 独立区证据充分先交地勤');
let verdict = evaluateHandback(stateFrom(store), 'R-west');
note(`R-west 核验通过=${verdict.ok}：${verdict.reasons.map((r) => `[${r.code}]`).join(' ')}`);
expectReject({
  type: 'sector.handback',
  data: { handbackId: 'h-rw-1', sectorId: 'R-west', shift: 'night' },
}, 'HANDBACK_REJECTED');
// 补一条雨后全覆盖扫描（设备替身在线）
cmd({
  type: 'scan.record',
  data: { recordId: 'a5', boot: 'y', source: 'device', sectorId: 'R-west', covered: ['R-west'], blocked: [] },
});
verdict = evaluateHandback(stateFrom(store), 'R-west');
note(`补扫后缺条带=${stripView(stateFrom(store), 'R-west').missingStrips.length}，剩余阻碍：${verdict.reasons.map((r) => r.code).join('、') || '无'}`);

title('规则三：后补影像实际覆盖另一区 → 原检验单复核，证据不可无痕覆盖');
cmd({
  type: 'evidence.add',
  data: {
    evidenceId: 'ev1', kind: 'inspection', sectorId: 'L', strips: ['sector:L'],
    inspectionId: 'h1', note: 'L 区交还随附影像',
  },
});
cmd({
  type: 'evidence.add',
  data: {
    evidenceId: 'ev2', kind: 'late-image', sectorId: 'R-east', claimedSector: 'L',
    strips: ['sector:R-east'], inspectionId: 'h1',
    note: '事后补送，声称为 L，实为 R-east',
  },
});
expectReject({
  type: 'evidence.add',
  data: { evidenceId: 'ev1', kind: 'inspection', sectorId: 'L', strips: [] },
}, 'EVIDENCE_EXISTS');
cmd({
  type: 'evidence.correct',
  data: {
    evidenceId: 'ev2', correctionId: 'ev2-fix', reason: '纠正覆盖标注',
    newCoverage: { sector: 'R-east', strips: ['sector:R-east'] },
  },
});
cmd({
  type: 'recheck.open',
  data: {
    recheckId: 'RC1', sectorId: 'L', reason: 'late-image-mismatch',
    refEvidenceId: 'ev2', inspectionId: 'h1',
    posts: [{ post: 'P1', scope: 'L-strips' }],
  },
});
cmd({ type: 'recheck.post', data: { recheckId: 'RC1', post: 'P1', shift: 'night' } });
cmd({ type: 'recheck.close', data: { recheckId: 'RC1', findings: 'L 影像证据维持有效，ev2 已挂复核链' } });
const ev2State = stateFrom(store).evidence.find((e) => e.id === 'ev2');
note(`ev2 保留且 supersededBy=${ev2State.supersededBy}，更正件 ev2-fix 另存，哈希链完整=${store.verify().ok}`);

title('规则三·补：交还后发现异物 → 牵连已接收检验，异物闭环前不得再次接收');
cmd({ type: 'fod.report', data: { fodId: 'F1', sectorId: 'L', detail: '底座旁垫圈遗落' } });
const afterFod = evaluateHandback(stateFrom(store), 'L');
note(`F1 登记后 L 区再交还阻碍：${afterFod.reasons.map((r) => `[${r.code}]`).join(' ') || '无'}`);
cmd({
  type: 'recheck.open',
  data: {
    recheckId: 'RC2', sectorId: 'L', reason: 'fod-after-received',
    posts: [{ post: 'P1', scope: 'L-fod-search' }, { post: 'P2', scope: 'L-tool-count' }],
  },
});
expectReject({ type: 'recheck.close', data: { recheckId: 'RC2' } }, 'POSTS_PENDING');
cmd({ type: 'recheck.post', data: { recheckId: 'RC2', post: 'P1', shift: 'night' } });
cmd({ type: 'recheck.post', data: { recheckId: 'RC2', post: 'P2', shift: 'night' } });
cmd({ type: 'fod.clear', data: { fodId: 'F1' } });
cmd({ type: 'recheck.close', data: { recheckId: 'RC2', findings: '垫圈归箱，L 复检通过' } });
note('核对单可凭 F1/RC2 找回“后来才发现的失物影响”，原交还 h1 记录不被改写');

title('规则六·补：hold-scope 对照——保留原作用范围，原门与西段一次交还');
cmd({
  type: 'decision.record',
  data: { decisionId: 'D2', policy: 'hold-scope', sectors: ['R-east', 'R-west'], detail: '不发两班共用凭证，等原门与西段完整检查' },
});
note(`当前夜班决定：${stateFrom(store).decisions.map((d) => `${d.decisionId}=${d.policy}`).join('，')}`);

title('规则四：新维修申请可选择纯设备复检 / 双人目击');
cmd({ type: 'maintenance.apply', data: { orderId: 'J3', zones: ['R-east'], mode: 'equipment', shift: 'day' } });
cmd({ type: 'maintenance.apply', data: { orderId: 'J4', zones: ['L'], mode: 'witness', shift: 'day' } });
expectReject({ type: 'maintenance.apply', data: { orderId: 'J5', zones: ['R-east'], mode: 'telex', shift: 'day' } }, 'BAD_MODE');

title('规则五：失联后不把全场判开放；设备扫描被替身拒绝，人工条带可办');
cmd({ type: 'proxy.offline', data: { proxyId: 'y', note: '雨中链路中断' } });
expectReject({
  type: 'scan.record',
  data: { recordId: 'a6', boot: 'y', source: 'device', sectorId: 'R-east', covered: ['R-east'], blocked: [] },
}, 'PROXY_OFFLINE');
cmd({
  type: 'scan.record',
  data: { recordId: 'm1', source: 'manual', sectorId: 'R-east', covered: ['R-east'], blocked: [] },
});
cmd({ type: 'proxy.restore', data: { proxyId: 'y' } });
note('失联期间已开始的 J3/J4 仍持有工具与隔离令，边界查询只报现场确认过的状态');

title('规则六：夜班旁路策略（bypass）——侧门实证后人行东段先交，车道等完整检查');
expectReject({ type: 'route.verify', data: { routeId: 'walk', shift: 'night', physical: false } }, 'REMOTE_NOT_ALLOWED');
// 未做旁路决定前，侧门交还一律拒绝（来件 h2 已实证 walk，故只演示策略缺失这一层）
expectReject({
  type: 'sector.handback',
  data: { handbackId: 'h-bad-side', sectorId: 'R-east-walk', gate: 'side', shift: 'night' },
}, 'NO_BYPASS_DECISION');
cmd({ type: 'decision.record', data: { decisionId: 'D1', policy: 'bypass', sectors: ['R-east-walk'], detail: '人行绕路独立出口' } });
// 策略有了、走查（来件 h2）也在，分段交还成立
cmd({
  type: 'sector.handback',
  data: { handbackId: 'h-walk-1', sectorId: 'R-east-walk', gate: 'side', shift: 'night' },
});
note('R-east-walk 已按独立侧门先交地勤；R-east 车道仍等原门与西段完整检查，不发两班共用凭证');

/* ================= 场景二：新场区联调（inputs-new-site.json） ================= */
title('新场区联调：两个并行申请、被阻挡的扫描器、上一班继续保管的工具 K2');
const store2 = createStore();
ingestFeed(store2, JSON.parse(await readFile(load('inputs-new-site.json'), 'utf8')));
const d2 = (command) => {
  try {
    const event = dispatch(store2, { type: command.type, data: { ...command.data, at: command.data.at ?? at(1) } });
    lines.push(`   ✓ ${command.type} → #${event.seq}`);
    return event;
  } catch (error) {
    if (error instanceof DomainError) {
      lines.push(`   ✗ ${command.type} 被拒 [${error.code}] ${error.message}`);
      return error;
    }
    throw error;
  }
};
const reject2 = (command, code) => {
  try {
    dispatch(store2, { type: command.type, data: { ...command.data, at: command.data.at ?? at(1) } });
    lines.push(`   ✗ ${command.type} 应被 ${code} 拒绝却通过了`);
    process.exitCode = 1;
  } catch (error) {
    lines.push(`   ✓ ${command.type} 如期被拒 [${error.code}] ${error.message}`);
    if (error.code !== code) process.exitCode = 1;
  }
};

d2({ type: 'maintenance.apply', data: { orderId: 'P1', zones: ['N-north'], mode: 'witness', shift: 'night' } });
d2({ type: 'maintenance.apply', data: { orderId: 'P2', zones: ['N-south'], mode: 'equipment', shift: 'day' } });
d2({ type: 'tool.issue', data: { toolId: 'W5', originSector: 'N-south', shift: 'day', orderId: 'P2' } });
note('K2 为上一班（来件）继续保管：P1/P2 都不能核销，只能实物接手');
reject2({ type: 'tool.return', data: { toolId: 'K2', sectorId: 'N-north', shift: 'night' } }, 'WRONG_CUSTODIAN');
reject2({
  type: 'tool.custody', data: { toolId: 'K2', fromShift: 'day', toShift: 'night', physical: false },
}, 'REMOTE_NOT_ALLOWED');
d2({ type: 'tool.custody', data: { toolId: 'K2', fromShift: null, toShift: 'night', physical: true } });
note('night 实物接手 K2，保管责任才转移；寻找请求无此效力');

title('新场区：扫描器 z 被雨阻挡，N-north 缺条带；共用门进场被围挡阻挡');
reject2({
  type: 'entry.request', data: { orderId: 'P1', gate: 'joint', shift: 'night' },
}, 'GATE_BLOCKED'); // 请求阶段先校验门当前可用性
d2({ type: 'entry.request', data: { orderId: 'P1', gate: 'side', shift: 'night' } });
d2({ type: 'entry.receipt', data: { orderId: 'P1', gate: 'side', shift: 'night' } });
reject2({
  type: 'entry.release', data: { orderId: 'P1', gate: 'side', shift: 'night', physical: false },
}, 'REMOTE_NOT_ALLOWED');
// 有策略但旁路未实地走查：侧门交还不能成立
reject2({
  type: 'sector.handback', data: { handbackId: 'nh-early', sectorId: 'N-walk', gate: 'side', shift: 'night' },
}, 'BYPASS_UNVERIFIED');
d2({ type: 'decision.record', data: { decisionId: 'ND1', policy: 'bypass', sectors: ['N-walk'] } });
d2({ type: 'route.verify', data: { routeId: 'n-walk', shift: 'night', physical: true } });
d2({ type: 'entry.release', data: { orderId: 'P1', gate: 'side', shift: 'night', physical: true } });

title('新场区：N-walk 独立侧门证据充分先交；N-north/N-south 等共用门与完整检查');
d2({
  type: 'scan.record',
  data: { recordId: 'n3', boot: 'z', source: 'device', sectorId: 'N-walk', covered: ['N-walk'], blocked: [] },
});
d2({ type: 'barrier.set', data: { barrierId: 'nb4', sectorId: 'N-walk', isolated: false } });
d2({ type: 'sector.handback', data: { handbackId: 'nh1', sectorId: 'N-walk', gate: 'side', shift: 'night' } });
const vNorth = evaluateHandback(stateFrom(store2), 'N-north');
note(`N-north 交还阻碍：${vNorth.reasons.map((r) => `[${r.code}]`).join(' ') || '无'}`);
note(`N-standalone 独立出入口，与共用门围挡无关：边界中可继续开放=${!boundaries(stateFrom(store2)).sectors.find((s) => s.id === 'N-standalone').isolated}`);

title('新场区：值班边界查询（替身失联后仍可本地查询允许进的边界与在办班组）');
d2({ type: 'proxy.offline', data: { proxyId: 'z', note: '联调链路抖动' } });
const b = boundaries(stateFrom(store2));
for (const gate of b.gates) {
  note(`门 ${gate.gate}：可放行=${gate.releasable}，阻挡场区=${gate.blockingSectors.join('、') || '无'}`);
}
note(`在办单：${b.activeOrders.map((o) => `${o.orderId}(${o.handlers.join('|')})`).join('，')}`);
note(`未核销工具：${b.custody.map((t) => `${t.toolId}@${t.currentSector}←${t.custodian ?? '未具名'}`).join('，')}`);
d2({ type: 'proxy.restore', data: { proxyId: 'z' } });

title('新场区：历史核对单（有效证据、失物影响、当前通行条件）');const sheet = reconcile(stateFrom(store2), store2.verify());
note(`哈希链 ok=${sheet.chain.ok}，事件 ${sheet.chain.count} 条`);
note(`有效证据 ${sheet.validEvidence.length} 份；未核销工具 ${sheet.outstandingTools.map((t) => t.toolId).join('、')}`);
note(`当前可放行门：${sheet.currentAccess.filter((g) => g.releasable).map((g) => g.gate).join('、')}`);

lines.push('');
lines.push(`基线库事件 ${store.events.length} 条，链校验 ${JSON.stringify(store.verify())}`);
lines.push(`新场库事件 ${store2.events.length} 条，链校验 ${JSON.stringify(store2.verify())}`);
console.log(lines.join('\n'));
if (process.exitCode) console.error('\n存在未按预期执行的拒绝/通过路径');
