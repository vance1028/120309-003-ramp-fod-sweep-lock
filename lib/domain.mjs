import { DomainError, createStore } from './store.mjs';

/* ------------------------------------------------------------------ */
/* 合成来件 → 只增领域事件。来件是设备/人员的观察事实，不等于业务结论。 */
/* ------------------------------------------------------------------ */

export function ingestFeed(store, input) {
  const out = [];
  const put = (type, data) => out.push(store.append(type, data));

  for (const site of input.sites ?? []) {
    put('feed.site', { id: site.id, entrance: site.entrance, parent: site.parent ?? null });
  }
  for (const route of input.routes ?? []) {
    put('feed.route', { id: route.id, sectors: route.sectors, gate: route.gate });
  }
  for (const row of input.survey ?? []) {
    put('feed.survey', { line: row.line, sector: row.sector });
  }
  for (const row of input.sweep ?? []) {
    if (row.unit === 'old') {
      put('feed.sweep.old', { recordId: row.id, boot: row.boot, line: row.line, at: row.at });
    } else {
      put('feed.sweep.new', {
        recordId: row.id, boot: row.boot,
        covered: row.covered ?? [], blocked: row.blocked ?? [], at: row.at,
      });
    }
  }
  for (const row of input.barriers ?? []) {
    put('feed.barrier', { recordId: row.id, sector: row.sector, kind: row.kind, at: row.at });
  }
  for (const row of input.tools ?? []) {
    if (row.kind === 'issued') {
      put('feed.tool.issued', { recordId: row.id, tool: row.tool, originSector: row.sector });
    } else if (row.kind === 'present') {
      put('feed.tool.present', { recordId: row.id, sector: row.sector, slot: row.slot });
    } else if (row.kind === 'located') {
      put('feed.tool.located', {
        recordId: row.id, tool: row.tool, sector: row.sector, at: row.at,
      });
    }
  }
  for (const row of input.handoff ?? []) {
    put('feed.handoff', {
      recordId: row.id, sector: row.sector, kind: row.kind, at: row.at,
    });
  }
  for (const row of input.workOrders ?? []) {
    put('feed.workorder', {
      id: row.id, zones: row.zones ?? [], kind: row.kind,
      routes: row.routes ?? [], at: row.at ?? null,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 归约：事件流 → 当前事实状态                                          */
/* ------------------------------------------------------------------ */

export function initialState() {
  return {
    sectors: {},      // id -> {id, entrance, parent, barriers[], scans[], oldLines[]}
    routes: [],       // {id, sectors[], gate, verifiedAt}
    surveys: [],      // {line, sector}
    tools: {},        // 工具序列号 -> 具名工具台账
    slots: {},        // `${sector}/${slot}` -> {sector, slot, events[]}
    orders: {},       // 维修单
    fods: [],         // 异物登记
    handbacks: [],    // 交还记录（含来件自称与编排确认两类）
    rechecks: {},     // 复检单
    evidence: [],     // 影像/证据（只增）
    entries: [],      // 进场请求/回执/放行
    searches: [],     // 寻找请求（不核销任何工具）
    decisions: [],    // 夜班策略决定
    proxies: {},      // 本地设备替身在线状态
  };
}

function sectorOf(state, id) {
  const sector = state.sectors[id];
  if (!sector) throw new DomainError('UNKNOWN_SECTOR', `场区 ${id} 不存在`);
  return sector;
}

export function latestBarrier(sector) {
  return sector.barriers.length ? sector.barriers[sector.barriers.length - 1] : null;
}

export function isIsolated(state, sectorId) {
  const sector = state.sectors[sectorId];
  if (!sector) return false;
  const last = latestBarrier(sector);
  return !!last && last.kind === 'isolated';
}

function applyEvent(state, event) {
  const { type, data } = event;
  switch (type) {
    case 'feed.site':
      state.sectors[data.id] = {
        id: data.id, entrance: data.entrance, parent: data.parent,
        barriers: [], scans: [], oldLines: [],
      };
      break;
    case 'feed.route':
      state.routes.push({ id: data.id, sectors: [...data.sectors], gate: data.gate, verifiedAt: null });
      break;
    case 'feed.survey':
      state.surveys.push({ line: data.line, sector: data.sector });
      break;
    case 'feed.sweep.old':
      for (const mapping of state.surveys.filter((s) => s.line === data.line)) {
        sectorOf(state, mapping.sector).oldLines.push({ ...data, line: data.line });
      }
      break;
    case 'feed.sweep.new':
      for (const id of [...data.covered, ...data.blocked]) {
        if (state.sectors[id]) {
          state.sectors[id].scans.push({
            recordId: data.recordId, boot: data.boot, source: 'device',
            covered: data.covered.includes(id) ? [id] : [],
            blocked: data.blocked.includes(id) ? [id] : [],
            at: data.at,
          });
        }
      }
      break;
    case 'feed.barrier':
      sectorOf(state, data.sector).barriers.push({
        id: data.recordId, kind: data.kind, at: data.at, source: 'feed',
      });
      break;
    case 'feed.tool.issued': {
      state.tools[data.tool] = {
        id: data.tool, originSector: data.originSector,
        status: 'issued', custodian: null, custodianHistory: [],
        currentSector: data.originSector, foundAt: null, foundShift: null,
        issuedVia: data.recordId,
      };
      break;
    }
    case 'feed.tool.present': {
      const key = `${data.sector}/${data.slot}`;
      (state.slots[key] ??= { sector: data.sector, slot: data.slot, events: [] })
        .events.push({ occupied: true, at: null, source: 'feed', recordId: data.recordId });
      break;
    }
    case 'feed.tool.located': {
      const tool = state.tools[data.tool];
      if (tool) {
        tool.status = 'located';
        tool.currentSector = data.sector;
        tool.foundAt = data.at;
        tool.foundShift = data.foundShift ?? null;
      }
      break;
    }
    case 'feed.handoff': {
      if (data.kind === 'verified-route') {
        const route = state.routes.find((r) =>
          r.sectors.includes(data.sector) || r.gate === 'side');
        if (route && route.verifiedAt == null) route.verifiedAt = data.at;
      }
      state.handbacks.push({
        id: data.recordId, sector: data.sector, kind: data.kind,
        at: data.at, source: 'feed', orderId: null,
      });
      break;
    }
    case 'feed.workorder': {
      state.orders[data.id] = {
        id: data.id, zones: [...data.zones], kind: data.kind,
        status: data.kind === 'maintenance' ? 'active' : 'requested',
        mode: 'equipment', handlers: [], routes: data.routes,
        handedZones: [], createdAt: data.at,
      };
      break;
    }
    /* ---------------- 班组办理事件 ---------------- */
    case 'maintenance.applied':
      state.orders[data.orderId] = {
        id: data.orderId, zones: [...data.zones], kind: 'maintenance',
        status: 'active', mode: data.mode,
        handlers: [{ shift: data.shift, active: true, since: data.at }],
        routes: [], handedZones: [], createdAt: data.at,
      };
      break;
    case 'barrier.changed':
      sectorOf(state, data.sector).barriers.push({
        id: data.barrierId, kind: data.isolated ? 'isolated' : 'removed',
        at: data.at, source: 'crew',
      });
      break;
    case 'tool.issued':
      state.tools[data.toolId] = {
        id: data.toolId, originSector: data.originSector,
        status: 'issued', custodian: data.shift,
        custodianHistory: [{ shift: data.shift, at: data.at, physical: true }],
        currentSector: data.originSector, foundAt: null, foundShift: null,
        orderId: data.orderId ?? null, issuedVia: null,
      };
      break;
    case 'tool.board.occupancy': {
      const key = `${data.sector}/${data.slot}`;
      (state.slots[key] ??= { sector: data.sector, slot: data.slot, events: [] })
        .events.push({ occupied: data.occupied, at: data.at, source: 'crew' });
      break;
    }
    case 'tool.located': {
      const tool = state.tools[data.toolId];
      if (tool) {
        tool.status = 'located';
        tool.currentSector = data.foundSector;
        tool.foundAt = data.at;
        tool.foundShift = data.shift;
      }
      break;
    }
    case 'tool.custody': {
      const tool = state.tools[data.toolId];
      tool.custodian = data.toShift;
      tool.custodianHistory.push({
        shift: data.toShift, at: data.at, physical: data.physical,
        from: data.fromShift,
      });
      break;
    }
    case 'tool.returned': {
      const tool = state.tools[data.toolId];
      tool.status = 'returned';
      tool.currentSector = data.sectorId;
      tool.returnedAt = data.at;
      tool.custodianHistory.push({ shift: data.shift, at: data.at, kind: 'return' });
      break;
    }
    case 'scan.recorded':
      sectorOf(state, data.sectorId).scans.push({
        recordId: data.recordId, boot: data.boot ?? null, source: data.source,
        covered: [...data.covered], blocked: [...data.blocked], at: data.at,
      });
      break;
    case 'fod.reported':
      state.fods.push({
        id: data.fodId, sector: data.sectorId, at: data.at,
        detail: data.detail ?? null, cleared: false, clearedAt: null,
        recheckId: null,
      });
      break;
    case 'fod.cleared': {
      const fod = state.fods.find((f) => f.id === data.fodId);
      if (fod) {
        fod.cleared = true;
        fod.clearedAt = data.at;
      }
      break;
    }
    case 'route.verified': {
      const route = state.routes.find((r) => r.id === data.routeId);
      if (route) route.verifiedAt = data.at;
      break;
    }
    case 'entry.requested':
    case 'entry.receipted':
    case 'entry.released':
      state.entries.push({ ...data, kind: type.slice('entry.'.length) });
      break;
    case 'sector.handback':
      state.handbacks.push({
        id: data.handbackId, sector: data.sectorId, kind: 'received',
        at: data.at, source: 'crew', orderId: data.orderId ?? null,
        gate: data.gate ?? null, shift: data.shift,
      });
      if (data.orderId && state.orders[data.orderId]) {
        const order = state.orders[data.orderId];
        if (!order.handedZones.includes(data.sectorId)) order.handedZones.push(data.sectorId);
        if (order.zones.every((z) => order.handedZones.includes(z))) {
          order.status = 'closed';
          for (const handler of order.handlers) handler.active = false;
        }
      }
      break;
    case 'recheck.opened':
      state.rechecks[data.recheckId] = {
        id: data.recheckId, sector: data.sectorId, at: data.at,
        reason: data.reason, refEvidenceId: data.refEvidenceId ?? null,
        inspectionId: data.inspectionId ?? null,
        status: 'open', posts: data.posts.map((p) => ({ ...p, done: false, doneAt: null })),
        findings: null,
      };
      break;
    case 'recheck.post': {
      const recheck = state.rechecks[data.recheckId];
      const post = recheck.posts.find((p) => p.post === data.post);
      if (post) {
        post.done = true;
        post.doneAt = data.at;
      }
      break;
    }
    case 'recheck.closed': {
      const recheck = state.rechecks[data.recheckId];
      recheck.status = 'closed';
      recheck.closedAt = data.at;
      recheck.findings = data.findings ?? null;
      for (const fod of state.fods) {
        if (fod.sector === recheck.sector && !fod.recheckId) fod.recheckId = recheck.id;
      }
      break;
    }
    case 'evidence.added':
      state.evidence.push({
        id: data.evidenceId, kind: data.kind, sector: data.sectorId,
        strips: [...data.strips], at: data.at, note: data.note ?? null,
        inspectionId: data.inspectionId ?? null,
        supersededBy: null, linkReview: data.linkReview ?? null,
      });
      break;
    case 'evidence.corrected': {
      const old = state.evidence.find((e) => e.id === data.evidenceId);
      if (old) old.supersededBy = data.correctionId;
      state.evidence.push({
        id: data.correctionId, kind: data.kind ?? old?.kind,
        sector: data.newCoverage.sector, strips: [...data.newCoverage.strips],
        at: data.at, note: data.reason, inspectionId: old?.inspectionId ?? null,
        supersededBy: null, linkReview: { corrects: data.evidenceId },
      });
      break;
    }
    case 'decision.recorded':
      state.decisions.push({ ...data });
      break;
    case 'proxy.offline':
      state.proxies[data.proxyId] = { offline: true, since: data.at, note: data.note ?? null };
      break;
    case 'proxy.restored':
      state.proxies[data.proxyId] = { offline: false, since: data.at, note: null };
      break;
    case 'search.requested':
      state.searches.push({
        toolId: data.toolId, requestingShift: data.requestingShift, at: data.at, resolved: false,
      });
      break;
    default:
      break;
  }
  return state;
}

export function stateFrom(store) {
  return store.events.reduce((state, event) => applyEvent(state, event), initialState());
}

/* ------------------------------------------------------------------ */
/* 命令办理：全部校验失败抛 DomainError，成功才追加事件（只增）         */
/* ------------------------------------------------------------------ */

const require = (condition, code, msg) => {
  if (!condition) throw new DomainError(code, msg);
};

export function dispatch(store, command) {
  const state = stateFrom(store);
  const d = command.data ?? command;
  const at = d.at;
  const put = (type, data) => store.append(type, data);

  switch (command.type) {
    /* 新维修申请：纯设备复检 equipment / 双人目击 witness */
    case 'maintenance.apply': {
      require(Array.isArray(d.zones) && d.zones.length, 'BAD_ZONES', '维修单必须含场区');
      for (const id of d.zones) sectorOf(state, id);
      require(!state.orders[d.orderId], 'ORDER_EXISTS', `维修单 ${d.orderId} 已存在`);
      require(['equipment', 'witness'].includes(d.mode), 'BAD_MODE', '模式应为 equipment 或 witness');
      return put('maintenance.applied', {
        orderId: d.orderId, zones: d.zones, mode: d.mode, shift: d.shift, at,
      });
    }

    /* 围挡现场确认：isolated=true 设隔离，false 撤除 */
    case 'barrier.set': {
      sectorOf(state, d.sectorId);
      return put('barrier.changed', {
        barrierId: d.barrierId, sector: d.sectorId, isolated: !!d.isolated, at,
      });
    }

    /* 具名工具领用 */
    case 'tool.issue': {
      sectorOf(state, d.originSector);
      require(!state.tools[d.toolId], 'TOOL_EXISTS', `工具 ${d.toolId} 台账已存在`);
      return put('tool.issued', {
        toolId: d.toolId, originSector: d.originSector,
        shift: d.shift, orderId: d.orderId ?? null, at,
      });
    }

    /* 工具板槽位：只表示占着，不识别是哪件工具 */
    case 'tool.board': {
      sectorOf(state, d.sectorId);
      return put('tool.board.occupancy', {
        sector: d.sectorId, slot: d.slot, occupied: !!d.occupied, at,
      });
    }

    /* 跨区找到具名工具（只登记位置与发现班，不自动转移保管责任） */
    case 'tool.locate': {
      const tool = state.tools[d.toolId];
      require(tool, 'UNKNOWN_TOOL', `工具 ${d.toolId} 无领用台账`);
      require(tool.status !== 'returned', 'TOOL_CLOSED', '工具已核销回箱，不能重复查找');
      sectorOf(state, d.foundSector);
      return put('tool.located', {
        toolId: d.toolId, foundSector: d.foundSector, shift: d.shift, at,
      });
    }

    /* 保管责任转移：必须实物到手；远程签收一律拒绝 */
    case 'tool.custody': {
      const tool = state.tools[d.toolId];
      require(tool, 'UNKNOWN_TOOL', `工具 ${d.toolId} 无领用台账`);
      require(tool.status !== 'returned', 'TOOL_CLOSED', '工具已核销回箱');
      require(d.physical === true, 'REMOTE_NOT_ALLOWED', '保管责任须在实物交到手时确认，远程签收无效');
      require(tool.custodian === d.fromShift || d.fromShift == null,
        'WRONG_CUSTODIAN', '移交方与当前保管班不符');
      return put('tool.custody', {
        toolId: d.toolId, fromShift: d.fromShift ?? tool.custodian,
        toShift: d.toShift, physical: true, at,
      });
    }

    /* 回原区核销：借到外区的工具不能在接收区直接核销 */
    case 'tool.return': {
      const tool = state.tools[d.toolId];
      require(tool, 'UNKNOWN_TOOL', `工具 ${d.toolId} 无领用台账`);
      require(tool.status !== 'returned', 'TOOL_CLOSED', '工具已核销回箱');
      require(d.sectorId === tool.originSector, 'WRONG_SECTOR_RETURN',
        `工具 ${tool.id} 须回原区 ${tool.originSector} 核销，${d.sectorId} 缺该件实物`);
      require(d.shift === tool.custodian, 'WRONG_CUSTODIAN',
        '仅当前具名保管班可核销，寻找请求不构成保管权');
      return put('tool.returned', {
        toolId: d.toolId, sectorId: d.sectorId, shift: d.shift, at,
      });
    }

    /* 扫描记录：device 走本地替身，失联时拒绝；manual 为人工条带记录 */
    case 'scan.record': {
      const sector = sectorOf(state, d.sectorId);
      if (d.source === 'device') {
        const proxy = state.proxies[d.boot ?? ''];
        require(!proxy?.offline, 'PROXY_OFFLINE',
          `设备替身 ${d.boot ?? ''} 失联：最新扫描不能判开放，改用人工条带记录或等恢复`);
      }
      const covered = d.covered ?? [];
      const blocked = d.blocked ?? [];
      for (const id of [...covered, ...blocked]) {
        require(state.sectors[id], 'UNKNOWN_SECTOR', `扫描条带场区 ${id} 不存在`);
      }
      require(covered.length || blocked.length, 'EMPTY_SCAN', '扫描须给出覆盖或遮挡条带');
      return put('scan.recorded', {
        recordId: d.recordId, boot: d.boot ?? null, source: d.source ?? 'manual',
        sectorId: sector.id, covered, blocked, at,
      });
    }

    /* 发现异物：若场区已交还，自动牵连原检验单待复核 */
    case 'fod.report': {
      sectorOf(state, d.sectorId);
      require(!state.fods.some((f) => f.id === d.fodId), 'FOD_EXISTS', '异物编号重复');
      return put('fod.reported', {
        fodId: d.fodId, sectorId: d.sectorId, detail: d.detail ?? null, at,
      });
    }
    case 'fod.clear':
      require(state.fods.some((f) => f.id === d.fodId), 'UNKNOWN_FOD', '异物登记不存在');
      return put('fod.cleared', { fodId: d.fodId, at });

    /* 旁路实地走查：入口到边界走过才成立 */
    case 'route.verify': {
      const route = state.routes.find((r) => r.id === d.routeId);
      require(route, 'UNKNOWN_ROUTE', `路线 ${d.routeId} 不存在`);
      require(d.physical === true, 'REMOTE_NOT_ALLOWED', '路线须实地走查确认');
      return put('route.verified', { routeId: d.routeId, shift: d.shift, at });
    }

    case 'entry.request': {
      const route = state.routes.find((r) => r.gate === d.gate);
      require(route, 'UNKNOWN_GATE', `门 ${d.gate} 不在路线资料中`);
      const blockedBy = blockingSectorsForGate(state, d.gate);
      require(blockedBy.length === 0, 'GATE_BLOCKED',
        `门 ${d.gate} 被隔离场区 ${blockedBy.join('、')} 阻挡，不能下达进场请求`);
      return put('entry.requested', {
        orderId: d.orderId, gate: d.gate, shift: d.shift,
        scopeZones: d.scopeZones ?? route.sectors, at,
      });
    }
    case 'entry.receipt': {
      const request = state.entries.find((e) =>
        e.kind === 'requested' && e.orderId === d.orderId && e.gate === d.gate);
      require(request, 'NO_ENTRY_REQUEST', '回执须对应已提交的进场请求');
      return put('entry.receipted', {
        orderId: d.orderId, gate: d.gate, shift: d.shift, at,
      });
    }
    case 'entry.release': {
      const receipt = state.entries.find((e) =>
        e.kind === 'receipted' && e.orderId === d.orderId && e.gate === d.gate);
      require(receipt, 'NO_ENTRY_RECEIPT', '实地放行前须有已使用入口的回执');
      require(d.physical === true, 'REMOTE_NOT_ALLOWED', '放行须现场实地确认，远程签收无效');
      const blockedBy = blockingSectorsForGate(state, d.gate);
      require(blockedBy.length === 0, 'GATE_BLOCKED',
        `门 ${d.gate} 被隔离场区 ${blockedBy.join('、')} 阻挡，不能下达进场/交还`);
      return put('entry.released', {
        orderId: d.orderId, gate: d.gate, shift: d.shift, at,
      });
    }

    /* 实际交还场区：核验围挡、扫描、异物、具名工具、门条件 */
    case 'sector.handback': {
      const sector = sectorOf(state, d.sectorId);
      const reasons = evaluateHandback(state, d.sectorId).reasons;
      require(reasons.length === 0, 'HANDBACK_REJECTED',
        `交还被拒：${reasons.map((r) => r.msg).join('；')}`);
      if (sector.entrance === 'joint') {
        const blockedBy = blockingSectorsForGate(state, 'joint');
        require(blockedBy.length === 0, 'JOINT_GATE_BLOCKED',
          `共用门仍被 ${blockedBy.join('、')} 隔离，巡检车无法完成共用门交还`);
      }
      if (d.gate === 'side') {
        const route = state.routes.find((r) => r.gate === 'side');
        require(route && route.verifiedAt != null, 'BYPASS_UNVERIFIED',
          '侧门旁路未经实地走查，不能按独立通道交还');
        require(state.decisions.some((x) => x.policy === 'bypass'), 'NO_BYPASS_DECISION',
          '须先由值班员记录旁路策略决定');
      }
      return put('sector.handback', {
        handbackId: d.handbackId, sectorId: d.sectorId,
        orderId: d.orderId ?? null, gate: d.gate ?? sector.entrance,
        shift: d.shift, at,
      });
    }

    /* 新布局下开复检范围与岗次（可由原检验单发起复核） */
    case 'recheck.open': {
      sectorOf(state, d.sectorId);
      require(!state.rechecks[d.recheckId], 'RECHECK_EXISTS', '复检单已存在');
      require(Array.isArray(d.posts) && d.posts.length, 'NO_POSTS', '复检须排定岗次');
      return put('recheck.opened', {
        recheckId: d.recheckId, sectorId: d.sectorId, reason: d.reason,
        refEvidenceId: d.refEvidenceId ?? null, inspectionId: d.inspectionId ?? null,
        posts: d.posts, at,
      });
    }
    case 'recheck.post': {
      const recheck = state.rechecks[d.recheckId];
      require(recheck, 'UNKNOWN_RECHECK', '复检单不存在');
      require(recheck.status === 'open', 'RECHECK_CLOSED', '复检单已关闭');
      require(recheck.posts.some((p) => p.post === d.post), 'UNKNOWN_POST', '岗次不在复检单上');
      return put('recheck.post', { recheckId: d.recheckId, post: d.post, shift: d.shift, at });
    }
    case 'recheck.close': {
      const recheck = state.rechecks[d.recheckId];
      require(recheck, 'UNKNOWN_RECHECK', '复检单不存在');
      require(recheck.status === 'open', 'RECHECK_CLOSED', '复检单已关闭');
      const pending = recheck.posts.filter((p) => !p.done);
      require(pending.length === 0, 'POSTS_PENDING', `岗次未完成：${pending.map((p) => p.post).join('、')}`);
      return put('recheck.closed', {
        recheckId: d.recheckId, findings: d.findings ?? null, at,
      });
    }

    /* 追加证据：重复编号拒绝；发现实际覆盖另一区时挂原检验单复核 */
    case 'evidence.add': {
      require(!state.evidence.some((e) => e.id === d.evidenceId), 'EVIDENCE_EXISTS',
        '证据编号已存在，已交证据不可无痕覆盖');
      sectorOf(state, d.sectorId);
      let linkReview = null;
      if (d.kind === 'late-image' && d.claimedSector && d.claimedSector !== d.sectorId) {
        const original = state.evidence.find((e) => e.id === d.inspectionId)
          ?? state.handbacks.find((h) => h.id === d.inspectionId);
        linkReview = {
          inspectionId: d.inspectionId ?? null,
          claimedSector: d.claimedSector,
          actualSector: d.sectorId,
          originalFound: !!original,
        };
      }
      return put('evidence.added', {
        evidenceId: d.evidenceId, kind: d.kind, sectorId: d.sectorId,
        strips: d.strips ?? [], note: d.note ?? null,
        inspectionId: d.inspectionId ?? null, linkReview, at,
      });
    }
    /* 更正证据：旧件保留并标记被替代，绝不删除 */
    case 'evidence.correct': {
      const old = state.evidence.find((e) => e.id === d.evidenceId);
      require(old, 'UNKNOWN_EVIDENCE', '原证据不存在');
      require(!state.evidence.some((e) => e.id === d.correctionId), 'EVIDENCE_EXISTS', '更正编号已存在');
      sectorOf(state, d.newCoverage.sector);
      return put('evidence.corrected', {
        evidenceId: d.evidenceId, correctionId: d.correctionId,
        reason: d.reason, newCoverage: {
          sector: d.newCoverage.sector, strips: d.newCoverage.strips ?? [],
        }, at,
      });
    }

    /* 夜班策略：bypass 旁路实证后分段交还 / hold-scope 保留原范围一次交还 */
    case 'decision.record':
      require(['bypass', 'hold-scope'].includes(d.policy), 'BAD_POLICY',
        '策略应为 bypass 或 hold-scope');
      return put('decision.recorded', {
        decisionId: d.decisionId, policy: d.policy,
        sectors: d.sectors ?? [], detail: d.detail ?? null, at,
      });

    case 'proxy.offline':
      return put('proxy.offline', { proxyId: d.proxyId, note: d.note ?? null, at });
    case 'proxy.restore':
      return put('proxy.restored', { proxyId: d.proxyId, at });

    /* 寻找请求仅登记，绝不核销工具 */
    case 'search.request':
      require(state.tools[d.toolId], 'UNKNOWN_TOOL', `工具 ${d.toolId} 无领用台账`);
      return put('search.requested', {
        toolId: d.toolId, requestingShift: d.requestingShift, at,
      });

    default:
      throw new DomainError('UNKNOWN_COMMAND', `未知命令 ${command.type}`);
  }
}

/* 门被哪些仍在隔离的场区阻挡。
   共用门：路线上任一隔离区都阻挡（不能给巡检车下达不可能完成的交还）。
   侧门：只约束其人行子区（side 入口）；父区共用门围挡不连坐独立人行通道。 */
export function blockingSectorsForGate(state, gate) {
  const routes = state.routes.filter((r) => r.gate === gate);
  const sectors = new Set(routes.flatMap((r) => r.sectors));
  const sideChildren = [...sectors].flatMap((id) =>
    Object.values(state.sectors).filter((s) => s.parent === id && s.entrance === 'side').map((s) => s.id));
  const effective = gate === 'side' && sideChildren.length ? sideChildren : [...sectors];
  return effective.filter((id) => isIsolated(state, id));
}

/* ------------------------------------------------------------------ */
/* 条带覆盖推导                                                        */
/* 旧车：只报走过的条带（survey 把 line 映射到场区）                    */
/* 新车：covered 才是可见且姿态正确的条带；blocked 为雨中被遮侧         */
/* ------------------------------------------------------------------ */

export function stripView(state, sectorId) {
  const sector = state.sectors[sectorId];
  if (!sector) return null;
  const proven = [];
  const blocked = [];
  for (const scan of sector.scans) {
    for (const id of scan.covered) proven.push({ strip: `scan:${scan.recordId}:${id}`, at: scan.at, source: scan.source });
    for (const id of scan.blocked) blocked.push({ strip: `scan:${scan.recordId}:${id}`, at: scan.at, source: scan.source });
  }
  for (const line of sector.oldLines) {
    proven.push({ strip: `line:${line.line}`, at: line.at, source: 'old-cart' });
  }
  // 必需条带：旧车测绘线 + 新车自己的场区条带；曾被遮的条带必须有更晚的覆盖
  const required = new Set(sector.oldLines.map((x) => `line:${x.line}`));
  required.add(`sector:${sectorId}`);
  const lastBlockAt = blocked.reduce((max, x) => Math.max(max, x.at), -Infinity);
  const newCoveredAfterBlock = sector.scans.some((s) =>
    s.covered.includes(sectorId) && s.at > lastBlockAt);
  const hasAnyNewCover = sector.scans.some((s) => s.covered.includes(sectorId));
  const selfProven = lastBlockAt === -Infinity ? hasAnyNewCover : newCoveredAfterBlock;
  if (selfProven) proven.push({ strip: `sector:${sectorId}`, at: sector.scans.at(-1)?.at ?? null, source: 'new-unit' });

  const missing = [...required].filter((strip) =>
    strip === `sector:${sectorId}` ? !selfProven : !proven.some((p) => p.strip === strip));
  return {
    sectorId,
    provenStrips: proven,
    blockedStrips: blocked,
    requiredStrips: [...required],
    missingStrips: missing,
  };
}

/* ------------------------------------------------------------------ */
/* 实际交还核验：逐项给出通过/拒绝理由，而不是只给一个布尔             */
/* ------------------------------------------------------------------ */

export function evaluateHandback(state, sectorId, opts = {}) {
  const reasons = [];
  const sector = state.sectors[sectorId];
  if (!sector) return { ok: false, reasons: [{ code: 'UNKNOWN_SECTOR', msg: `场区 ${sectorId} 不存在` }] };

  const barrier = latestBarrier(sector);
  if (!barrier || barrier.kind !== 'removed') {
    reasons.push({ code: 'BARRIER_KEPT', msg: '围挡仍隔离或无撤除确认，不能交还' });
  }

  const strips = stripView(state, sectorId);
  if (strips.missingStrips.length) {
    reasons.push({
      code: 'STRIP_UNVERIFIED',
      msg: `条带未完整验证（被遮/未见）：${strips.missingStrips.join('、')}；扫描通过仅证明可见条带姿态正确`,
    });
  }

  const openFods = state.fods.filter((f) => f.sector === sectorId && !f.cleared);
  if (openFods.length) {
    reasons.push({ code: 'FOD_OPEN', msg: `异物未闭环：${openFods.map((f) => f.id).join('、')}` });
  }
  const openRechecks = Object.values(state.rechecks)
    .filter((r) => r.sector === sectorId && r.status === 'open');
  if (openRechecks.length) {
    reasons.push({ code: 'RECHECK_OPEN', msg: `复检单未关闭：${openRechecks.map((r) => r.id).join('、')}` });
  }

  // 原区具名工具未回箱：槽位占着不代表是本班那件
  const originOutstanding = Object.values(state.tools)
    .filter((t) => t.originSector === sectorId && t.status !== 'returned');
  for (const tool of originOutstanding) {
    const slotHint = Object.values(state.slots).some((s) => s.sector === sectorId);
    reasons.push({
      code: 'TOOL_OUTSTANDING',
      msg: `原区工具 ${tool.id} 未核销（现保管：${tool.custodian ?? '未具名'}，位置：${tool.currentSector}）`
        + (slotHint ? '；工具板槽位占用不能证明还入的是这件' : ''),
    });
  }
  // 跨区带出、此刻仍在本区的他人工具：须先实物移交
  const foreignHere = Object.values(state.tools)
    .filter((t) => t.originSector !== sectorId && t.currentSector === sectorId && t.status !== 'returned');
  for (const tool of foreignHere) {
    reasons.push({
      code: 'FOREIGN_TOOL_PRESENT',
      msg: `跨区工具 ${tool.id}（原区 ${tool.originSector}）仍在本区，须实物移交保管责任后再交还`,
    });
  }

  // 双人目击：风险升高的维修单须有现场目击确认
  const witnessOrder = Object.values(state.orders).find((o) =>
    o.zones.includes(sectorId) && o.mode === 'witness' && o.status === 'active');
  if (witnessOrder && opts.witness !== true) {
    reasons.push({ code: 'WITNESS_REQUIRED', msg: `维修单 ${witnessOrder.id} 为双人目击，交还须现场双人确认` });
  }

  if (sector.entrance === 'joint') {
    const blockedBy = blockingSectorsForGate(state, 'joint');
    if (blockedBy.length) {
      reasons.push({
        code: 'JOINT_GATE_BLOCKED',
        msg: `共用门被 ${blockedBy.join('、')} 的围挡阻挡，依赖共用门的巡检车无法完成交还`,
      });
    }
  }
  return { ok: reasons.length === 0, reasons, strips };
}

export { createStore };
