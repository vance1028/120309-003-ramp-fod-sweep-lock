import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

/** 领域规则违例：code 供程序判断，msg 为现场中文说明 */
export class DomainError extends Error {
  constructor(code, msg) {
    super(msg);
    this.name = 'DomainError';
    this.code = code;
  }
}

/** 稳定序列化：对象键排序，保证同内容同哈希 */
export function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, sortValue(value[key])]),
    );
  }
  return value;
}

export function hashEvent(seq, type, data, prevHash) {
  return createHash('sha256')
    .update(stableStringify({ seq, type, data, prevHash }))
    .digest('hex');
}

/**
 * 只增事件存储。每条事件带 prevHash/hash，证据类内容同样入链，
 * 任何更正都只能追加新事件，旧事件物理保留、可核验、不可覆盖。
 * file 给定时做 JSONL 持久化；不给定则仅内存（测试用）。
 */
export function createStore({ file } = {}) {
  const events = [];
  if (file) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (text) {
      for (const line of text.split('\n')) {
        if (line.trim()) events.push(JSON.parse(line));
      }
    }
  }

  const store = {
    events,
    head() {
      return events.length ? events[events.length - 1].hash : null;
    },
    append(type, data) {
      const seq = events.length;
      const prevHash = store.head();
      const hash = hashEvent(seq, type, data, prevHash);
      const event = { seq, type, data, prevHash, hash };
      events.push(event);
      if (file) appendFileSync(file, JSON.stringify(event) + '\n');
      return event;
    },
    /** 重算全链，返回断点（被改动的首条 seq）；全部通过时 ok:true */
    verify() {
      let prevHash = null;
      for (const event of events) {
        const expect = hashEvent(event.seq, event.type, event.data, prevHash);
        if (expect !== event.hash || event.prevHash !== prevHash) {
          return { ok: false, brokenAt: event.seq };
        }
        prevHash = event.hash;
      }
      return { ok: true, count: events.length };
    },
  };
  return store;
}
