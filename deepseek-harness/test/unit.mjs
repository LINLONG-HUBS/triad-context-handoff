import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as plugin from '../index.js';

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
async function waitForPending(home, sid, compactionId, timeoutMs = 2000) {
  const file = path.join(home, 'context-handoff', sid, 'hook_state.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const hs = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (hs?.pending?.compactionId === compactionId) return;
    } catch { /* retry until flushed */ }
    await wait(25);
  }
}
const decisions = () => ({ kind: 'enter', messages: [] });
const session = (id, cwd, origin = 'main') => ({ id, header: { id, cwd, origin } });
const injected = (r) => (r?.messages || []).slice(-1)[0];
const textOf = (m) => m?.content?.map((b) => b.text).join('') || '';

function runtime(home, cfg = {}, { omitDefaultScript = false } = {}) {
  const listeners = new Map();
  const totals = new Map();
  const windows = new Map();
  const warnings = [];
  const used = new Set();
  const workingDirs = new Map();
  const remoteHosts = new Map();
  const workingDirectory = {
    get(s) { return workingDirs.get(s.id) ?? s.header?.cwd; },
    host(s) { return remoteHosts.get(s.id) ?? null; },
  };
  let throwMeasure = false;
  let throwPressure = false;
  const tokenMeter = {
    measure(s) {
      if (throwMeasure) throw new Error('test meter failure');
      return { totalTokens: totals.get(s.id) ?? 0 };
    },
    contextPressure(s) {
      if (throwPressure) throw new Error('test pressure failure');
      return { contextWindow: windows.get(s.id) ?? 1_000_000 };
    },
  };
  const raw = {
    tokenMeter,
    get(name) { return name === 'workingDirectory' && (workingDirs.size || remoteHosts.size) ? workingDirectory : undefined; },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    on(name, fn) { (listeners.get(name) || listeners.set(name, []).get(name)).push(fn); },
  };
  const ctx = new Proxy(raw, { get(t, k) { used.add(String(k)); return t[k]; } });
  const finalCfg = omitDefaultScript ? { dshHome: home, ...cfg } : { dshHome: home, handoffScript: 'D:\\lab\\handoff.py', ...cfg };
  plugin.apply(ctx, finalCfg);
  return {
    warnings, used, totals, windows, workingDirs, remoteHosts,
    setThrow(v) { throwMeasure = v; },
    setPressureThrow(v) { throwPressure = v; },
    async emit(s, type, data = {}, seq = 1) { for (const fn of listeners.get('session/event') || []) fn(s, { type, seq, data }); await wait(); },
    async pre(s, step = 1, decision = decisions(), signal = new AbortController().signal) {
      for (const fn of listeners.get('agent/pre-step') || []) {
        return await fn({ agent: { session: s }, step, turn: 1, signal }, async () => decision);
      }
      throw new Error('no pre-step listener');
    },
  };
}

test('public exports only; no hardcoded default handoffScript; no tools/commands/compaction services touched', () => {
  assert.equal(plugin.name, '@local/dsh-context-handoff');
  assert.deepEqual(plugin.inject, ['tokenMeter']);
  assert.deepEqual(Object.keys(plugin).sort(), ['__test', 'apply', 'inject', 'name', 'redactSecrets']);
  assert.equal(plugin.__test.DEFAULTS.handoffScript, '');
});

