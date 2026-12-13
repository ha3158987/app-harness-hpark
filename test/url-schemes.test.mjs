// config.urlSchemes — 앱 전용 커스텀 URL 스킴.
// 못박는 것: ① 비면 산출물이 그대로 ② OAuth 복귀 스킴이 있어도 둘 다 남는다 ③ 두 번 돌려도 한 번만 ④ 잘못된 이름은 빌드 전에 멈춘다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { manifestWithUrlSchemes, plistWithUrlSchemes, urlSchemeProblems } from '../scripts/lib/url-schemes.mjs';

const PLIST = '<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleName</key>\n\t<string>App</string>\n</dict>\n</plist>\n';
const PLIST_OAUTH = PLIST.replace(
  '</dict>\n</plist>',
  '\t<key>CFBundleURLTypes</key>\n\t<array>\n\t\t<dict>\n\t\t\t<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>io.example.app</string>\n\t\t\t</array>\n\t\t</dict>\n\t</array>\n</dict>\n</plist>',
);
const MANIFEST = '<manifest>\n    <application>\n        <activity android:name=".MainActivity">\n        </activity>\n    </application>\n</manifest>\n';

test('비어 있으면 아무것도 바꾸지 않는다', () => {
  assert.equal(plistWithUrlSchemes(PLIST, []), PLIST);
  assert.equal(manifestWithUrlSchemes(MANIFEST, []), MANIFEST);
});

test('iOS: CFBundleURLTypes 가 없으면 만들고, 있으면(OAuth) 같은 배열에 더한다', () => {
  const a = plistWithUrlSchemes(PLIST, ['weddingstep']);
  assert.match(a, /<key>CFBundleURLTypes<\/key>\s*<array>\s*<dict>[\s\S]*<string>weddingstep<\/string>/);
  assert.equal(a.match(/CFBundleURLTypes/g).length, 1);

  const b = plistWithUrlSchemes(PLIST_OAUTH, ['weddingstep']);
  assert.equal(b.match(/CFBundleURLTypes/g).length, 1, '키를 두 번 넣으면 plist 가 뒤의 것만 읽는다');
  assert.ok(b.includes('<string>io.example.app</string>'));
  assert.ok(b.includes('<string>weddingstep</string>'));
});

test('두 번 돌려도 한 번만 들어간다', () => {
  const once = plistWithUrlSchemes(PLIST, ['weddingstep']);
  assert.equal(plistWithUrlSchemes(once, ['weddingstep']), once);
  const m = manifestWithUrlSchemes(MANIFEST, ['weddingstep']);
  assert.equal(manifestWithUrlSchemes(m, ['weddingstep']), m);
  assert.equal(m.match(/android:scheme="weddingstep"/g).length, 1);
  assert.ok(m.indexOf('android:scheme="weddingstep"') < m.indexOf('</activity>'), '메인 액티비티 안에');
});

test('잘못된 스킴은 막는다', () => {
  assert.deepEqual(urlSchemeProblems(undefined, 'io.x.y'), []);
  assert.deepEqual(urlSchemeProblems(['weddingstep'], 'io.x.y'), []);
  assert.equal(urlSchemeProblems('weddingstep', 'io.x.y').length, 1);
  for (const bad of ['WeddingStep', 'weddingstep://', '1abc', 'a', 'https', 'tel', 'io.x.y']) {
    assert.equal(urlSchemeProblems([bad], 'io.x.y').length, 1, bad);
  }
});
