// web.source — 웹을 원격 로드(remote, 기본)할지, 앱 안에 넣을지(bundled).
//
// 왜 테스트로 못박는가: bundled 는 server.url 을 **빼는** 변경이라, 조건이 뒤집히면 기존 원격 앱이 전부
// 로컬 www(오프라인 셸)만 띄우는 앱으로 출시된다 — 빌드는 성공한다. 반대로 bundled 앱에 server.url 이
// 남으면 오프라인에서 안 뜬다. 그래서 ① 기본값은 종전 산출물 그대로 ② bundled 는 server.url 없음 +
// 웹 빌드가 www ③ 잘못된 설정은 빌드 전에 멈춘다 — 셋을 실제 generate-app 실행으로 확인한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, runtimeConfig } from '../scripts/lib/config.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 임시 하네스 루트 + 앱 1개. extra 는 app.config.json 에 얕게 병합된다. */
function fixture(t, extra = {}, { copyHarness = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ah-web-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (copyHarness) {
    cpSync(join(ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
    cpSync(join(ROOT, 'template'), join(root, 'template'), { recursive: true });
  }
  const suffix = randomBytes(4).toString('hex');
  const slug = `web-source-${suffix}`;
  const appDir = join(root, 'apps', slug);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'app.config.json'), JSON.stringify({
    slug,
    appName: 'Web Source',
    appId: `com.example.websource${suffix}`,
    startUrl: 'https://example.com',
    ...extra,
  }));
  return { root, slug, appDir };
}

/** 웹 빌드 흉내 — apps/<slug>/../../web-dist (앱 폴더 기준 상대경로로 가리킨다) */
function fakeWebBuild(root, { withIndex = true } = {}) {
  const dir = join(root, 'web-dist');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  if (withIndex) writeFileSync(join(dir, 'index.html'), '<!doctype html><title>bundled-web</title>');
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("bundled")');
  return dir;
}

const gen = ({ root, slug }, ...extra) => spawnSync(
  process.execPath,
  [join(root, 'scripts/generate-app.mjs'), '--slug', slug,
   '--platform', 'android', '--skip-install', '--skip-sync', ...extra],
  { cwd: root, encoding: 'utf8' },
);
const readJson = (...p) => JSON.parse(readFileSync(join(...p), 'utf8'));

// ── config 검증 (loadConfig) ──────────────────────────────────────────────

test('web 블록이 없으면 remote — runtimeConfig 에 web 키가 나가지 않는다(기존 app-config.json 불변)', (t) => {
  const { root, slug } = fixture(t);
  const cfg = loadConfig(root, slug);
  assert.deepEqual(cfg.web, { source: 'remote', bundleDir: null, offlineBundleDir: null });
  assert.equal('web' in runtimeConfig(cfg), false);
});

test('web.source 는 remote | bundled 만 받는다', (t) => {
  const { root, slug } = fixture(t, { web: { source: 'local' } });
  assert.throws(() => loadConfig(root, slug), /web\.source 는 "remote" \| "bundled"/);
});

test('bundled 인데 bundleDir 가 없으면 멈춘다', (t) => {
  const { root, slug } = fixture(t, { web: { source: 'bundled' } });
  assert.throws(() => loadConfig(root, slug), /web\.bundleDir 가 없음/);
});

test('remote 앱에 bundleDir 만 적으면 멈춘다 — 조용히 무시되는 선언을 막는다', (t) => {
  const { root, slug } = fixture(t, { web: { bundleDir: '../../web-dist' } });
  assert.throws(() => loadConfig(root, slug), /source="bundled" 일 때만/);
});

test('bundleDir 상대경로는 apps/<slug>/ 기준으로 풀린다', (t) => {
  const { root, slug } = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist' } });
  assert.equal(loadConfig(root, slug).web.bundleDir, join(root, 'web-dist'));
});

test('web 이 객체가 아니면 멈춘다', (t) => {
  const { root, slug } = fixture(t, { web: 'bundled' });
  assert.throws(() => loadConfig(root, slug), /web 은 객체여야 함/);
});

// ── generate-app 산출물 ───────────────────────────────────────────────────

test('remote(기본): server.url = startUrl, www 는 오프라인 셸', (t) => {
  const fx = fixture(t, {}, { copyHarness: true });
  const r = gen(fx);
  assert.equal(r.status, 0, r.stderr);
  const build = join(fx.root, 'build', fx.slug);
  const cap = readJson(build, 'capacitor.config.json');
  assert.equal(cap.server.url, 'https://example.com');
  assert.equal(cap.webDir, 'www');
  assert.ok(existsSync(join(build, 'www', 'shell.js')), '오프라인 셸(template/src)이 www 에 있어야 한다');
});

test('bundled: server.url 없음 + 웹 빌드가 www 가 되고 app-config.json 이 주입된다', (t) => {
  const fx = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist' } }, { copyHarness: true });
  fakeWebBuild(fx.root);
  const r = gen(fx);
  assert.equal(r.status, 0, r.stderr);
  const build = join(fx.root, 'build', fx.slug);
  const cap = readJson(build, 'capacitor.config.json');
  assert.equal('url' in cap.server, false, 'bundled 는 server.url 을 넣지 않는다');
  assert.equal(cap.server.cleartext, false);
  assert.deepEqual(cap.server.allowNavigation, ['example.com']);
  assert.match(readFileSync(join(build, 'www', 'index.html'), 'utf8'), /bundled-web/);
  assert.ok(existsSync(join(build, 'www', 'assets', 'app.js')), '하위 폴더까지 복사돼야 한다');
  assert.equal(existsSync(join(build, 'www', 'shell.js')), false, '오프라인 셸은 넣지 않는다');
  assert.equal(readJson(build, 'www', 'app-config.json').slug, fx.slug);
});

test('bundled → remote 로 되돌리면 server.url 과 오프라인 셸이 돌아온다(재생성 안전)', (t) => {
  const fx = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist' } }, { copyHarness: true });
  fakeWebBuild(fx.root);
  assert.equal(gen(fx).status, 0);
  const cfgFile = join(fx.appDir, 'app.config.json');
  const raw = readJson(cfgFile);
  delete raw.web;
  writeFileSync(cfgFile, JSON.stringify(raw));
  assert.equal(gen(fx).status, 0);
  const build = join(fx.root, 'build', fx.slug);
  assert.equal(readJson(build, 'capacitor.config.json').server.url, 'https://example.com');
  assert.ok(existsSync(join(build, 'www', 'shell.js')));
  assert.equal(existsSync(join(build, 'www', 'assets')), false, '이전 웹 번들이 남지 않는다');
});

test('bundled: 웹 빌드 폴더가 없으면 빌드 전에 멈춘다', (t) => {
  const fx = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist' } }, { copyHarness: true });
  const r = gen(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /web\.bundleDir 폴더가 없음/);
});

test('bundled: index.html 없는 폴더면 멈춘다', (t) => {
  const fx = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist' } }, { copyHarness: true });
  fakeWebBuild(fx.root, { withIndex: false });
  const r = gen(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /index\.html 이 없음/);
});

test('bundled + --local: dev 서버를 원격 로드한다(라이브 개발)', (t) => {
  const fx = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist' } }, { copyHarness: true });
  const r = gen(fx, '--local', 'http://192.168.0.10:5173');
  assert.equal(r.status, 0, r.stderr);
  const cap = readJson(fx.root, 'build', fx.slug, 'capacitor.config.json');
  assert.equal(cap.server.url, 'http://192.168.0.10:5173');
});

// ── remote + offlineBundleDir (2026-12-21) ────────────────────────────────

test('offlineBundleDir 는 remote 에서만 받는다', (t) => {
  const { root, slug } = fixture(t, { web: { source: 'bundled', bundleDir: '../../web-dist', offlineBundleDir: '../../web-dist' } });
  assert.throws(() => loadConfig(root, slug), /offlineBundleDir 는 web\.source="remote" 일 때만/);
});

test('remote + offlineBundleDir: server.url 은 그대로, www 는 웹 빌드(오프라인 셸 대신)', (t) => {
  const fx = fixture(t, { web: { source: 'remote', offlineBundleDir: '../../web-dist' } }, { copyHarness: true });
  fakeWebBuild(fx.root);
  const r = gen(fx);
  assert.equal(r.status, 0, r.stderr);
  const build = join(fx.root, 'build', fx.slug);
  const cap = readJson(build, 'capacitor.config.json');
  assert.equal(cap.server.url, 'https://example.com', '원격 로드는 유지된다');
  assert.match(readFileSync(join(build, 'www', 'index.html'), 'utf8'), /bundled-web/);
  assert.ok(existsSync(join(build, 'www', 'assets', 'app.js')));
  assert.equal(existsSync(join(build, 'www', 'shell.js')), false, '오프라인 셸 대신 웹 빌드가 들어간다');
  assert.equal(readJson(build, 'www', 'app-config.json').slug, fx.slug);
});

test('remote + offlineBundleDir 폴더가 없으면 멈춘다', (t) => {
  const fx = fixture(t, { web: { source: 'remote', offlineBundleDir: '../../web-dist' } }, { copyHarness: true });
  const r = gen(fx);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /offlineBundleDir 폴더가 없음/);
});