test('A/B same cwd isolate; C different cwd; restore is once and survives restart', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-unit-'));
  const wsAB = path.join(root, 'wsAB'), wsC = path.join(root, 'wsC');
  await fsp.mkdir(wsAB, { recursive: true }); await fsp.mkdir(wsC, { recursive: true });
  const A = session('session-aaa', wsAB), B = session('session-bbb', wsAB), C = session('session-ccc', wsC);
  for (const [s, marker] of [[A, 'ALPHA_HANDOFF_ONLY'], [B, 'BETA_HANDOFF_ONLY'], [C, 'GAMMA_HANDOFF_ONLY']]) {
    const p = path.join(s.header.cwd, '.context-handoff', 'dsh', s.id, 'progress.md');
    await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, marker, 'utf8');
  }
  const rt = runtime(root);
  const u = (s, t) => rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: t }] });
  const a = (s, t) => rt.emit(s, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: t }, { type: 'reasoning', text: 'PRIVATE_REASONING' }] } });
  await u(A, 'A1 text'); await a(A, 'A1 reply'); await u(B, 'B1 text'); await a(B, 'B1 reply');
  await u(A, 'A2 sk-ABCDEFGH12345'); await a(A, 'A2 reply'); await u(B, 'B2 text'); await a(B, 'B2 reply');
  assert.equal((await rt.pre(A)).messages.length, 0);
  await rt.emit(A, 'compaction/end', { compactionId: 'ca', turn: 1 }, 40);
  const snapA = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', A.id, 'auto_snapshot.json'), 'utf8'));
  assert.ok(snapA.messages.some((m) => m.text.includes('A1 text')));
  assert.ok(!JSON.stringify(snapA).includes('B1 text'));
  assert.ok(!JSON.stringify(snapA).includes('PRIVATE_REASONING'));
  assert.ok(!JSON.stringify(snapA).includes('sk-ABCDEFGH12345'));
  const rA = await rt.pre(A);
  assert.equal(rA.messages.length, 1);
  const mA = textOf(injected(rA));
  assert.ok(mA.includes('ALPHA_HANDOFF_ONLY') && mA.includes('A1 text') && !mA.includes('B1 text') && !mA.includes('BETA_HANDOFF_ONLY'));
  assert.ok(mA.includes('若旧记录与当前请求冲突，一律以当前请求为准'));
  assert.equal(injected(rA).source.kind, 'local-context-handoff');
  assert.ok(Object.isFrozen(injected(rA)) && Object.isFrozen(injected(rA).content[0]));
  assert.equal((await rt.pre(A)).messages.length, 0);
  await rt.emit(B, 'compaction/end', { compactionId: 'cb', turn: 1 }, 80);
  const rB = await rt.pre(B);
  assert.ok(textOf(injected(rB)).includes('BETA_HANDOFF_ONLY') && textOf(injected(rB)).includes('B1 text'));
  assert.ok(!textOf(injected(rB)).includes('ALPHA_HANDOFF_ONLY') && !textOf(injected(rB)).includes('A1 text'));
  // C had compacted before a simulated process restart: pending on disk restores exactly once.
  await u(C, 'C1 text in different cwd'); await a(C, 'C1 reply'); await rt.emit(C, 'compaction/end', { compactionId: 'cc', turn: 1 }, 120);
  const rt2 = runtime(root); const C2 = session('session-ccc', wsC);
  const rC = await rt2.pre(C2);
  assert.ok(textOf(injected(rC)).includes('GAMMA_HANDOFF_ONLY') && textOf(injected(rC)).includes('C1 text'));
  assert.ok(!textOf(injected(rC)).includes('A1 text') && !textOf(injected(rC)).includes('B1 text'));
  assert.equal((await rt2.pre(C2)).messages.length, 0);
  // B was already injected before restart: no duplicate.
  const rt3 = runtime(root); const rB2 = await rt3.pre(session('session-bbb', wsAB));
  assert.equal(rB2.messages.length, 0);
  await fsp.rm(root, { recursive: true, force: true });
});

test('missing id, missing cwd, and subagent silently skip', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-unit-'));
  const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const rt = runtime(root);
  const bad = [
    { id: '../escape', header: { cwd: ws, origin: 'main' } },
    { id: 'session-nocwd', header: { origin: 'main' } },
    { id: 'session-sub', header: { cwd: ws, origin: 'subagent' } },
  ];
  for (const s of bad) {
    await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'must not be saved' }] });
    await rt.emit(s, 'compaction/end', { compactionId: 'x' }, 10);
    const d = decisions(); assert.equal(await rt.pre(s, 1, d), d);
  }
  assert.equal(await fsp.readdir(path.join(root, 'context-handoff')).catch(() => 'none'), 'none');
  await fsp.rm(root, { recursive: true, force: true });
});

test('watermark thresholds fire once per tier; snapshot redacts secrets; progress is only read', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-unit-'));
  const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const W = session('session-water', ws);
  const progress = path.join(ws, '.context-handoff', 'dsh', W.id, 'progress.md');
  await fsp.mkdir(path.dirname(progress), { recursive: true }); await fsp.writeFile(progress, 'ORIGINAL_PROGRESS', 'utf8');
  const rt = runtime(root); rt.windows.set(W.id, 1_000_000);
  await rt.emit(W, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'secret DEEPSEEK_API_KEY=abc123 Authorization: Bearer topsecret value' }] });
  await rt.emit(W, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'answer visible sk-SECRETVALUE12345 ok' }] } });
  const snapPath = path.join(root, 'context-handoff', W.id, 'auto_snapshot.json');
  rt.totals.set(W.id, 100000); assert.equal((await rt.pre(W)).messages.length, 0);
  await assert.rejects(fsp.stat(snapPath));
  rt.totals.set(W.id, 300000); const one = await rt.pre(W);
  assert.equal(one.messages.length, 1); assert.equal(injected(one).source.form, 'reminder');
  assert.ok(textOf(injected(one)).includes('提醒线 300000'));
  const rawSnap = await fsp.readFile(snapPath, 'utf8'); const snap = JSON.parse(rawSnap);
  assert.equal(snap.trigger, 'watermark-tier1'); assert.equal(snap.messages.length, 2);
  assert.ok(!rawSnap.includes('DEEPSEEK_API_KEY=abc123') && !rawSnap.includes('Bearer topsecret') && !rawSnap.includes('sk-SECRETVALUE12345'));
  assert.ok(rawSnap.includes('[REDACTED]'));
  assert.equal(await fsp.readFile(progress, 'utf8'), 'ORIGINAL_PROGRESS');
  rt.totals.set(W.id, 350000); assert.equal((await rt.pre(W)).messages.length, 0);
  rt.totals.set(W.id, 500000); const two = await rt.pre(W); assert.equal(two.messages.length, 1);
  assert.ok(textOf(injected(two)).includes('提醒线 500000'));
  assert.equal(JSON.parse(await fsp.readFile(snapPath, 'utf8')).trigger, 'watermark-tier2');
  rt.totals.set(W.id, 600000); assert.equal((await rt.pre(W)).messages.length, 0);
  rt.warnings.length = 0; rt.setPressureThrow(true);
  const wn = session('session-windowless', ws); rt.totals.set(wn.id, 300000);
  const fb = await rt.pre(wn); assert.equal(fb.messages.length, 1); assert.ok(rt.warnings.some((w) => w.includes('回退线 180000/300000')));
  assert.equal(await fsp.readFile(progress, 'utf8'), 'ORIGINAL_PROGRESS');
  await fsp.rm(root, { recursive: true, force: true });
});

