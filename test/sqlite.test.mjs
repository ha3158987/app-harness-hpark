// features.sqlite — 기기 SQLite(@capacitor-community/sqlite) 배선 + 브릿지 sqlite* API.
//
// 고정하는 것:
//  ① 켜지 않은 앱의 산출물은 그대로다(features 에 sqlite 키가 생기지 않는다 → app-config.json 불변)
//  ② 켜면 플러그인이 셸 package.json 에, 플러그인 설정이 capacitor.config 에 들어간다
//  ③ 브라우저·기능 꺼짐에서 브릿지는 "빈 결과"로 꾸미지 않고 open 은 ok:false, 나머지는 던진다
//  ④ 네이티브에서는 플러그인 API(run/query/executeTransaction)로 그대로 위임한다

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, runtimeConfig } from '../scripts/lib/config.mjs';
import { AppBridge } from '../template/bridge/dist/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function fixture(t, features, { copyHarness = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ah-sqlite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (copyHarness) {
    cpSync(join(ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
    cpSync(join(ROOT, 'template'), join(root, 'template'), { recursive: true });
  }
  const suffix = randomBytes(4).toString('hex');
  const slug = `sqlite-${suffix}`;
  mkdirSync(join(root, 'apps', slug), { recursive: true });
  writeFileSync(join(root, 'apps', slug, 'app.config.json'), JSON.stringify({
    slug, appName: 'SQLite', appId: `com.example.sqlite${suffix}`, startUrl: 'https://example.com',
    ...(features ? { features } : {}),
  }));
  return { root, slug };
}

const gen = ({ root, slug }) => spawnSync(
  process.execPath,
  [join(root, 'scripts/generate-app.mjs'), '--slug', slug,
   '--platform', 'android', '--skip-install', '--skip-sync'],
  { cwd: root, encoding: 'utf8' },
);
const readJson = (...p) => JSON.parse(readFileSync(join(...p), 'utf8'));

// ── config / generate-app ─────────────────────────────────────────────────

test('sqlite 를 선언하지 않은 앱: features 에 sqlite 키가 생기지 않는다', (t) => {
  const { root, slug } = fixture(t);
  assert.equal('sqlite' in runtimeConfig(loadConfig(root, slug)).features, false);
});

test('features.sqlite 는 boolean 만 받는다', (t) => {
  const { root, slug } = fixture(t, { sqlite: 'yes' });
  assert.throws(() => loadConfig(root, slug), /features\.sqlite 는 boolean/);
});

test('sqlite=true: 플러그인 설치 + capacitor 플러그인 설정 + app-config 에 플래그', (t) => {
  const fx = fixture(t, { sqlite: true }, { copyHarness: true });
  const r = gen(fx);
  assert.equal(r.status, 0, r.stderr);
  const build = join(fx.root, 'build', fx.slug);
  assert.ok(readJson(build, 'package.json').dependencies['@capacitor-community/sqlite']);
  const cap = readJson(build, 'capacitor.config.json');
  assert.equal(cap.plugins.CapacitorSQLite.iosDatabaseLocation, 'Library/CapacitorDatabase');
  assert.equal(readJson(build, 'www', 'app-config.json').features.sqlite, true);
});

test('sqlite 미선언: 플러그인도 설정도 없다', (t) => {
  const fx = fixture(t, null, { copyHarness: true });
  assert.equal(gen(fx).status, 0);
  const build = join(fx.root, 'build', fx.slug);
  assert.equal(readJson(build, 'package.json').dependencies['@capacitor-community/sqlite'], undefined);
  assert.equal(readJson(build, 'capacitor.config.json').plugins.CapacitorSQLite, undefined);
});

// ── 브릿지 ────────────────────────────────────────────────────────────────

const ORIG = {
  isNative: AppBridge.isNative,
  ready: AppBridge.ready,
  capabilities: AppBridge.capabilities,
  _loadSqlite: AppBridge._loadSqlite,
};
afterEach(() => {
  Object.assign(AppBridge, ORIG);
  AppBridge._sqliteConn = null;
  AppBridge._sqliteDbs = new Map();
  AppBridge._sqliteOpening = new Map();
});

/** 네이티브 앱 + sqlite capability 를 흉내 내고, 플러그인 호출을 기록하는 가짜 모듈을 꽂는다. */
function nativeWithFakePlugin({ sqlite = true, failOpen = false } = {}) {
  const calls = [];
  const conns = new Set();
  class FakeDb {
    constructor(name) { this.name = name; }
    async open() { calls.push(['open', this.name]); if (failOpen) throw new Error('disk full'); }
    async close() { calls.push(['close', this.name]); }
    async run(sql, values) { calls.push(['run', sql, values]); return { changes: { changes: 1, lastId: 7 } }; }
    async query(sql, values) { calls.push(['query', sql, values]); return { values: [{ id: 7, title: '웨딩홀' }] }; }
    async executeTransaction(set) { calls.push(['tx', set]); return { changes: { changes: set.length } }; }
  }
  class SQLiteConnection {
    async checkConnectionsConsistency() { return { result: true }; }
    async isConnection(name) { return { result: conns.has(name) }; }
    async createConnection(name, enc, mode, version) {
      calls.push(['create', name, enc, mode, version]); conns.add(name); return new FakeDb(name);
    }
    async retrieveConnection(name) { calls.push(['retrieve', name]); return new FakeDb(name); }
    async closeConnection(name) { calls.push(['closeConnection', name]); conns.delete(name); }
  }
  AppBridge.isNative = true;
  AppBridge.capabilities = { ...ORIG.capabilities, sqlite };
  AppBridge.ready = async () => AppBridge.capabilities;
  AppBridge._loadSqlite = async () => ({ CapacitorSQLite: {}, SQLiteConnection });
  return calls;
}

