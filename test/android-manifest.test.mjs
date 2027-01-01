// config.android 의 allowBackup · exactAlarms · notificationIconColor.
// 못박는 것: ① 선언하지 않으면 그대로 ② 두 번 돌려도 한 번만 ③ 잘못된 값은 빌드 전에 멈춘다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { androidOptionProblems, manifestWithAllowBackup, manifestWithoutPermission, permissionsToRemove } from '../scripts/lib/android-manifest.mjs';

const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <application
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher">
    </application>

    <uses-permission android:name="android.permission.INTERNET" />
</manifest>
`;
const EXACT = 'android.permission.SCHEDULE_EXACT_ALARM';

test('allowBackup: 값을 바꾸고, 속성이 없으면 더한다', () => {
  assert.match(manifestWithAllowBackup(MANIFEST, false), /android:allowBackup="false"/);
  assert.equal(manifestWithAllowBackup(MANIFEST, true), MANIFEST);
  const bare = MANIFEST.replace('        android:allowBackup="true"\n', '');
  const out = manifestWithAllowBackup(bare, false);
  assert.equal(out.match(/android:allowBackup/g).length, 1);
  assert.match(out, /<application\s+android:allowBackup="false"/);
});

test('권한 빼기: tools 네임스페이스와 remove 줄을 한 번만 넣는다', () => {
  const once = manifestWithoutPermission(MANIFEST, EXACT);
  assert.match(once, /xmlns:tools="http:\/\/schemas\.android\.com\/tools"/);
  assert.match(once, new RegExp(`<uses-permission android:name="${EXACT.replaceAll('.', '\\.')}" tools:node="remove" />`));
  assert.ok(once.includes('android.permission.INTERNET'), '다른 권한은 그대로');
  assert.equal(manifestWithoutPermission(once, EXACT), once);
  assert.equal(once.match(/xmlns:tools=/g).length, 1);
});

test('권한 빼기: tools 네임스페이스가 이미 있으면 다시 넣지 않는다', () => {
  const withTools = MANIFEST.replace('res/android"', 'res/android"\n    xmlns:tools="http://schemas.android.com/tools"');
  assert.equal(manifestWithoutPermission(withTools, EXACT).match(/xmlns:tools=/g).length, 1);
});

test('검증: 불리언과 #RRGGBB 만 받는다', () => {
  assert.deepEqual(androidOptionProblems({}), []);
  assert.deepEqual(androidOptionProblems({ allowBackup: false, exactAlarms: false, notificationIconColor: '#FF6B4A' }), []);
  assert.equal(androidOptionProblems({ allowBackup: 'false' }).length, 1);
  assert.equal(androidOptionProblems({ exactAlarms: 0 }).length, 1);
  assert.equal(androidOptionProblems({ notificationIconColor: 'coral' }).length, 1);
});

test('뺄 권한: exactAlarms:false 와 removePermissions 를 합치고 겹치면 한 번만', () => {
  assert.deepEqual(permissionsToRemove({}), []);
  assert.deepEqual(permissionsToRemove({ exactAlarms: true }), []);
  assert.deepEqual(
    permissionsToRemove({ exactAlarms: false, removePermissions: [EXACT, 'android.permission.USE_BIOMETRIC'] }),
    [EXACT, 'android.permission.USE_BIOMETRIC'],
  );
  assert.equal(androidOptionProblems({ removePermissions: 'android.permission.CAMERA' }).length, 1);
  assert.equal(androidOptionProblems({ removePermissions: ['CAMERA'] }).length, 1);
  assert.deepEqual(androidOptionProblems({ removePermissions: ['android.permission.CAMERA'] }), []);
});