test('plugin errors cannot break the turn; only public ctx services touched', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-unit-'));
  const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const rt = runtime(root); const s = session('session-boom', ws);
  rt.setThrow(true); rt.totals.set(s.id, 500000);
  const d = decisions(); const got = await rt.pre(s, 1, d);
  assert.equal(got, d); assert.ok(rt.warnings.length > 0);
  for (const forbidden of ['tools', 'commands', 'compaction', 'webServer', 'slots', 'loader']) assert.ok(!rt.used.has(forbidden), forbidden);
  await fsp.rm(root, { recursive: true, force: true });
});

test('REDTEAM1: compaction+restore re-arms both watermark tiers', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const s = session('session-cycle', ws); const rt = runtime(root); rt.windows.set(s.id, 1_000_000);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'cycle pre' }] });
  rt.totals.set(s.id, 300000); assert.equal((await rt.pre(s)).messages.length, 1);
  rt.totals.set(s.id, 400000); assert.equal((await rt.pre(s)).messages.length, 0);
  await rt.emit(s, 'compaction/end', { compactionId: 'c1' }, 10);
  const hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.deepEqual(hs.reminded, { '1': false, '2': false });
  rt.totals.set(s.id, 300000); assert.equal(injected(await rt.pre(s)).source.form, 'restore');
  rt.totals.set(s.id, 300000); assert.equal(injected(await rt.pre(s)).source.form, 'reminder');
  rt.totals.set(s.id, 500000); assert.equal(injected(await rt.pre(s)).source.form, 'reminder');
  rt.totals.set(s.id, 600000); assert.equal((await rt.pre(s)).messages.length, 0);
  await fsp.rm(root, { recursive: true, force: true });
});

test('REDTEAM2: empty ring after restart never overwrites an existing snapshot', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const s = session('session-keep-snap', ws); const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'KEEP_OLD_SNAPSHOT' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'old' }, 5);
  const file = path.join(root, 'context-handoff', s.id, 'auto_snapshot.json');
  assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).messages.length, 1);
  const rt2 = runtime(root); const s2 = session('session-keep-snap', ws);
  await rt2.emit(s2, 'compaction/end', { compactionId: 'new-empty' }, 9);
  const j = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.equal(j.messages.length, 1); assert.equal(j.messages[0].text, 'KEEP_OLD_SNAPSHOT');
  await fsp.rm(root, { recursive: true, force: true });
});