test('브라우저: open 은 not-native, 나머지는 code=unavailable 로 던진다(빈 결과로 꾸미지 않는다)', async () => {
  AppBridge.isNative = false;
  assert.deepEqual(await AppBridge.sqliteOpen('wedding'), { ok: false, reason: 'not-native' });
  await assert.rejects(AppBridge.sqliteQuery('wedding', 'SELECT 1'), { code: 'unavailable' });
  await assert.rejects(AppBridge.sqliteExecute('wedding', 'DELETE FROM t'), { code: 'unavailable' });
});

test('네이티브라도 features.sqlite 가 꺼져 있으면 disabled', async () => {
  nativeWithFakePlugin({ sqlite: false });
  assert.deepEqual(await AppBridge.sqliteOpen('wedding'), { ok: false, reason: 'disabled' });
});

test('DB 이름은 영숫자·_·- 만 — 경로 문자는 거절한다', async () => {
  nativeWithFakePlugin();
  assert.deepEqual(await AppBridge.sqliteOpen('../evil'), { ok: false, reason: 'invalid-name' });
  assert.deepEqual(await AppBridge.sqliteOpen('a.db'), { ok: false, reason: 'invalid-name' });
});

test('플러그인 JS 가 웹 번들에 없으면 unavailable', async () => {
  nativeWithFakePlugin();
  AppBridge._loadSqlite = async () => { throw new Error("Cannot find module '@capacitor-community/sqlite'"); };
  assert.deepEqual(await AppBridge.sqliteOpen('wedding'), { ok: false, reason: 'unavailable' });
});

test('open 실패는 failed + 메시지, 연결은 캐시하지 않는다', async () => {
  nativeWithFakePlugin({ failOpen: true });
  const r = await AppBridge.sqliteOpen('wedding');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'failed');
  assert.match(r.message, /disk full/);
  await assert.rejects(AppBridge.sqliteQuery('wedding', 'SELECT 1'), { code: 'not-open' });
});

test('open → execute/query/transaction 이 플러그인으로 위임된다', async () => {
  const calls = nativeWithFakePlugin();
  assert.deepEqual(await AppBridge.sqliteOpen('wedding', { version: 2 }), { ok: true });
  assert.deepEqual(calls[0], ['create', 'wedding', false, 'no-encryption', 2]);

  assert.deepEqual(
    await AppBridge.sqliteExecute('wedding', 'INSERT INTO venue(title) VALUES (?)', ['웨딩홀']),
    { changes: 1, lastId: 7 },
  );
  assert.deepEqual(await AppBridge.sqliteQuery('wedding', 'SELECT * FROM venue WHERE id = ?', [7]),
    [{ id: 7, title: '웨딩홀' }]);
  assert.deepEqual(await AppBridge.sqliteTransaction('wedding', [
    { sql: 'UPDATE venue SET title = ? WHERE id = ?', params: ['A', 7] },
    { sql: 'DELETE FROM outbox' },
  ]), { changes: 2 });
  assert.deepEqual(calls.find((c) => c[0] === 'tx')[1], [
    { statement: 'UPDATE venue SET title = ? WHERE id = ?', values: ['A', 7] },
    { statement: 'DELETE FROM outbox', values: [] },
  ]);
});

test('같은 이름을 동시에·다시 열어도 연결은 하나다(멱등)', async () => {
  const calls = nativeWithFakePlugin();
  const [a, b] = await Promise.all([AppBridge.sqliteOpen('wedding'), AppBridge.sqliteOpen('wedding')]);
  assert.deepEqual([a, b], [{ ok: true }, { ok: true }]);
  assert.deepEqual(await AppBridge.sqliteOpen('wedding'), { ok: true });
  assert.equal(calls.filter((c) => c[0] === 'create' || c[0] === 'retrieve').length, 1);
});

test('웹뷰 리로드 뒤 남아 있는 네이티브 연결은 다시 만들지 않고 가져온다', async () => {
  const calls = nativeWithFakePlugin();
  await AppBridge.sqliteOpen('wedding');
  AppBridge._sqliteDbs = new Map(); // JS 상태만 사라진 상황(리로드)
  assert.deepEqual(await AppBridge.sqliteOpen('wedding'), { ok: true });
  assert.deepEqual(calls.filter((c) => c[0] === 'create' || c[0] === 'retrieve').map((c) => c[0]),
    ['create', 'retrieve']);
});

test('빈 트랜잭션·잘못된 문은 invalid-argument', async () => {
  nativeWithFakePlugin();
  await AppBridge.sqliteOpen('wedding');
  await assert.rejects(AppBridge.sqliteTransaction('wedding', []), { code: 'invalid-argument' });
  await assert.rejects(AppBridge.sqliteTransaction('wedding', [{ params: [] }]), { code: 'invalid-argument' });
});

test('close 후에는 not-open, 다시 열 수 있다', async () => {
  const calls = nativeWithFakePlugin();
  await AppBridge.sqliteOpen('wedding');
  await AppBridge.sqliteClose('wedding');
  assert.ok(calls.some((c) => c[0] === 'closeConnection'));
  await assert.rejects(AppBridge.sqliteQuery('wedding', 'SELECT 1'), { code: 'not-open' });
  await AppBridge.sqliteClose('wedding'); // no-op
  assert.deepEqual(await AppBridge.sqliteOpen('wedding'), { ok: true });
});
