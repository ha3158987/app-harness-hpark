// 알림 권한(permissionStatus/requestPermission('notifications')) 이 어느 플러그인으로 묻는지 고정한다.
// 로컬 알림만 켠 앱(웨딩스텝)엔 푸시 플러그인이 없다 → 로컬 알림 플러그인(display)으로 물어야 한다.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AppBridge } from '../template/bridge/dist/index.js';

const ORIG = {
  isNative: AppBridge.isNative,
  capabilities: AppBridge.capabilities,
  _loadLocalNotifications: AppBridge._loadLocalNotifications,
  _loadPushNotifications: AppBridge._loadPushNotifications,
};
afterEach(() => { Object.assign(AppBridge, ORIG); });

function setup(caps) {
  const calls = [];
  AppBridge.isNative = true;
  AppBridge.capabilities = { ...ORIG.capabilities, ...caps };
  AppBridge._loadLocalNotifications = async () => ({
    LocalNotifications: {
      async checkPermissions() { calls.push('local.check'); return { display: 'prompt' }; },
      async requestPermissions() { calls.push('local.request'); return { display: 'granted' }; },
    },
  });
  AppBridge._loadPushNotifications = async () => ({
    PushNotifications: {
      async checkPermissions() { calls.push('push.check'); return { receive: 'denied' }; },
      async requestPermissions() { calls.push('push.request'); return { receive: 'denied' }; },
    },
  });
  return calls;
}

test('로컬 알림만 켠 앱: 로컬 알림 플러그인으로 묻는다', async () => {
  const calls = setup({ push: false, localNotification: true });
  assert.equal(await AppBridge.permissionStatus('notifications'), 'prompt');
  assert.equal(await AppBridge.requestPermission('notifications'), 'granted');
  assert.deepEqual(calls, ['local.check', 'local.request']);
});

test('푸시를 켠 앱: 예전처럼 푸시 플러그인으로 묻는다', async () => {
  const calls = setup({ push: true, localNotification: true });
  assert.equal(await AppBridge.permissionStatus('notifications'), 'denied');
  assert.equal(await AppBridge.requestPermission('notifications'), 'denied');
  assert.deepEqual(calls, ['push.check', 'push.request']);
});

test('플러그인이 없으면 unknown, 브라우저는 unsupported', async () => {
  setup({ push: false, localNotification: true });
  AppBridge._loadLocalNotifications = async () => { throw new Error('Cannot find module'); };
  assert.equal(await AppBridge.permissionStatus('notifications'), 'unknown');
  AppBridge.isNative = false;
  assert.equal(await AppBridge.permissionStatus('notifications'), 'unsupported');
});