test('REDTEAM3: reject and aborted decisions are returned untouched and keep pending', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const p = path.join(ws, '.context-handoff', 'dsh', 'session-enter-only', 'progress.md'); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'ENTER_ONLY_PROGRESS');
  const s = session('session-enter-only', ws); const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'pending must survive' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'cc' }, 20);
  const rej = { kind: 'reject', reason: 'test' }; assert.equal(await rt.pre(s, 1, rej), rej);
  const ac = new AbortController(); ac.abort(); const d = decisions(); assert.equal(await rt.pre(s, 1, d, ac.signal), d);
  const hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8')); assert.ok(hs.pending); assert.equal(hs.injected, null);
  const ok = await rt.pre(s); assert.ok(textOf(injected(ok)).includes('ENTER_ONLY_PROGRESS'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('REDTEAM4: junction .context-handoff cannot leak outside progress.md', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const ws = path.join(root, 'ws'), outside = path.join(root, 'outside'); await fsp.mkdir(ws);
  const s = session('session-junction', ws); const p = path.join(outside, '.context-handoff', 'dsh', s.id, 'progress.md'); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'OUTSIDE_LEAK');
  await fsp.symlink(path.join(outside, '.context-handoff'), path.join(ws, '.context-handoff'), 'junction');
  const rt = runtime(root); await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'safe recent' }] }); await rt.emit(s, 'compaction/end', { compactionId: 'cj' }, 7);
  const out = await rt.pre(s); assert.ok(out.messages.length); assert.ok(!textOf(injected(out)).includes('OUTSIDE_LEAK'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('REDTEAM5: huge multibyte progress keeps recent phrases and closing tag inside budget', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const s = session('session-big-progress', ws); const p = path.join(ws, '.context-handoff', 'dsh', s.id, 'progress.md'); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, '进度安全边界'.repeat(3000), 'utf8');
  const rt = runtime(root); await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'RECENT_PHRASE_MUST_SURVIVE' }] }); await rt.emit(s, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'ANSWER_COMPLETE_TOO' }] } }); await rt.emit(s, 'compaction/end', { compactionId: 'cbig' }, 8);
  const t = textOf(injected(await rt.pre(s))); assert.ok(t.includes('RECENT_PHRASE_MUST_SURVIVE') && t.includes('ANSWER_COMPLETE_TOO')); assert.ok(t.endsWith('</local-context-handoff>')); assert.ok(t.includes('<local-context-handoff sid="session-big-progress">')); assert.ok(Buffer.byteLength(t, 'utf8') <= 12288); assert.ok(!t.includes('\uFFFD'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('REDTEAM6-INVERTED: root mismatch skips restore, consumes compaction, preserves disk files, and does not resurrect after restart', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const old = path.join(root, 'old'), moved = path.join(root, 'moved');
  await fsp.mkdir(old); await fsp.mkdir(moved);
  await fsp.writeFile(path.join(old, 'AGENTS.md'), '# old\n', 'utf8');
  await fsp.writeFile(path.join(moved, 'AGENTS.md'), '# moved\n', 'utf8');
  const s = session('session-moved', old); const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'old project text' }] });
  await rt.emit(s, 'workspace-root/change', { cwd: moved });
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'after move text' }] });
  const p = path.join(moved, '.context-handoff', 'dsh', s.id, 'progress.md');
  await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'MOVED_CWD_PROGRESS_ONLY', 'utf8');
  await rt.emit(s, 'compaction/end', { compactionId: 'cmove' }, 30);
  await waitForPending(root, s.id, 'cmove');
  // Snapshot taken in moved must NOT contain old project's cleared ring text
  const snapFile = path.join(root, 'context-handoff', s.id, 'auto_snapshot.json');
  const snapRaw = await fsp.readFile(snapFile, 'utf8');
  assert.ok(!snapRaw.includes('old project text') && snapRaw.includes('after move text'));
  // Reopen session under old project root (moved still exists on disk!): MUST skip and preserve disk files
  const rt2 = runtime(root); const s2 = session('session-moved', old); const out = await rt2.pre(s2);
  assert.equal(out.messages.length, 0);
  assert.ok(rt2.warnings.some((w) => w.includes('不一致')));
  assert.equal(await fsp.readFile(p, 'utf8'), 'MOVED_CWD_PROGRESS_ONLY');
  assert.ok(await fsp.stat(snapFile));
  const hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.equal(hs.pending, null);
  assert.equal(hs.injected?.skipped, 'root-mismatch');
  // Switching back to moved after restart must NOT unexpectedly resurrect the already-skipped compaction
  const rt3 = runtime(root); const s3 = session('session-moved', moved);
  assert.equal((await rt3.pre(s3)).messages.length, 0);
  await fsp.rm(root, { recursive: true, force: true });
});

test('HARDEN: added secret formats redacted; recentChars counts characters not bytes', async () => {
  const raw = 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c key AIzaSyA1234567890abcdefghijklmnopqrs pem -----BEGIN PRIVATE KEY-----\\nQUJDREVG\\n-----END PRIVATE KEY----- tail';
  const red = plugin.redactSecrets(raw); assert.ok(!red.includes('eyJhbGci') && !red.includes('AIzaSyA') && !red.includes('QUJDREVG')); assert.ok(red.includes('[REDACTED]'));
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws); const s = session('session-chars', ws); const rt = runtime(root, { recentChars: 5 }); rt.windows.set(s.id, 1_000_000); rt.totals.set(s.id, 300000);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '😀😀😀😀😀😀😀' }] }); await rt.pre(s);
  const snap = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'auto_snapshot.json'), 'utf8')); assert.equal(Array.from(snap.messages[0].text).length, 5);
  await fsp.rm(root, { recursive: true, force: true });
});

