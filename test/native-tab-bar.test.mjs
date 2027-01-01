// 시스템 탭 바(setTabBar · setTabBarHidden · onTabSelected) 규약.
//
// 웹은 이 결과로 자기 탭 바를 그릴지 정한다. 그래서
//   ① 쓸 수 없는 곳(웹 · 옛 셸 · Android)은 null — 네이티브를 부르지 않는다
//   ② items 는 모양을 골라서 넘긴다(비면 던진다)  ③ capability 는 네이티브 메서드 목록으로 정한다
//   ④ 탭 누르기는 id 만 전한다  ⑤ iOS 네이티브가 그 메서드를 연다(소스를 읽어 검사한다)
// 를 고정한다.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AppBridge } from '../template/bridge/dist/index.js';
import { AppBridgeWeb } from '../template/bridge/dist/web.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIG = { isNative: AppBridge.isNative, capabilities: AppBridge.capabilities };

afterEach(() => {
  AppBridge.isNative = ORIG.isNative;
  AppBridge.capabilities = ORIG.capabilities;
  delete AppBridge.ready;
  delete AppBridge._nativeSetTabBar;
  delete AppBridge._nativeSetTabBarHidden;
  delete AppBridge._nativeOnTabSelected;
});

function nativeShell({ supported = true, answer = { height: 83 } } = {}) {
  const calls = { set: [], hidden: [], listeners: [] };
  AppBridge.isNative = true;
  AppBridge.capabilities = { ...ORIG.capabilities, nativeTabBar: supported };
  AppBridge.ready = async () => AppBridge.capabilities;
  AppBridge._nativeSetTabBar = async (req) => { calls.set.push(req); return answer; };
  AppBridge._nativeSetTabBarHidden = async (req) => { calls.hidden.push(req); };
  AppBridge._nativeOnTabSelected = async (fn) => {
    calls.listeners.push(fn);
    return { remove: () => { calls.listeners = calls.listeners.filter((f) => f !== fn); } };
  };
  return calls;
}

const ITEMS = [{ id: 'a', title: '가', symbol: 'calendar' }, { id: 'b', title: '나' }];

test('웹(앱 아님)은 null — 네이티브를 부르지 않는다', async () => {
  const calls = nativeShell();
  AppBridge.isNative = false;
  assert.equal(await AppBridge.setTabBar({ items: ITEMS }), null);
  await AppBridge.setTabBarHidden(true);
  assert.deepEqual([calls.set.length, calls.hidden.length], [0, 0]);
});

test('이 메서드가 없는 셸(옛 셸 · Android)은 null', async () => {
  const calls = nativeShell({ supported: false });
  assert.equal(await AppBridge.setTabBar({ items: ITEMS }), null);
  await AppBridge.setTabBarHidden(true);
  assert.deepEqual([calls.set.length, calls.hidden.length], [0, 0]);
});

test('items 를 골라 넘기고 높이를 돌려준다', async () => {
  const calls = nativeShell();
  const out = await AppBridge.setTabBar({
    items: [...ITEMS, null, { title: 'id 없음' }], selected: 'b', tint: '#ff6b4a', appearance: 'dark', hidden: false, extra: 1,
  });
  assert.deepEqual(out, { height: 83 });
  assert.deepEqual(calls.set[0], {
    items: [{ id: 'a', title: '가', symbol: 'calendar' }, { id: 'b', title: '나' }],
    selected: 'b', tint: '#ff6b4a', appearance: 'dark', hidden: false,
  });
});

test('appearance 는 light · dark 만 넘긴다, 높이가 없으면 0', async () => {
  const calls = nativeShell({ answer: {} });
  assert.deepEqual(await AppBridge.setTabBar({ items: ITEMS, appearance: 'auto' }), { height: 0 });
  assert.equal('appearance' in calls.set[0], false);
});

test('items 가 비면 던진다', async () => {
  nativeShell();
  await assert.rejects(() => AppBridge.setTabBar({ items: [] }), /items/);
  await assert.rejects(() => AppBridge.setTabBar(), /items/);
});

test('setTabBarHidden: animated 기본 true', async () => {
  const calls = nativeShell();
  await AppBridge.setTabBarHidden(true);
  await AppBridge.setTabBarHidden(false, { animated: false });
  assert.deepEqual(calls.hidden, [{ hidden: true, animated: true }, { hidden: false, animated: false }]);
});

test('onTabSelected: id 만 전하고, 해제하면 더 듣지 않는다', async () => {
  const calls = nativeShell();
  const got = [];
  const off = AppBridge.onTabSelected((id) => got.push(id));
  await new Promise((r) => setTimeout(r, 0));
  calls.listeners[0]({ id: 'b' });
  calls.listeners[0]({});
  calls.listeners[0](null);
  assert.deepEqual(got, ['b']);
  off();
  assert.equal(calls.listeners.length, 0);
});

test('onTabSelected: 웹에서는 아무것도 붙이지 않는다', () => {
  const calls = nativeShell();
  AppBridge.isNative = false;
  AppBridge.onTabSelected(() => {})();
  assert.equal(calls.listeners.length, 0);
});

test('웹 폴백 플러그인: 높이 0', async () => {
  assert.deepEqual(await new AppBridgeWeb().setTabBar(), { height: 0 });
  assert.equal(await new AppBridgeWeb().setTabBarHidden(), undefined);
});

test('iOS 네이티브가 setTabBar · setTabBarHidden 을 열고 tabSelected 를 알린다', () => {
  const dir = join(ROOT, 'template/bridge/ios/Sources/AppBridgePlugin');
  const swift = readFileSync(join(dir, 'AppBridgePlugin.swift'), 'utf8');
  for (const name of ['setTabBar', 'setTabBarHidden']) {
    assert.match(swift, new RegExp(`CAPPluginMethod\\(name: "${name}", returnType: CAPPluginReturnPromise\\)`));
    assert.match(swift, new RegExp(`@objc func ${name}\\(_ call: CAPPluginCall\\)`));
  }
  assert.match(swift, /notifyListeners\("tabSelected"/);
  const bar = readFileSync(join(dir, 'NativeTabBar.swift'), 'utf8');
  assert.match(bar, /UITabBarDelegate/);
  assert.match(bar, /keyboardWillShowNotification/, '키보드가 올라와도 탭 바가 남는다');
});
