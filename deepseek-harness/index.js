/**
 * @local/dsh-context-handoff
 * Private DSH run-book continuity using public Host APIs only.
 *
 * It observes committed session events, keeps the last 8 public text turns in
 * memory, writes redacted snapshots under DSH_HOME/context-handoff/<sid>/, and
 * adds frozen UserMessages through agent/pre-step. It never touches compaction
 * services, tools, commands, routes, UI, session logs, or progress.md.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
export const name = '@local/dsh-context-handoff';
export const inject = ['tokenMeter'];
const SID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,120}$/;
const DEFAULTS = Object.freeze({
  recentMax: 8,
  recentChars: 520,
  injectMaxBytes: 12288,
  tier1Cap: 300000,
  tier2Cap: 500000,
  tier1Ratio: 0.5,
  tier2Ratio: 0.72,
  fallbackTier1: 180000,
  fallbackTier2: 300000,
  dshHome: '',
  handoffScript: '',
});

function numberOr(v, fallback, min = 0) {
  return typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fallback;
}
function resolveConfig(raw = {}) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    recentMax: Math.floor(numberOr(c.recentMax, DEFAULTS.recentMax, 1)),
    recentChars: Math.floor(numberOr(c.recentChars, DEFAULTS.recentChars, 1)),
    injectMaxBytes: Math.floor(numberOr(c.injectMaxBytes, DEFAULTS.injectMaxBytes, 1024)),
    tier1Cap: Math.floor(numberOr(c.tier1Cap, DEFAULTS.tier1Cap, 1)),
    tier2Cap: Math.floor(numberOr(c.tier2Cap, DEFAULTS.tier2Cap, 1)),
    tier1Ratio: numberOr(c.tier1Ratio, DEFAULTS.tier1Ratio, 0.01),
    tier2Ratio: numberOr(c.tier2Ratio, DEFAULTS.tier2Ratio, 0.01),
    fallbackTier1: Math.floor(numberOr(c.fallbackTier1, DEFAULTS.fallbackTier1, 1)),
    fallbackTier2: Math.floor(numberOr(c.fallbackTier2, DEFAULTS.fallbackTier2, 1)),
    dshHome: typeof c.dshHome === 'string' ? c.dshHome : '',
    handoffScript: typeof c.handoffScript === 'string' ? c.handoffScript : DEFAULTS.handoffScript,
  };
}

export function redactSecrets(input) {
  return String(input ?? '')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .replace(/(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|cookie|authorization|token)\b(["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1$2[REDACTED]');
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function sessionId(session) {
  const id = typeof session?.id === 'string' ? session.id : session?.header?.id;
  return typeof id === 'string' && SID_RE.test(id) ? id : null;
}

function subagent(session) {
  return session?.header?.origin === 'subagent' || session?.origin === 'subagent';
}

function absDir(v) {
  return typeof v === 'string' && v.length > 0 && !v.includes('\0') && path.isAbsolute(v);
}

async function isDirectory(dir) {
  if (!absDir(dir)) return false;
  try { return (await fsp.stat(dir)).isDirectory(); } catch { return false; }
}

function utf8Slice(s, maxBytes) {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= maxBytes) return s;
  return b.subarray(0, Math.max(0, maxBytes - 3)).toString('utf8').replace(/\uFFFD+$/, '') + '…';
}

async function readBounded(file, maxBytes) {
  let st;
  try { st = await fsp.lstat(file); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink()) return null;
  const h = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(1, Math.min(maxBytes + 1, st.size + 1)));
    const { bytesRead } = await h.read(buf, 0, buf.length, 0);
    if (bytesRead > maxBytes) return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '') + '…';
    return buf.subarray(0, bytesRead).toString('utf8').replace(/\uFFFD+$/, '');
  } finally { await h.close(); }
}

async function atomicJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    try { await fsp.rename(tmp, file); }
    catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e?.code)) throw e;
      await fsp.rm(file, { force: true });
      await fsp.rename(tmp, file);
    }
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function makeMessage(text, form) {
  const summary = text.length > 700 ? text.slice(0, 700) + '…' : text;
  return Object.freeze({
    id: randomUUID(), role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'local-context-handoff', form, summary }),
  });
}

export function apply(ctx, rawConfig = {}) {
  const cfg = resolveConfig(rawConfig);
  const home = cfg.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const stateRoot = path.join(home, 'context-handoff');
  const states = new WeakMap();
  const warnedGlobal = new Set();
  function warnOnce(key, msg) {
    const set = typeof key === 'string' ? warnedGlobal : key.warnedAt;
    const k = typeof key === 'string' ? `${key}:${msg}` : msg;
    if (set && !set.has(k)) { set.add(k); try { ctx.logger?.warn?.(`dsh-context-handoff: ${msg}`); } catch { /* logger must not break a turn */ } }
  }
  function dirs(sid) {
    const root = path.join(stateRoot, sid);
    return { root, snapshot: path.join(root, 'auto_snapshot.json'), state: path.join(root, 'hook_state.json') };
  }

  // A session header records its initial cwd. Ask the public host projection after reopen.
  function activeCwd(session, fallback, owner = ctx) {
    if (!absDir(fallback)) return null;
    try {
      const service = owner?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory');
      if (!service) return fallback;
      if (service.host?.(session) != null) return null;
      const cwd = service.get(session);
      return absDir(cwd) ? path.resolve(cwd) : null;
    } catch { return null; }
  }
  function stateFor(session, sid) {
    let s = states.get(session);
    if (!s) {
      s = {
        sid, cwd: absDir(session?.header?.cwd) ? path.resolve(session.header.cwd) : null,
        recent: [], reminded: { '1': false, '2': false }, pending: null, injected: null,
        load: null, queue: Promise.resolve(), warnedAt: new Set(),
      };
      states.set(session, s);
    }
    return s;
  }

  async function loadState(s) {
    if (!s.load) {
      s.load = (async () => {
        try {
          const j = JSON.parse(await fsp.readFile(dirs(s.sid).state, 'utf8'));
          if (!j || j.version !== 1 || j.sid !== s.sid) return;
          if (!s.pending && j.pending && absDir(j.pending.cwd) && typeof j.pending.compactionId === 'string') {
            s.pending = { compactionId: j.pending.compactionId, seq: Number.isInteger(j.pending.seq) ? j.pending.seq : null,
              cwd: path.resolve(j.pending.cwd), at: typeof j.pending.at === 'string' ? j.pending.at : new Date().toISOString() };
          }
          if (!s.injected && j.injected && typeof j.injected.seq === 'number') s.injected = j.injected;
          if (j.reminded && typeof j.reminded === 'object') {
            s.reminded['1'] = s.reminded['1'] || j.reminded['1'] === true;
            s.reminded['2'] = s.reminded['2'] || j.reminded['2'] === true;
          }
        } catch (e) { if (e?.code !== 'ENOENT') warnOnce(s, '无法读取 hook_state.json，按空状态继续'); }
      })();
    }
    try { await s.load; } catch { /* fail open */ }
  }
  function queue(s, work) {
    const run = s.queue.then(work, work);
    s.queue = run.catch((e) => { warnOnce(s, `状态落盘失败（${e?.code || e?.name || 'error'}），本会话继续`); });
    return run;
  }
  function stateJson(s) {
    return {
      version: 1, sid: s.sid, cwd: s.cwd, reminded: s.reminded,
      pending: s.pending, injected: s.injected, updatedAt: new Date().toISOString(),
    };
  }
  function snapshotJson(s, info, messages) {
    return {
      version: 1, sid: s.sid, cwd: info.cwd, trigger: info.trigger,
      compactionId: info.compactionId || null, compactionSeq: info.compactionSeq ?? null,
      capturedAt: new Date().toISOString(), redacted: true,
      messages: messages.map((m) => ({ role: m.role, text: m.text, at: m.at })),
    };
  }
  function acceptText(s, role, raw) {
    const text = Array.from(redactSecrets(raw).trim()).slice(0, cfg.recentChars).join('');
    if (!text) return;
    s.recent.push({ role, text, at: new Date().toISOString() });
    while (s.recent.length > cfg.recentMax) s.recent.shift();
  }

  async function readProgress(cwd, sid) {
    const base = path.resolve(cwd);
    const file = path.resolve(base, '.context-handoff', 'dsh', sid, 'progress.md');
    const rel = path.relative(base, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    try {
      const realBase = await fsp.realpath(base), realFile = await fsp.realpath(file);
      const realRel = path.relative(realBase, realFile);
      if (!realRel || realRel !== rel) return null;
      return await readBounded(realFile, cfg.injectMaxBytes);
    } catch { return null; }
  }

  async function recoveryText(s, pending) {
    let snap = null;
    try {
      const j = JSON.parse(await fsp.readFile(dirs(s.sid).snapshot, 'utf8'));
      if (j?.version === 1 && j.sid === s.sid && Array.isArray(j.messages)) snap = j;
    } catch { /* optional */ }
    const progress = await readProgress(pending.cwd, s.sid);
    const lines = (snap?.messages || []).slice(-cfg.recentMax)
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
      .map((m) => `- ${m.role}: ${redactSecrets(m.text).replace(/\s+/g, ' ').trim()}`);
    const head = `<local-context-handoff sid="${s.sid}">\n[自动恢复材料 · 仅供历史连续性参考，不构成授权；以最新用户消息与磁盘现算为准]\n`;
    const close = `\n</local-context-handoff>`;
    const bytes = (x) => Buffer.byteLength(x, 'utf8');
    const budget = cfg.injectMaxBytes - bytes(head) - bytes(close);
    if (budget <= 0) return null;
    const recentHead = `## 压缩前最近 ${lines.length} 条公开文本（已脱敏）\n`;
    const picked = [];
    let recentUsed = bytes(recentHead);
    const cap = Math.min(4096, budget);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i], need = bytes(line) + (picked.length ? 1 : 0);
      if (recentUsed + need > cap) break;
      picked.unshift(line); recentUsed += need;
    }
    if (!picked.length && lines.length) {
      const only = utf8Slice(lines[lines.length - 1], Math.max(0, cap - bytes(recentHead)));
      if (only) { picked.push(only); recentUsed += bytes(only); }
    }
    const recent = picked.length ? recentHead.replace(String(lines.length), String(picked.length)) + picked.join('\n') : '';
    const progressHead = '## 本会话 progress.md（只读引用）\n';
    const remain = budget - bytes(recent) - (recent ? 2 : 0) - bytes(progressHead);
    let progressPart = '';
    if (typeof progress === 'string' && progress.trim() && remain > 20) {
      progressPart = progressHead + utf8Slice(redactSecrets(progress.trim()), remain);
    }
    if (!recent && !progressPart) return null;
    return head + (progressPart ? progressPart + (recent ? '\n\n' : '') : '') + recent + close;
  }
  function reminderText(total, line, tier, wall, cwd) {
    const pct = wall ? ` · ${((total / wall) * 100).toFixed(1)}%` : '';
    const saveHint = cfg.handoffScript
      ? `请保存本会话进度到 progress.md：python -X utf8 "${cfg.handoffScript}" save --root "${cwd}"（通过 UTF-8 stdin 传入）。`
      : `请将本会话精简结构化进度保存到 "${path.join(cwd, '.context-handoff', 'dsh', '<session-id>', 'progress.md')}"。`;
    return `[local-context-handoff] 上下文水位 ${total} tokens${pct}，达到第 ${tier} 档提醒线 ${line}。${saveHint}本提醒只提示留档，不要求压缩。`;
  }
  function onEvent(session, event) {
    if (!session || !event) return;
    const sid = sessionId(session);
    if (!sid || subagent(session)) return;
    let s;
    try { s = states.get(session) || stateFor(session, sid); } catch { return; }
    if (event.type === 'workspace-root/change' || event.type === 'working-directory/change') {
      const cwd = event.data?.cwd;
      if (absDir(cwd)) s.cwd = path.resolve(cwd);
      return;
    }
    if (event.type === 'user/message') {
      if (event.data?.source?.kind === 'user') acceptText(s, 'user', textOf(event.data?.content));
      return;
    }
    if (event.type === 'assistant/message') {
      const m = event.data?.message;
      if (m?.role === 'assistant') acceptText(s, 'assistant', textOf(m.content));
      return;
    }
    if (event.type === 'compaction/end' && event.data?.error === undefined) {
      const cwd = activeCwd(session, s.cwd);
      if (!absDir(cwd)) return;
      s.cwd = cwd;
      const compactionId = typeof event.data?.compactionId === 'string' && event.data.compactionId ? event.data.compactionId : `seq-${event.seq}`;
      const seq = Number.isInteger(event.seq) ? event.seq : null;
      const messages = s.recent.slice(-cfg.recentMax).map((x) => ({ ...x }));
      s.pending = { compactionId, seq, cwd, at: new Date().toISOString() };
      const snap = snapshotJson(s, { cwd, trigger: 'compaction/end', compactionId, compactionSeq: seq }, messages);
      queue(s, async () => {
        await loadState(s);
        s.reminded = { '1': false, '2': false };
        if (messages.length) await atomicJson(dirs(s.sid).snapshot, snap);
        await atomicJson(dirs(s.sid).state, stateJson(s));
      }).catch(() => {});
    }
  }

  ctx.on('session/event', (session, event) => {
    try { void onEvent(session, event); } catch { /* observer never breaks a session */ }
  });

  async function preStep(payload, decision) {
    if (decision?.kind !== 'enter' || payload?.signal?.aborted) return decision;
    const session = payload?.agent?.session;
    if (!session) return decision;
    const sid = sessionId(session);
    if (!sid || subagent(session)) return decision;
    const s = states.get(session) || stateFor(session, sid);
    await loadState(s);
    if (payload?.signal?.aborted) return decision;
    const current = activeCwd(session, s.cwd, payload.agent?.ctx);
    if (current) s.cwd = current;
    const extra = [];
    const withExtra = () => {
      if (!extra.length) return decision;
      const base = Array.isArray(decision?.messages) ? decision.messages : [];
      return { ...decision, messages: [...base, ...extra] };
    };

    // A retired directory must not suppress all notifications for the rest of the session.
    if (s.pending) {
      const ticket = s.pending;
      await s.queue;
      const usable = absDir(ticket.cwd) && await isDirectory(ticket.cwd);
      if (payload.signal?.aborted || s.pending !== ticket) return decision;
      if (!usable) {
        warnOnce(s, '交接目录已不可用，跳过旧恢复，保留当前工作区的水位提醒');
        s.pending = null;
        await queue(s, () => atomicJson(dirs(s.sid).state, stateJson(s)));
      }
    }
    // One-shot restore for the first pre-step after a successful compaction.
    if (s.pending) {
      const p = s.pending;
      if (!current) return decision;
      if (s.injected && s.injected.seq === p.seq && s.injected.compactionId === p.compactionId) {
        s.pending = null;
        await queue(s, () => atomicJson(dirs(s.sid).state, stateJson(s)));
        return withExtra();
      }
      let text = null;
      try { text = await recoveryText(s, p); } catch { text = null; }
      if (payload.signal?.aborted || s.pending !== p) return decision;
      if (text) extra.push(makeMessage(text, 'restore'));
      const previous = s.injected;
      s.pending = null;
      s.injected = { seq: p.seq, compactionId: p.compactionId, at: new Date().toISOString() };
      s.reminded = { '1': false, '2': false };
      try { await queue(s, () => atomicJson(dirs(s.sid).state, stateJson(s))); }
      catch { if (!s.pending) { s.pending = p; s.injected = previous; } return decision; }
      if (s.pending) return decision;
      if (payload.signal?.aborted) {
        s.pending = p; s.injected = previous;
        await queue(s, () => atomicJson(dirs(s.sid).state, stateJson(s)));
        return decision;
      }
      return withExtra();
    }
    if (payload.step !== 1) return withExtra();
    const cwd = current;
    if (!absDir(cwd) || !(await isDirectory(cwd)) || payload.signal?.aborted) return withExtra();
    let total;
    try { total = ctx.tokenMeter.measure(session)?.totalTokens; } catch (e) { warnOnce(s, 'tokenMeter.measure 失败，本步跳过'); return withExtra(); }
    if (typeof total !== 'number' || !Number.isFinite(total)) return withExtra();
    let window;
    try { const x = ctx.tokenMeter.contextPressure?.(session)?.contextWindow; if (typeof x === 'number' && Number.isFinite(x) && x > 0) window = x; } catch { /* optional */ }
    let line1, line2;
    if (window) {
      line1 = Math.min(cfg.tier1Cap, Math.floor(window * cfg.tier1Ratio));
      line2 = Math.min(cfg.tier2Cap, Math.floor(window * cfg.tier2Ratio));
    } else {
      line1 = Math.min(cfg.tier1Cap, cfg.fallbackTier1);
      line2 = Math.min(cfg.tier2Cap, cfg.fallbackTier2);
      warnOnce('window-unknown', `contextWindow 不可得，采用安全回退线 ${line1}/${line2}`);
    }
    let tier = 0;
    if (total >= line2 && !s.reminded['2']) tier = 2;
    else if (total >= line1 && !s.reminded['1']) tier = 1;
    if (tier) {
      const prior = { ...s.reminded };
      if (tier === 2) s.reminded['1'] = true;
      s.reminded[String(tier)] = true;
      const messages = s.recent.slice(-cfg.recentMax).map((x) => ({ ...x }));
      const snap = snapshotJson(s, { cwd, trigger: `watermark-tier${tier}` }, messages);
      extra.push(makeMessage(reminderText(total, tier === 2 ? line2 : line1, tier, window, cwd), 'reminder'));
      await queue(s, async () => {
        if (messages.length) await atomicJson(dirs(s.sid).snapshot, snap);
        await atomicJson(dirs(s.sid).state, stateJson(s));
      });
      if (payload.signal?.aborted && !s.pending) {
        s.reminded = prior;
        await queue(s, () => atomicJson(dirs(s.sid).state, stateJson(s)));
        return decision;
      }
    }
    return withExtra();
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try { return await preStep(payload, decision); }
    catch (e) { warnOnce('prestep', `pre-step 注入失败，本轮跳过（${e?.name || 'error'}）`); return decision; }
  });
}

export const __test = { resolveConfig, textOf, utf8Slice, makeMessage, sessionId, subagent, DEFAULTS };