test('ROUND4-ROOT: public workingDirectory projection survives restart; remote workspace is skipped', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-r4-')); const wa = path.join(root, 'root-a'), wb = path.join(root, 'root-b');
  await fsp.mkdir(wa); await fsp.mkdir(wb); const s = session('session-root-projection', wa);
  for (const [dir, marker] of [[wa, 'OLDER_NOTE'], [wb, 'ACTIVE_NOTE']]) {
    const p = path.join(dir, '.context-handoff', 'dsh', s.id, 'progress.md'); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, marker, 'utf8');
  }
  const rt = runtime(root); rt.workingDirs.set(s.id, wb); rt.windows.set(s.id, 1_000_000);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'ROOT_SWITCH_HISTORY' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-root-first' }, 50);
  const first = textOf(injected(await rt.pre(s)));
  assert.ok(first.includes('ACTIVE_NOTE') && first.includes('ROOT_SWITCH_HISTORY') && !first.includes('OLDER_NOTE'));
  const rt2 = runtime(root); const s2 = session('session-root-projection', wa); rt2.workingDirs.set(s2.id, wb); rt2.windows.set(s2.id, 1_000_000); rt2.totals.set(s2.id, 300000);
  await rt2.emit(s2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'AFTER_RESTART_USER' }] });
  const rem = await rt2.pre(s2); assert.equal(injected(rem)?.source?.form, 'reminder');
  const remText = textOf(injected(rem)); assert.ok(remText.includes(`--root "${await fsp.realpath(wb)}"`)); assert.ok(!remText.includes(`--root "${await fsp.realpath(wa)}"`));
  await rt2.emit(s2, 'compaction/end', { compactionId: 'c-root-second' }, 60);
  const next = textOf(injected(await rt2.pre(s2)));
  assert.ok(next.includes('ACTIVE_NOTE') && next.includes('AFTER_RESTART_USER') && !next.includes('OLDER_NOTE'));
  const snap = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s2.id, 'auto_snapshot.json'), 'utf8'));
  assert.equal(snap.cwd, await fsp.realpath(wb)); assert.equal(snap.compactionId, 'c-root-second');
  const remote = runtime(root); const sr = session('session-remote-root', wa); remote.workingDirs.set(sr.id, wa); remote.remoteHosts.set(sr.id, 'remote-host'); remote.totals.set(sr.id, 500000);
  await remote.emit(sr, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'REMOTE_SHOULD_NOT_SNAPSHOT' }] });
  await remote.emit(sr, 'compaction/end', { compactionId: 'c-remote' }, 70);
  assert.equal((await remote.pre(sr)).messages.length, 0);
  await assert.rejects(fsp.stat(path.join(root, 'context-handoff', sr.id)));
  await fsp.rm(root, { recursive: true, force: true });
});

test('ROUND4-STALE: retired pending directory does not silence later thresholds', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-r4-')); const stale = path.join(root, 'retiring'), live = path.join(root, 'live');
  await fsp.mkdir(stale); await fsp.mkdir(live); const s = session('session-retired-root', stale); const rt = runtime(root); rt.windows.set(s.id, 1_000_000);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'recoverable old text' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-stale' }, 35);
  await fsp.rename(stale, stale + '-renamed'); rt.workingDirs.set(s.id, live); await rt.emit(s, 'workspace-root/change', { cwd: live });
  const forms = [];
  for (const n of [1, 300001, 500001]) {
    rt.totals.set(s.id, n); const m = injected(await rt.pre(s)); forms.push(m?.source?.form ?? 'none');
    if (n === 300001 && m) assert.ok(textOf(m).includes('提醒线 300000'));
    if (n === 500001 && m) assert.ok(textOf(m).includes('提醒线 500000'));
  }
  assert.deepEqual(forms, ['none', 'reminder', 'reminder']);
  assert.ok(rt.warnings.some((w) => w.includes('交接目录已不可用')));
  const hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.equal(hs.pending, null); assert.equal(hs.injected, null);
  await fsp.rm(root, { recursive: true, force: true });
});

test('ROUND4-CANCEL: cancellation during pending I/O retains the restore package', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-r4-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const s = session('session-cancel-io', ws); const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANCEL_PENDING_KEEP' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-cancel-mid' }, 45);
  const ac = new AbortController(); const turn = rt.pre(s, 1, decisions(), ac.signal); setImmediate(() => ac.abort());
  const cancelled = await turn; assert.equal(cancelled.messages.length, 0);
  let hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.ok(hs.pending); assert.equal(hs.injected, null);
  const next = await rt.pre(s); assert.equal(injected(next)?.source?.form, 'restore'); assert.ok(textOf(injected(next)).includes('CANCEL_PENDING_KEEP'));
  hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.equal(hs.pending, null); assert.equal(hs.injected.seq, 45);
  await fsp.rm(root, { recursive: true, force: true });
});

