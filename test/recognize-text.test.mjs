// 사진 속 글자 읽기(recognizeText) 규약.
//
// 웹은 이 결과로 "찍어서 넣기"를 보여 줄지 정한다. 그래서
//   ① 읽을 수 없는 곳(웹 · 옛 셸 · Android)은 null — 네이티브를 부르지 않는다
//   ② 지원하는 곳의 실패는 던진다(null 과 구분해야 웹이 "다시 찍기"를 권한다)
//   ③ 모양이 깨진 항목은 버린다  ④ capability 는 네이티브 메서드 목록으로 정한다
//   ⑤ iOS 네이티브가 그 메서드를 연다(이 PC 에서 컴파일하지 못할 수 있어 소스를 읽어 검사한다)
// 를 고정한다.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AppBridge } from '../template/bridge/dist/index.js';
import { AppBridgeWeb } from '../template/bridge/dist/web.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIG = { isNative: AppBridge.isNative, platform: AppBridge.platform, capabilities: AppBridge.capabilities };

afterEach(() => {
  AppBridge.isNative = ORIG.isNative;
  AppBridge.platform = ORIG.platform;
  AppBridge.capabilities = ORIG.capabilities;
  delete AppBridge.ready;
  delete AppBridge._nativeRecognizeText;
});

function nativeShell(answer, { supported = true } = {}) {
  const calls = [];
  AppBridge.isNative = true;
  AppBridge.capabilities = { ...ORIG.capabilities, textRecognition: supported };
  AppBridge.ready = async () => AppBridge.capabilities;
  AppBridge._nativeRecognizeText = async (req) => {
    calls.push(req);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return calls;
}

const item = (t, extra = {}) => ({ t, x: 0.1, y: 0.2, w: 0.3, h: 0.02, c: 0.5, ...extra });

test('웹(앱 아님)은 null — 네이티브를 부르지 않는다', async () => {
  const calls = nativeShell({ items: [item('잔금')] });
  AppBridge.isNative = false;
  assert.equal(await AppBridge.recognizeText('data:image/jpeg;base64,AAAA'), null);
  assert.equal(calls.length, 0);
});

test('옛 셸 · Android(capability false)는 null — 네이티브를 부르지 않는다', async () => {
  const calls = nativeShell({ items: [item('잔금')] }, { supported: false });
  assert.equal(await AppBridge.recognizeText('AAAA'), null);
  assert.equal(calls.length, 0);
});

test('읽은 줄을 돌려준다 · 사진과 언어를 네이티브에 넘긴다', async () => {
  const calls = nativeShell({ items: [item('총액 3,850,000원'), item('잔금')] });
  const out = await AppBridge.recognizeText('data:image/jpeg;base64,AAAA', { languages: ['ko-KR'] });
  assert.deepEqual(out.map((i) => i.t), ['총액 3,850,000원', '잔금']);
  assert.deepEqual(calls, [{ base64: 'data:image/jpeg;base64,AAAA', languages: ['ko-KR'] }]);
});

test('언어를 안 주면 네이티브 기본값에 맡긴다', async () => {
  const calls = nativeShell({ items: [] });
  assert.deepEqual(await AppBridge.recognizeText('AAAA'), []);
  assert.deepEqual(calls, [{ base64: 'AAAA' }]);
});

test('모양이 깨진 항목은 버린다 · items 가 없으면 빈 배열', async () => {
  nativeShell({ items: [item('정상'), null, { t: 3, x: 0, y: 0, w: 0, h: 0 }, item('자리 없음', { x: 'a' }), item('NaN', { h: NaN })] });
  assert.deepEqual((await AppBridge.recognizeText('AAAA')).map((i) => i.t), ['정상']);
  nativeShell({});
  assert.deepEqual(await AppBridge.recognizeText('AAAA'), []);
});

test('지원하는 곳의 실패는 던진다(null 과 구분)', async () => {
  nativeShell(new Error('이미지 디코딩 실패'));
  await assert.rejects(() => AppBridge.recognizeText('AAAA'), /디코딩/);
  nativeShell({ items: [] });
  await assert.rejects(() => AppBridge.recognizeText(''), /image/);
  await assert.rejects(() => AppBridge.recognizeText(null), /image/);
});

test('capability: 네이티브 메서드 목록(PluginHeaders)에 recognizeText 가 있을 때만 true', () => {
  const cap = globalThis.Capacitor;
  const had = Object.prototype.hasOwnProperty.call(cap, 'PluginHeaders');
  const orig = cap.PluginHeaders;
  const header = (name, methods) => ({ name, methods: methods.map((m) => ({ name: m, rtype: 'promise' })) });
  try {
    AppBridge.isNative = true;
    AppBridge.platform = 'ios';
    cap.PluginHeaders = [header('AppBridge', ['getConfig', 'recognizeText'])];
    assert.equal(AppBridge._nativeHasMethod('recognizeText'), true);
    cap.PluginHeaders = [header('AppBridge', ['getConfig', 'getStoreCountry'])]; // beta.7 이하로 빌드한 셸
    assert.equal(AppBridge._nativeHasMethod('recognizeText'), false, '옛 셸인데 true');
    cap.PluginHeaders = [header('Other', ['recognizeText'])];
    assert.equal(AppBridge._nativeHasMethod('recognizeText'), false, '다른 플러그인의 같은 이름을 봤다');
    AppBridge.isNative = false;
    cap.PluginHeaders = [header('AppBridge', ['recognizeText'])];
    assert.equal(AppBridge._nativeHasMethod('recognizeText'), false, '웹에서 true');
  } finally {
    if (had) cap.PluginHeaders = orig;
    else delete cap.PluginHeaders;
  }
});

test('웹 폴백 플러그인은 던지지 않고 빈 결과를 준다', async () => {
  assert.deepEqual(await new AppBridgeWeb().recognizeText(), { items: [] });
});

test('iOS 네이티브가 recognizeText 를 열고 Vision 으로 기기 안에서 읽는다', () => {
  const swift = readFileSync(join(ROOT, 'template/bridge/ios/Sources/AppBridgePlugin/AppBridgePlugin.swift'), 'utf8');
  assert.match(swift, /CAPPluginMethod\(name: "recognizeText", returnType: CAPPluginReturnPromise\)/);
  assert.match(swift, /@objc func recognizeText\(_ call: CAPPluginCall\)/);
  assert.match(swift, /import Vision/);
  assert.match(swift, /VNRecognizeTextRequest\(\)/);
  assert.match(swift, /"y": Double\(1 - box\.maxY\)/, 'y 를 위에서부터로 뒤집지 않았다');
  assert.doesNotMatch(swift.slice(swift.indexOf('func recognizeText'), swift.indexOf('cgOrientation(_ o')), /URLSession|URLRequest/, '사진을 밖으로 보낸다');
});
