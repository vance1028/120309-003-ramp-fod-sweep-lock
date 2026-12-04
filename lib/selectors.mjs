import {
  blockingSectorsForGate, evaluateHandback, isIsolated, latestBarrier, stripView,
} from './domain.mjs';

export { evaluateHandback, stripView };

/* ------------------------------------------------------------------ */
/* 允许进入的边界与仍在办理的班组（设备替身失联后仍可本地查询）         */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 允许进入的边界与仍在办理的班组（设备替身失联后仍可本地查询）         */
/* ------------------------------------------------------------------ */

export function boundaries(state) {
  const gates = [...new Set(state.routes.map((r) => r.gate))].map((gate) => {
    const routes = state.routes.filter((r) => r.gate === gate);
    const blocking = blockingSectorsForGate(state, gate);
    return {
      gate,
      routes: routes.map((r) => ({
        id: r.id,
        sectors: r.sectors,
        verified: r.verifiedAt != null,
        verifiedAt: r.verifiedAt,
      })),
      blockingSectors: blocking,
      releasable: blocking.length === 0,
    };
  });

  const activeOrders = Object.values(state.orders)
    .filter((o) => o.status === 'active')
    .map((o) => ({
      orderId: o.id, zones: o.zones, mode: o.mode,
      handlers: o.handlers.filter((h) => h.active).map((h) => h.shift),
      handedZones: o.handedZones,
    }));

  const custody = Object.values(state.tools)
    .filter((t) => t.status !== 'returned')
    .map((t) => ({
      toolId: t.id, originSector: t.originSector, custodian: t.custodian,
      currentSector: t.currentSector, status: t.status,
    }));

  return {
    sectors: Object.values(state.sectors).map((s) => ({
      id: s.id,
      entrance: s.entrance,
      parent: s.parent,
      isolated: isIsolated(state, s.id),
      handback: latestHandback(state, s.id),
    })),
    gates,
    activeOrders,
    custody,
    pendingEntries: state.entries.filter((e) => e.kind !== 'released'),
    proxies: state.proxies,
  };
}

export function latestHandback(state, sectorId) {
  const list = state.handbacks.filter((h) => h.sector === sectorId);
  return list.length ? list[list.length - 1] : null;
}

/* ------------------------------------------------------------------ */
/* 跨区带出工具的影响：原区缺哪份实物、此区是否还需重检、哪些独立部分有效 */
/* ------------------------------------------------------------------ */

export function crossZoneImpact(state, toolId) {
  const tool = state.tools[toolId];
  if (!tool) return null;
  const foundSector = tool.currentSector;
  const cross = foundSector !== tool.originSector;

  // 发现前在此区做过、却没看到该工具的检查：即受影响检查
  const priorScans = foundSector && state.sectors[foundSector]
    ? state.sectors[foundSector].scans.filter((s) => tool.foundAt == null || s.at < tool.foundAt)
    : [];
  const affectedInspections = priorScans.map((s) => ({
    recordId: s.recordId, at: s.at, kind: 'scan',
    strips: [...s.covered],
  }));
  const priorHandbacks = state.handbacks.filter((h) =>
    h.sector === foundSector && (tool.foundAt == null || h.at < tool.foundAt));
  for (const hand of priorHandbacks) {
    affectedInspections.push({ recordId: hand.id, at: hand.at, kind: 'handback', strips: [`sector:${hand.sector}`] });
  }

  // 已存在的复检单
  const rechecks = Object.values(state.rechecks)
    .filter((r) => r.sector === foundSector)
    .map((r) => ({ id: r.id, status: r.status, reason: r.reason }));

  // 独立部分：独立/侧门且已实证、与本次跨区无关的部分仍然有效
  const independentParts = Object.values(state.sectors)
    .filter((s) => s.id !== tool.originSector && s.id !== foundSector
      && (s.entrance === 'independent' || s.entrance === 'side'))
    .map((s) => ({
      sector: s.id,
      entrance: s.entrance,
      verifiedBypass: state.routes.some((r) => r.gate === s.entrance && r.verifiedAt != null),
      handback: latestHandback(state, s.id),
    }));

  return {
    toolId,
    originSector: tool.originSector,
    foundSector,
    crossZone: cross,
    status: tool.status,
    custodian: tool.custodian,
    originMissingPhysical: tool.status !== 'returned',
    originRecheck: tool.status !== 'returned'
      ? { needed: true, reason: `原区 ${tool.originSector} 尚缺 ${tool.id} 实物，已接收检查须在实物回箱后复核` }
      : { needed: false, reason: '实物已回原区核销' },
    foundSectorRecheck: {
      needed: affectedInspections.length > 0,
      affectedInspections,
      rechecks,
    },
    independentPartsStillValid: independentParts,
  };
}

/* ------------------------------------------------------------------ */
/* 历史核对单：未改动有效证据、后发现失物影响、当前新通行条件           */
/* ------------------------------------------------------------------ */

export function reconcile(state, chain) {
  const sectors = Object.values(state.sectors).map((sector) => {
    const strips = stripView(state, sector.id);
    const handbacks = state.handbacks.filter((h) => h.sector === sector.id);
    const fods = state.fods.filter((f) => f.sector === sector.id).map((f) => {
      const before = handbacks.filter((h) => h.at < f.at);
      return {
        fodId: f.id, at: f.at, cleared: f.cleared,
        inspectionsAfterReceived: before.map((h) => ({ handbackId: h.id, at: h.at })),
        recheckId: f.recheckId,
      };
    });
    return {
      sector: sector.id,
      entrance: sector.entrance,
      isolated: isIsolated(state, sector.id),
      barrier: latestBarrier(sector),
      coverage: {
        proven: strips.provenStrips.map((p) => p.strip),
        blocked: strips.blockedStrips.map((p) => p.strip),
        missing: strips.missingStrips,
      },
      handbacks: handbacks.map((h) => ({
        id: h.id, at: h.at, source: h.source, gate: h.gate ?? null, orderId: h.orderId,
      })),
      fods,
      rechecks: Object.values(state.rechecks).filter((r) => r.sector === sector.id)
        .map((r) => ({ id: r.id, status: r.status, reason: r.reason, posts: r.posts })),
    };
  });

  const evidence = state.evidence.map((e) => ({
    id: e.id,
    sector: e.sector,
    strips: e.strips,
    at: e.at,
    inspectionId: e.inspectionId,
    supersededBy: e.supersededBy,
    linkReview: e.linkReview,
    valid: e.supersededBy == null && chain.ok,
  }));

  const lostItems = Object.values(state.tools)
    .filter((t) => t.status === 'located')
    .map((t) => crossZoneImpact(state, t.id));

  return {
    chain,
    validEvidence: evidence.filter((e) => e.valid),
    correctedEvidence: evidence.filter((e) => e.supersededBy),
    evidence,
    lostItemImpacts: lostItems,
    outstandingTools: Object.values(state.tools)
      .filter((t) => t.status !== 'returned')
      .map((t) => ({
        toolId: t.id, originSector: t.originSector, currentSector: t.currentSector,
        custodian: t.custodian, status: t.status,
      })),
    currentAccess: boundaries(state).gates,
    sectors,
    decisions: state.decisions,
    searches: state.searches,
  };
}