test('ROUND4-SECRET: quoted JSON api_key and password are redacted in snapshot and restore', async () => {
  const fake = 'FAKE_EXAMPLE_114'; const raw = JSON.stringify({ api_key: fake, password: fake, note: 'keep this' });
  const escaped = JSON.stringify({ secret: 'quoted "' + fake + '"' });
  for (const sample of [raw, escaped, `{'api_key': '${fake}'}`]) assert.ok(!plugin.redactSecrets(sample).includes(fake), sample);
  assert.ok(plugin.redactSecrets(raw).includes('[REDACTED]'));
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-r4-')); const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const s = session('session-quoted-json', ws); const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: raw }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-json' }, 51);
  const out = await rt.pre(s); assert.ok(out.messages.length); assert.ok(!textOf(injected(out)).includes(fake)); assert.ok(textOf(injected(out)).includes('[REDACTED]'));
  const snap = await fsp.readFile(path.join(root, 'context-handoff', s.id, 'auto_snapshot.json'), 'utf8');
  assert.ok(!snap.includes(fake)); assert.ok(snap.includes('[REDACTED]'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('ROUND4-REALPATH: an in-workspace junction alias is rejected by exact realRel check', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-r4-')); const ws = path.join(root, 'ws'), inner = path.join(ws, 'inner');
  await fsp.mkdir(inner, { recursive: true }); const s = session('session-inner-alias', ws);
  const p = path.join(inner, 'dsh', s.id, 'progress.md'); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'IN_WORKSPACE_ALIAS_LEAK', 'utf8');
  await fsp.symlink(inner, path.join(ws, '.context-handoff'), 'junction');
  const rt = runtime(root); await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'safe recent text' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-alias' }, 52);
  const out = await rt.pre(s); assert.ok(out.messages.length); const txt = textOf(injected(out));
  assert.ok(txt.includes('safe recent text')); assert.ok(!txt.includes('IN_WORKSPACE_ALIAS_LEAK'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('SCOPE-DYNAMIC: omitted handoffScript resolves dynamically from canonical root, normalizes subdirs, isolates nested subprojects, and fails open on unrelated projects', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-scope-'));
  const proj = path.join(root, 'projA');
  const subdir = path.join(proj, 'work', 'sub');
  const nestedSub = path.join(proj, 'nested-subproj');
  const unrelated = path.join(root, 'other-proj');
  await fsp.mkdir(subdir, { recursive: true });
  await fsp.mkdir(nestedSub, { recursive: true });
  await fsp.mkdir(unrelated, { recursive: true });
  await fsp.writeFile(path.join(proj, 'AGENTS.md'), '# projA\n', 'utf8');
  await fsp.mkdir(path.join(nestedSub, '.git'), { recursive: true });
  await fsp.writeFile(path.join(unrelated, 'AGENTS.md'), '# other\n', 'utf8');

  const scriptFile = path.join(proj, '共享技能', 'context-handoff', 'scripts', 'handoff.py');
  await fsp.mkdir(path.dirname(scriptFile), { recursive: true });
  await fsp.writeFile(scriptFile, '# fake handoff script\n', 'utf8');

  const realProj = await fsp.realpath(proj);
  const realScript = await fsp.realpath(scriptFile);
  const s = session('session-sub', subdir);
  const prog = path.join(proj, '.context-handoff', 'dsh', s.id, 'progress.md');
  await fsp.mkdir(path.dirname(prog), { recursive: true });
  await fsp.writeFile(prog, 'CANONICAL_ROOT_PROGRESS', 'utf8');

  // Omit handoffScript completely!
  const rt = runtime(root, {}, { omitDefaultScript: true });
  rt.windows.set(s.id, 1_000_000);
  rt.totals.set(s.id, 300000);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'SUBDIR_TURN_1' }] });
  const rem = await rt.pre(s);
  assert.equal(injected(rem)?.source?.form, 'reminder');
  const remTxt = textOf(injected(rem));
  assert.ok(remTxt.includes(`"${realScript}"`), remTxt);
  assert.ok(remTxt.includes(`--root "${realProj}"`), remTxt);

  // Compaction from subdir restores root progress when opened from root or subdir
  await rt.emit(s, 'compaction/end', { compactionId: 'c-sub' }, 71);
  await waitForPending(root, s.id, 'c-sub');
  const rtSub = runtime(root, {}, { omitDefaultScript: true });
  const res = await rtSub.pre(session(s.id, proj));
  assert.ok(textOf(injected(res)).includes('CANONICAL_ROOT_PROGRESS') && textOf(injected(res)).includes('SUBDIR_TURN_1'));

  // Independent nested subproject has no script -> silently skipped (zero leak from parent proj)
  const sn = session('session-nested', nestedSub);
  rt.windows.set(sn.id, 1_000_000); rt.totals.set(sn.id, 500000);
  assert.equal((await rt.pre(sn)).messages.length, 0);

  // Unrelated project without handoff script -> silently skipped (no reminder, no restore, no fallback)
  const su = session('session-unrelated', unrelated);
  rt.windows.set(su.id, 1_000_000); rt.totals.set(su.id, 500000);
  await rt.emit(su, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'UNRELATED_TEXT' }] });
  assert.equal((await rt.pre(su)).messages.length, 0);
  await rt.emit(su, 'compaction/end', { compactionId: 'c-unrel' }, 72);
  assert.equal((await rt.pre(su)).messages.length, 0);
  await assert.rejects(fsp.stat(path.join(root, 'context-handoff', su.id, 'auto_snapshot.json')));
  await fsp.rm(root, { recursive: true, force: true });
});

