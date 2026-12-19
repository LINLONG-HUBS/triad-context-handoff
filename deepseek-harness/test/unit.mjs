import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as plugin from '../index.js';

const wait = (ms = 35) => new Promise((r) => setTimeout(r, ms));
const decisions = () => ({ kind: 'enter', messages: [] });
const session = (id, cwd, origin = 'main') => ({ id, header: { id, cwd, origin } });
const injected = (r) => (r?.messages || []).slice(-1)[0];
const textOf = (m) => m?.content?.map((b) => b.text).join('') || '';

function runtime(home, cfg = {}) {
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
  plugin.apply(ctx, { dshHome: home, handoffScript: path.join(home, 'handoff.py'), ...cfg });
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

test('public exports only; no tools/commands/compaction services touched', () => {
  assert.equal(plugin.name, '@local/dsh-context-handoff');
  assert.deepEqual(plugin.inject, ['tokenMeter']);
  assert.deepEqual(Object.keys(plugin).sort(), ['__test', 'apply', 'inject', 'name', 'redactSecrets']);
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
  rt.warnings.length = 0; rt.setPressureThrow(true); rt.totals.set('session-windowless', 300000);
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

test('REDTEAM6: pending survives restart after cwd changed and still restores from pending cwd', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dch-red-')); const old = path.join(root, 'old'), moved = path.join(root, 'moved'); await fsp.mkdir(old); await fsp.mkdir(moved);
  const s = session('session-moved', old); const rt = runtime(root);
  await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'moved history' }] });
  await rt.emit(s, 'workspace-root/change', { cwd: moved }); await rt.emit(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'after move text' }] });
  const p = path.join(moved, '.context-handoff', 'dsh', s.id, 'progress.md'); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'MOVED_CWD_PROGRESS_ONLY');
  await rt.emit(s, 'compaction/end', { compactionId: 'cmove' }, 30);
  const rt2 = runtime(root); const s2 = session('session-moved', old); const out = await rt2.pre(s2);
  assert.ok(textOf(injected(out)).includes('MOVED_CWD_PROGRESS_ONLY')); assert.ok(textOf(injected(out)).includes('after move text'));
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
  // Fresh plugin instance: header still says A, host projection already says B. No manual move event is replayed here.
  const rt2 = runtime(root); const s2 = session('session-root-projection', wa); rt2.workingDirs.set(s2.id, wb); rt2.windows.set(s2.id, 1_000_000); rt2.totals.set(s2.id, 300000);
  await rt2.emit(s2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'AFTER_RESTART_USER' }] });
  const rem = await rt2.pre(s2); assert.equal(injected(rem)?.source?.form, 'reminder');
  const remText = textOf(injected(rem)); assert.ok(remText.includes(`--root "${wb}"`)); assert.ok(!remText.includes(`--root "${wa}"`));
  await rt2.emit(s2, 'compaction/end', { compactionId: 'c-root-second' }, 60);
  const next = textOf(injected(await rt2.pre(s2)));
  assert.ok(next.includes('ACTIVE_NOTE') && next.includes('AFTER_RESTART_USER') && !next.includes('OLDER_NOTE'));
  const snap = JSON.parse(await fsp.readFile(path.join(root, 'context-handoff', s2.id, 'auto_snapshot.json'), 'utf8'));
  assert.equal(snap.cwd, wb); assert.equal(snap.compactionId, 'c-root-second');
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