test('SCOPE-SNAPSHOT-MISMATCH: snapshot.cwd mismatch is excluded even when pending.cwd matches currentRoot', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-snap-'));
  const wsA = path.join(root, 'wsA'), wsB = path.join(root, 'wsB');
  await fsp.mkdir(wsA); await fsp.mkdir(wsB);
  const s = session('session-snap-mismatch', wsA);
  const p = path.join(wsA, '.context-handoff', 'dsh', s.id, 'progress.md');
  await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'WSA_ONLY_NOTE', 'utf8');
  const rt = runtime(root);
  await rt.emit(s, 'compaction/end', { compactionId: 'c-sm' }, 81);
  // Simulate a stale/foreign snapshot.cwd belonging to wsB
  const snapFile = path.join(root, 'context-handoff', s.id, 'auto_snapshot.json');
  await fsp.writeFile(snapFile, JSON.stringify({
    version: 1, sid: s.id, cwd: wsB, trigger: 'compaction/end',
    messages: [{ role: 'user', text: 'FOREIGN_WSB_LEAK', at: new Date().toISOString() }],
  }), 'utf8');
  const out = await rt.pre(s);
  const txt = textOf(injected(out));
  assert.ok(txt.includes('WSA_ONLY_NOTE'));
  assert.ok(!txt.includes('FOREIGN_WSB_LEAK'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('SCOPE-SKIP-ONCE: skip_once marker skips restore once while preserving progress.md and auto_snapshot.json', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-skip-'));
  const ws = path.join(root, 'ws'); await fsp.mkdir(ws);
  const s = session('session-skip-once', ws);
  const prog = path.join(ws, '.context-handoff', 'dsh', s.id, 'progress.md');
  await fsp.mkdir(path.dirname(prog), { recursive: true });
  await fsp.writeFile(prog, 'PRESERVE_THIS_PROGRESS', 'utf8');
  const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'PRESERVE_THIS_SNAP' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-skip-1' }, 90);
  const marker = path.join(ws, '.context-handoff', 'dsh', s.id, 'skip_once');
  await fsp.writeFile(marker, '1\n', 'utf8');
  const skipped = await rt.pre(s);
  assert.equal(skipped.messages.length, 0);
  await assert.rejects(fsp.stat(marker)); // consumed
  assert.equal(await fsp.readFile(prog, 'utf8'), 'PRESERVE_THIS_PROGRESS');
  const snapFile = path.join(root, 'context-handoff', s.id, 'auto_snapshot.json');
  assert.ok((await fsp.readFile(snapFile, 'utf8')).includes('PRESERVE_THIS_SNAP'));
  const hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.equal(hs.injected?.skipped, 'skip-once');
  // Subsequent compaction without marker restores normally
  await rt.emit(s, 'compaction/end', { compactionId: 'c-skip-2' }, 95);
  const next = await rt.pre(s);
  assert.ok(textOf(injected(next)).includes('PRESERVE_THIS_PROGRESS') && textOf(injected(next)).includes('PRESERVE_THIS_SNAP'));
  await fsp.rm(root, { recursive: true, force: true });
});

test('SCOPE-SKIP-ONCE-CFG-AND-ENV: cfg.skipOnce=true and DSH_HANDOFF_SKIP_ONCE=1 each skip strictly once per session and then restore normally', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-skip-ce-'));
  const ws = path.join(root, 'ws'); await fsp.mkdir(ws);

  // 1. cfg.skipOnce: true -> first compaction skipped, second compaction (even across restart) restores!
  const sCfg = session('session-skip-cfg', ws);
  const pCfg = path.join(ws, '.context-handoff', 'dsh', sCfg.id, 'progress.md');
  await fsp.mkdir(path.dirname(pCfg), { recursive: true });
  await fsp.writeFile(pCfg, 'CFG_PRESERVED_PROGRESS', 'utf8');
  const rtCfg = runtime(root, { skipOnce: true });
  await rtCfg.emit(sCfg, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'CFG_SNAP_TEXT' }] });
  await rtCfg.emit(sCfg, 'compaction/end', { compactionId: 'c-cfg-1' }, 101);
  assert.equal((await rtCfg.pre(sCfg)).messages.length, 0);
  assert.equal(await fsp.readFile(pCfg, 'utf8'), 'CFG_PRESERVED_PROGRESS');
  let hsCfg = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', sCfg.id, 'hook_state.json'), 'utf8'));
  assert.equal(hsCfg.injected?.skipped, 'skip-once');
  assert.equal(hsCfg.skipConsumed?.cfg, true);
  // Second compaction under same cfg.skipOnce: true must restore normally
  await rtCfg.emit(sCfg, 'compaction/end', { compactionId: 'c-cfg-2' }, 102);
  const resCfg2 = await rtCfg.pre(sCfg);
  assert.equal(resCfg2.messages.length, 1);
  assert.ok(textOf(injected(resCfg2)).includes('CFG_PRESERVED_PROGRESS') && textOf(injected(resCfg2)).includes('CFG_SNAP_TEXT'));
  // Even after simulated restart with cfg.skipOnce: true still set, a third compaction restores normally
  const rtCfg2 = runtime(root, { skipOnce: true });
  const sCfg2 = session('session-skip-cfg', ws);
  await rtCfg2.emit(sCfg2, 'compaction/end', { compactionId: 'c-cfg-3' }, 103);
  const resCfg3 = await rtCfg2.pre(sCfg2);
  assert.equal(resCfg3.messages.length, 1);
  assert.ok(textOf(injected(resCfg3)).includes('CFG_PRESERVED_PROGRESS'));

  // 2. DSH_HANDOFF_SKIP_ONCE=1 -> first compaction skipped, second compaction (while env still 1) restores!
  const prevEnv = process.env.DSH_HANDOFF_SKIP_ONCE;
  process.env.DSH_HANDOFF_SKIP_ONCE = '1';
  try {
    const sEnv = session('session-skip-env', ws);
    const pEnv = path.join(ws, '.context-handoff', 'dsh', sEnv.id, 'progress.md');
    await fsp.mkdir(path.dirname(pEnv), { recursive: true });
    await fsp.writeFile(pEnv, 'ENV_PRESERVED_PROGRESS', 'utf8');
    const rtEnv = runtime(root);
    await rtEnv.emit(sEnv, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'ENV_SNAP_TEXT' }] });
    await rtEnv.emit(sEnv, 'compaction/end', { compactionId: 'c-env-1' }, 111);
    assert.equal((await rtEnv.pre(sEnv)).messages.length, 0);
    assert.equal(await fsp.readFile(pEnv, 'utf8'), 'ENV_PRESERVED_PROGRESS');
    const hsEnv = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', sEnv.id, 'hook_state.json'), 'utf8'));
    assert.equal(hsEnv.injected?.skipped, 'skip-once');
    assert.equal(hsEnv.skipConsumed?.env, true);
    await rtEnv.emit(sEnv, 'compaction/end', { compactionId: 'c-env-2' }, 112);
    const resEnv2 = await rtEnv.pre(sEnv);
    assert.equal(resEnv2.messages.length, 1);
    assert.ok(textOf(injected(resEnv2)).includes('ENV_PRESERVED_PROGRESS') && textOf(injected(resEnv2)).includes('ENV_SNAP_TEXT'));
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_HANDOFF_SKIP_ONCE;
    else process.env.DSH_HANDOFF_SKIP_ONCE = prevEnv;
  }
  await fsp.rm(root, { recursive: true, force: true });
});

test('SCOPE-REVERSE-SWITCH: compact in project A then switch to project B skips restore and preserves A files', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-rev-'));
  const projA = path.join(root, 'projA'), projB = path.join(root, 'projB');
  await fsp.mkdir(projA); await fsp.mkdir(projB);
  await fsp.writeFile(path.join(projA, 'AGENTS.md'), '# A\n', 'utf8');
  await fsp.writeFile(path.join(projB, 'AGENTS.md'), '# B\n', 'utf8');
  const s = session('session-rev-ab', projA);
  const pA = path.join(projA, '.context-handoff', 'dsh', s.id, 'progress.md');
  await fsp.mkdir(path.dirname(pA), { recursive: true });
  await fsp.writeFile(pA, 'PROJA_SECRET_NOTE', 'utf8');
  const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'PROJA_TURN' }] });
  await rt.emit(s, 'compaction/end', { compactionId: 'c-rev-a' }, 120);
  rt.workingDirs.set(s.id, projB);
  await rt.emit(s, 'workspace-root/change', { cwd: projB });
  const out = await rt.pre(s);
  assert.equal(out.messages.length, 0);
  assert.equal(await fsp.readFile(pA, 'utf8'), 'PROJA_SECRET_NOTE');
  const hs = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s.id, 'hook_state.json'), 'utf8'));
  assert.equal(hs.pending, null);
  assert.equal(hs.injected?.skipped, 'root-mismatch');
  await fsp.rm(root, { recursive: true, force: true });
});
