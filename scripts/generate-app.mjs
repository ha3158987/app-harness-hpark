#!/usr/bin/env node
// generate-app.mjs — app.config.json → build/<slug> Capacitor 8 프로젝트 생성/패치
//
// 단일 진실 공급원(apps/<slug>/app.config.json)에서 빌드 가능한 Capacitor 프로젝트를
// 결정론적으로 만든다. 재실행 안전(idempotent): 이미 있으면 갱신만 한다.
//
// 사용:
//   node scripts/generate-app.mjs --slug <slug> [--platform android|ios|both]
//                                 [--skip-install] [--skip-sync]
//
// 이 스크립트는 빌드 머신(Android: 어디서나 / iOS: macOS+Xcode)에서 build-* 스킬이 호출한다.

import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, writeFileSync, readFileSync, rmSync,
  readdirSync, copyFileSync, statSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, runtimeConfig, WIRED_PROVIDERS } from './lib/config.mjs';
import { LOCALES, resolveLocalized, baseLocaleOf } from './lib/i18n.mjs';
import { appResourcesFilesAnchor, stripLprojRefs, rewriteKnownRegions } from './lib/pbxproj.mjs';
import { authSetup, needsOAuthReturnScheme, usesNativeApple } from './lib/auth-setup.mjs';
import { manifestWithUrlSchemes, plistWithUrlSchemes } from './lib/url-schemes.mjs';
import { manifestWithAllowBackup, manifestWithoutPermission, permissionsToRemove, NOTIFICATION_ICON_NAME } from './lib/android-manifest.mjs';
import {
  appLinkHosts, appLinkWarnings, hasExplicitAppLinks, wellKnownHosts,
  patchAndroidDeepLinks, patchIosDeepLinks,
} from './lib/app-links.mjs';
import { log, fail } from './lib/log.mjs';
import { hasNativeLaunch, patchNativeLaunchMotion } from './lib/native-launch.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const IS_MAC = process.platform === 'darwin';

// ── 기능 → npm 플러그인 매핑 ────────────────────────────────────────────────
// 셸 기본기(어떤 앱이든 셸 동작에 필요): 항상 설치.
const BASE_PLUGINS = [
  '@capacitor/core',
  '@capacitor/app',          // 라이프사이클 + appUrlOpen(딥링크) + 백버튼
  '@capacitor/splash-screen',
  '@capacitor/status-bar',
  '@capacitor/keyboard',
  '@capacitor/browser',      // 외부 링크 in-app 브라우저
  '@capacitor/app-launcher', // 외부 링크 시스템 브라우저/스킴 열기
  '@capacitor/network',      // 오프라인 감지 → 에러 화면
  '@capacitor/device',
  '@capacitor/preferences',
  '@capacitor-community/safe-area', // 노치/펀치홀/제스처바 안전영역 CSS 변수 주입 + edge-to-edge
];
// 기능 토글 → 추가 플러그인 (브릿지 SDK 의 capability/메서드와 1:1)
const FEATURE_PLUGINS = {
  // iOS 에서 @capacitor/push-notifications 는 APNs 토큰만 준다. FCM 백엔드용 FCM 토큰은
  // @capacitor-community/fcm 로 취득한다(Android 는 push-notifications 가 이미 FCM 토큰 반환).
  push: ['@capacitor/push-notifications', '@capacitor-community/fcm'],
  share: ['@capacitor/share'],
  camera: ['@capacitor/camera'],
  biometric: ['@aparajita/capacitor-biometric-auth'],
  secureStorage: ['@aparajita/capacitor-secure-storage'],
  localNotification: ['@capacitor/local-notifications'],
  haptics: ['@capacitor/haptics'],
  clipboard: ['@capacitor/clipboard'],
  geolocation: ['@capacitor/geolocation'],
  // 음성 입력(STT). 브릿지 메서드를 거치지 않고 웹이 플러그인을 이름으로 직접 잡는다
  // (registerPlugin('SpeechRecognition') — 팝챗 src/lib/voiceInput.ts). 그래서 브릿지 SDK
  // 재배포 없이 셸 재빌드만으로 켜진다. Android RECORD_AUDIO·RecognitionService <queries> 는
  // 플러그인 자체 매니페스트가 머지되므로 여기서 패치하지 않는다(iOS 문구만 아래 IOS_USAGE).
  speechRecognition: ['@capacitor-community/speech-recognition'],
  // 기기 SQLite — 데이터 원본을 기기에 두는 오프라인 우선 앱용. 브릿지 sqlite* 메서드가 동적 import 한다.
  sqlite: ['@capacitor-community/sqlite'],
};
// npm 으로 자동 설치하지 않고 사람에게 안내만 하는 기능 (현재 없음 — 전부 자동 배선).
const MANUAL_FEATURES = {};

// 레포 안에서 유지하는 로컬 Capacitor 플러그인 → template/ 하위 경로.
// 공식/커뮤니티 플러그인이 없어 우리가 직접 짠 것들만 여기 온다. npm 에 올리지 않고
// build/<slug>/package.json 에 file: 절대경로로 박는다(브릿지와 같은 방식).
const LOCAL_PLUGINS = {
  '@aipia-team/capacitor-adbrix': ['template', 'plugins', 'adbrix', 'plugin'],
};

function localPluginPath(pkg) {
  const seg = LOCAL_PLUGINS[pkg];
  return seg ? `file:${join(ROOT, ...seg)}` : null;
}

// 패키지 버전 해석: 로컬 플러그인은 file: 경로, 공식 @capacitor/* 는 코어와 같은 메이저(^8),
// 커뮤니티/벤더 SDK 는 메이저가 코어와 다르므로 'latest' 로 npm 이 호환 버전을 고르게 한다.
// 단, 메이저를 코어에 맞춰 올리는 커뮤니티 플러그인은 ^8 로 묶는다 — 'latest' 로 두면 그쪽이 Capacitor 9 용
// 메이저를 내는 순간 peer 충돌로 npm install 이 멈춘다(2027-01-01 secure-storage 9.0.0 에서 실제로 멈췄다).
const CORE_MAJOR_PLUGINS = new Set([
  '@aparajita/capacitor-secure-storage',
  '@capacitor-community/sqlite',
  '@capacitor-community/safe-area',
]);
function versionFor(pkg) {
  return localPluginPath(pkg) || (pkg.startsWith('@capacitor/') || CORE_MAJOR_PLUGINS.has(pkg) ? '^8.0.0' : 'latest');
}

// iOS Info.plist 권한 사용 설명 문구 (기능 켜질 때만 주입). 누락 시 iOS 가 권한 요청 즉시 크래시.
// 값은 문자열(모든 언어 공통) 또는 로케일 맵({ 'en': '…', 'ko-KR': '…' }) 둘 다 가능하다.
// 앱별로 다르게 써야 하면 config 의 ios.usageDescriptions 로 plist 키 단위 덮어쓴다.
// 번역 원칙: 한국어 원문의 의미를 바꾸지 않는다(용도 + 왜 필요한지). 각 스토어의 심사 기준상
// "무엇에 쓰는지"가 문장에 남아야 한다 — 짧게 줄이려고 용도를 지우지 마라.
const IOS_USAGE = {
  camera: {
    NSCameraUsageDescription: {
      'en': 'Camera access is required to take photos.',
      'ko-KR': '사진 촬영을 위해 카메라 접근이 필요합니다.',
      'ja-JP': '写真を撮影するためにカメラへのアクセスが必要です。',
      'zh-Hant': '拍攝照片需要使用相機權限。',
      'th-TH': 'ต้องเข้าถึงกล้องเพื่อถ่ายภาพ',
      'id-ID': 'Akses kamera diperlukan untuk mengambil foto.',
      'es-419': 'Se necesita acceso a la cámara para tomar fotos.',
      'pt-BR': 'O acesso à câmera é necessário para tirar fotos.',
    },
    NSPhotoLibraryUsageDescription: {
      'en': 'Photo library access is required to select photos.',
      'ko-KR': '사진 선택을 위해 사진 보관함 접근이 필요합니다.',
      'ja-JP': '写真を選択するために写真ライブラリへのアクセスが必要です。',
      'zh-Hant': '選擇照片需要使用照片圖庫權限。',
      'th-TH': 'ต้องเข้าถึงคลังรูปภาพเพื่อเลือกรูปภาพ',
      'id-ID': 'Akses galeri foto diperlukan untuk memilih foto.',
      'es-419': 'Se necesita acceso a la fototeca para seleccionar fotos.',
      'pt-BR': 'O acesso à biblioteca de fotos é necessário para selecionar fotos.',
    },
    NSPhotoLibraryAddUsageDescription: {
      'en': 'Photo library access is required to save photos.',
      'ko-KR': '사진 저장을 위해 사진 보관함 접근이 필요합니다.',
      'ja-JP': '写真を保存するために写真ライブラリへのアクセスが必要です。',
      'zh-Hant': '儲存照片需要使用照片圖庫權限。',
      'th-TH': 'ต้องเข้าถึงคลังรูปภาพเพื่อบันทึกรูปภาพ',
      'id-ID': 'Akses galeri foto diperlukan untuk menyimpan foto.',
      'es-419': 'Se necesita acceso a la fototeca para guardar fotos.',
      'pt-BR': 'O acesso à biblioteca de fotos é necessário para salvar fotos.',
    },
  },
  geolocation: {
    NSLocationWhenInUseUsageDescription: {
      'en': 'Location access is required to provide location-based features.',
      'ko-KR': '위치 기반 기능을 위해 위치 접근이 필요합니다.',
      'ja-JP': '位置情報を利用した機能のために位置情報へのアクセスが必要です。',
      'zh-Hant': '提供以位置為基礎的功能需要使用位置權限。',
      'th-TH': 'ต้องเข้าถึงตำแหน่งที่ตั้งเพื่อให้บริการฟีเจอร์ที่อิงตำแหน่ง',
      'id-ID': 'Akses lokasi diperlukan untuk menyediakan fitur berbasis lokasi.',
      'es-419': 'Se necesita acceso a la ubicación para ofrecer funciones basadas en la ubicación.',
      'pt-BR': 'O acesso à localização é necessário para oferecer recursos baseados em localização.',
    },
  },
  // 둘 다 필요하다 — 음성 인식(SFSpeechRecognizer)과 마이크 녹음(AVAudioEngine)은 별개 권한이다.
  speechRecognition: {
    NSMicrophoneUsageDescription: {
      'en': 'Microphone access is required to write messages with your voice.',
      'ko-KR': '음성으로 메시지를 입력하기 위해 마이크 접근이 필요합니다.',
      'ja-JP': '音声でメッセージを入力するためにマイクへのアクセスが必要です。',
      'zh-Hant': '以語音輸入訊息需要使用麥克風權限。',
      'th-TH': 'ต้องเข้าถึงไมโครโฟนเพื่อพิมพ์ข้อความด้วยเสียง',
      'id-ID': 'Akses mikrofon diperlukan untuk menulis pesan dengan suara.',
      'es-419': 'Se necesita acceso al micrófono para escribir mensajes con tu voz.',
      'pt-BR': 'O acesso ao microfone é necessário para escrever mensagens com a sua voz.',
    },
    NSSpeechRecognitionUsageDescription: {
      'en': 'Speech recognition is used to turn your voice into message text.',
      'ko-KR': '음성을 메시지 텍스트로 바꾸기 위해 음성 인식을 사용합니다.',
      'ja-JP': '音声をメッセージのテキストに変換するために音声認識を使用します。',
      'zh-Hant': '使用語音辨識將您的語音轉換為訊息文字。',
      'th-TH': 'ใช้การรู้จำเสียงเพื่อแปลงเสียงของคุณเป็นข้อความ',
      'id-ID': 'Pengenalan ucapan digunakan untuk mengubah suara Anda menjadi teks pesan.',
      'es-419': 'Se usa el reconocimiento de voz para convertir tu voz en el texto del mensaje.',
      'pt-BR': 'O reconhecimento de fala é usado para transformar a sua voz em texto da mensagem.',
    },
  },
  biometric: {
    NSFaceIDUsageDescription: {
      'en': 'Face ID is used to verify your identity.',
      'ko-KR': '본인 확인을 위해 Face ID 를 사용합니다.',
      'ja-JP': '本人確認のために Face ID を使用します。',
      'zh-Hant': '使用 Face ID 驗證您的身分。',
      'th-TH': 'ใช้ Face ID เพื่อยืนยันตัวตนของคุณ',
      'id-ID': 'Face ID digunakan untuk memverifikasi identitas Anda.',
      'es-419': 'Se usa Face ID para verificar tu identidad.',
      'pt-BR': 'O Face ID é usado para verificar sua identidade.',
    },
  },
};
// 갤러리 저장(AppBridge.saveImageToGallery)은 기능 플래그와 무관하게 항상 제공되므로 기본 주입한다.
const IOS_USAGE_ALWAYS = {
  NSPhotoLibraryAddUsageDescription: {
    'en': 'Photo library access is required to save captured images.',
    'ko-KR': '캡쳐 이미지 저장을 위해 사진 보관함 접근이 필요합니다.',
    'ja-JP': 'キャプチャした画像を保存するために写真ライブラリへのアクセスが必要です。',
    'zh-Hant': '儲存擷取的圖片需要使用照片圖庫權限。',
    'th-TH': 'ต้องเข้าถึงคลังรูปภาพเพื่อบันทึกรูปภาพที่จับภาพไว้',
    'id-ID': 'Akses galeri foto diperlukan untuk menyimpan gambar hasil tangkapan.',
    'es-419': 'Se necesita acceso a la fototeca para guardar las imágenes capturadas.',
    'pt-BR': 'O acesso à biblioteca de fotos é necessário para salvar as imagens capturadas.',
  },
};

/** 문자열 | 로케일 맵 → { base, map } (base = 이 앱의 기본 문구 언어 값) */
function asLocalized(value, baseLocale) {
  if (value == null) return null;
  if (typeof value === 'string') return { base: value, map: null };
  return { base: value[baseLocale] ?? value.en ?? Object.values(value)[0], map: { ...value } };
}

/**
 * 이 앱에 실제로 들어갈 iOS 권한 문구 전체 → { <plist 키>: { base, map } }.
 * 기본 Info.plist(patchIosUsageStrings)와 로케일 리소스(patchIosLocalizations)가 **같은 목록**을
 * 쓰도록 한 곳에 모은다. 갈라두면 로케일 파일에만 있고 기본에는 없는 키가 생긴다.
 */
function collectIosUsage(cfg) {
  const baseLocale = baseLocaleOf(cfg);
  const out = {};
  for (const feat of Object.keys(IOS_USAGE)) {
    if (cfg.features[feat] === true || cfg.features[feat]?.enabled) {
      for (const [k, v] of Object.entries(IOS_USAGE[feat])) out[k] = asLocalized(v, baseLocale);
    }
  }
  for (const [k, v] of Object.entries(IOS_USAGE_ALWAYS)) {
    if (!out[k]) out[k] = asLocalized(v, baseLocale);
  }
  // ATT: 하네스가 기본 문구를 주지 않는다(실제 용도와 다른 문구 출시 방지) — config 값만 쓴다.
  if (attEnabled(cfg)) {
    const att = cfg.localized?.attUsageDescription
      ?? asLocalized(cfg.tracking?.att?.usageDescription, baseLocale);
    if (att && typeof att.base === 'string' && att.base.trim() !== '') {
      out.NSUserTrackingUsageDescription = { base: att.base.trim(), map: att.map };
    }
  }
  // 앱별 오버라이드(config ios.usageDescriptions)가 최우선.
  for (const [k, v] of Object.entries(cfg.localized?.iosUsage ?? {})) out[k] = v;
  return out;
}

// ATT 활성 여부. tracking.att.enabled 가 정본이고, 어트리뷰션 벤더만 켜둔 예전 config 는
// 하위호환으로 함께 인정한다(그 경우 문구는 usageDescription 이 없으면 주입되지 않는다).
function attEnabled(cfg) {
  return !!(cfg.tracking?.att?.enabled || cfg.marketing?.attribution?.provider);
}

// 마케팅 SDK: 자동 배선(npm 설치)되는 벤더 → 패키지. WIRED_PROVIDERS 와 일치.
const MARKETING_PLUGINS = {
  attribution: {
    appsflyer: ['appsflyer-capacitor-plugin'],
    // Adbrix 는 공식 Capacitor 플러그인이 없다(2026-08 npm/GitHub/공식문서 전수 확인).
    // 그래서 하네스가 직접 유지하는 로컬 플러그인을 쓴다 → LOCAL_PLUGINS 참조.
    adbrix: ['@aipia-team/capacitor-adbrix'],
  },
};

// 인증 플러그인 + 규칙 판정은 scripts/lib/auth-setup.mjs 가 정본이다 (doctor.mjs 도 같은 걸 쓴다).

// 인앱결제: 상품이 있으면 IAP 플러그인 설치. 디지털 재화 결제는 스토어 IAP 강제.
const IAP_PLUGIN = ['cordova-plugin-purchase'];
function iapSetup(cfg) {
  const products = cfg.iap?.products || [];
  const plugins = [];
  const warnings = [];
  if (products.length) {
    IAP_PLUGIN.forEach((p) => plugins.push(p));
    if (!cfg.iap?.verifyEndpoint) {
      warnings.push('iap.verifyEndpoint 누락 — 영수증 검증/지갑 적립 백엔드 URL 이 필요합니다(보안상 필수).');
    }
    for (const p of products) {
      if (!p.storeId) {
        warnings.push(`iap.products "${p.id}" 에 storeId 없음 — id 를 스토어 상품ID 로 간주합니다.`);
      }
    }
  }
  return { plugins, warnings };
}

// 베이크 전용 시크릿을 환경변수에서 읽어 주입한다. 절대 source config/레포에 두지 않는다.
// 슬러그별 우선: APPSFLYER_DEV_KEY_<SLUG대문자_하이픈→언더스코어> → 없으면 APPSFLYER_DEV_KEY
function envFor(slug, base) {
  const perSlug = `${base}_${slug.toUpperCase().replace(/-/g, '_')}`;
  return process.env[perSlug] ?? process.env[base] ?? null;
}

// 마케팅 플러그인 목록 + 미배선 벤더 경고 수집
function marketingSetup(cfg) {
  const plugins = [];
  const warnings = [];
  for (const cat of ['attribution', 'analytics', 'crm']) {
    const provider = cfg.marketing?.[cat]?.provider;
    if (!provider) continue;
    const wired = (WIRED_PROVIDERS[cat] || []).includes(provider);
    if (wired) {
      (MARKETING_PLUGINS[cat]?.[provider] || []).forEach((p) => plugins.push(p));
    } else {
      warnings.push(`marketing.${cat} = "${provider}" — 아직 자동 배선 안 됨. 슬롯만 생성됨. ` +
        `벤더 SDK 수동 설치 + 브릿지 핸들러 연결 필요 (docs/20-REFERENCES.md).`);
    }
  }
  return { plugins, warnings };
}

// 베이크 전용 config: 런타임 config + 환경변수 시크릿(키). 네이티브 번들에만 들어가고
// (build/ 는 gitignore) www 폴백엔 키를 넣지 않는다.
function bakedConfig(cfg, rc) {
  const baked = structuredClone(rc);
  const ap = cfg.marketing?.attribution;
  if (ap?.provider === 'adbrix') {
    const appKey = envFor(cfg.slug, 'ADBRIX_APP_KEY');
    const secretKey = envFor(cfg.slug, 'ADBRIX_SECRET_KEY');
    baked.marketing.attribution.adbrix = {
      appKey: appKey || null,
      secretKey: secretKey || null,
    };
    if (!appKey || !secretKey) {
      log.warn('ADBRIX_APP_KEY / ADBRIX_SECRET_KEY 환경변수 없음 — Adbrix 는 키 없이 빌드되어 ' +
        '런타임 비활성(어트리뷰션 미수집). 키 주입 후 재실행하면 활성화된다.');
    }
  }
  if (ap?.provider === 'appsflyer') {
    const devKey = envFor(cfg.slug, 'APPSFLYER_DEV_KEY');
    const iosAppId = envFor(cfg.slug, 'APPSFLYER_IOS_APP_ID'); // iOS App Store 숫자 ID
    baked.marketing.attribution.appsflyer = {
      devKey: devKey || null,
      iosAppId: iosAppId || null,
    };
    if (!devKey) {
      log.warn('APPSFLYER_DEV_KEY 환경변수 없음 — AppsFlyer 는 키 없이 빌드되어 런타임 비활성. ' +
        '실제 어트리뷰션 동작하려면 키 주입 후 재실행.');
    }
  }
  return baked;
}

function parseArgs(argv) {
  const a = { platform: IS_MAC ? 'both' : 'android', skipInstall: false, skipSync: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--slug') a.slug = argv[++i];
    else if (v === '--platform') a.platform = argv[++i];
    else if (v === '--skip-install') a.skipInstall = true;
    else if (v === '--skip-sync') a.skipSync = true;
    else if (v === '--local') a.local = argv[++i]; // 로컬 dev 서버 URL(예: http://192.168.1.37:3001). cleartext+ATS 자동 허용.
    else if (v === '--release') a.release = true; // 릴리즈 빌드 — 스토어 요건 검증을 치명적으로 승격
  }
  if (!a.slug) fail('--slug <slug> 필요');
  if (a.local && !/^https?:\/\//.test(a.local)) fail('--local 은 http(s):// 로 시작하는 전체 URL 이어야 함');
  if (a.local && a.release) fail('--local 과 --release 는 함께 쓸 수 없다 — --local 은 dev 전용(cleartext+ATS)이라 스토어 제출 금지');
  if (!['android', 'ios', 'both'].includes(a.platform)) fail(`--platform 은 android|ios|both`);
  return a;
}

// 재귀 디렉터리 복사. node:fs 의 cpSync 는 한글/비ASCII 경로 + Windows 확장경로(\\?\)에서
// EIO 를 내는 버그가 있어 직접 구현한다.
function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src)) {
    const s = join(src, entry);
    const d = join(dst, entry);
    if (statSync(s).isDirectory()) copyDir(s, d);
    else copyFileSync(s, d);
  }
}

function run(cmd, args, cwd) {
  log.dim(`$ ${cmd} ${args.join(' ')}`);
  // Windows 에서 npm/npx 는 .cmd 래퍼라 shell:true 가 필요하다(.cmd 는 shell 없이 spawn 불가).
  // DEP0190 경고가 뜨지만 동작엔 문제 없다. args 는 우리가 생성하는 고정값이라 주입 위험 없음.
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

// capacitor.config.json 을 config 로부터 생성.
// 핵심 결정: server.url = startUrl (원격 웹을 그대로 로드). 오프라인/에러 셸은 webDir(www)에 둔다.
//   셸은 브릿지 플러그인이 '메인 화면 + 연결 계열 오류'일 때만 ?from=&home= 을 붙여 띄운다
//   (Android OfflineShellWebViewClient · iOS OfflineShellNavigationProxy). server.errorPath 는 일부러 넣지 않는다 —
//   Android 는 HTTP 4xx/5xx 에도 갈아 끼워 웹의 404·점검 화면을 덮고, iOS 는 탐색 취소(-999)에도 띄우며,
//   둘 다 실패 주소를 넘기지 않아 딥링크 목적지를 잃는다(test/offline-shell.test.mjs 가 지킨다).
//
// web.source="bundled" 는 예외다: 웹 빌드가 webDir(www) 자체이고 server.url 을 넣지 않는다 → Capacitor 가
//   로컬(https://localhost · capacitor://localhost)에서 띄우므로 네트워크 없이 뜬다. allowNavigation 은 그대로 둔다
//   (허용 도메인으로의 최상위 이동만 셸 안에서 연다). --local 은 bundled 앱에서도 dev 서버를 원격 로드한다(라이브 개발용).
function buildCapacitorConfig(cfg, opts = {}) {
  const isDark = cfg.theme.statusBarStyle === 'dark';
  // 로컬 dev 모드: 평문 http 로컬 서버를 로드하려면 cleartext + mixedContent 허용이 필요하다.
  // 프로덕션(원격 https) 빌드는 그대로 cleartext:false 를 유지한다(dev 전용 완화).
  const local = !!opts.local;
  const bundled = cfg.web?.source === 'bundled' && !local;
  return {
    appId: cfg.appId,
    appName: cfg.appName,
    webDir: 'www',
    // 앱 WebView UA 에 표식 추가 → 서버가 "앱에서 온 요청"을 판별(SSR 가격/결제 분기, anti-steering).
    //   감지: User-Agent 에 "HarnessApp/<slug>" 포함. 클라이언트는 AppBridge.isNative 사용.
    appendUserAgent: `HarnessApp/${cfg.slug}/${cfg.version.name}+${cfg.version.code}${hasNativeLaunch(cfg) ? " PopchatLaunch/1" : ""}`,
    // 원격 서비스를 직접 로드. allowNavigation 으로 화이트리스트 도메인만 셸 내부 탐색 허용.
    server: {
      ...(bundled ? {} : { url: cfg.startUrl }),
      cleartext: local,
      allowNavigation: cfg.navigation.allowedDomains,
    },
    plugins: {
      SplashScreen: {
        launchShowDuration: hasNativeLaunch(cfg) ? 0 : (cfg.theme.splashDuration ?? 1500),
        backgroundColor: cfg.theme.splashBackground || cfg.theme.background,
        showSpinner: false,
        androidScaleType: 'CENTER_CROP',
      },
      StatusBar: {
        // light 스타일 = 밝은 배경 위 어두운 텍스트. Capacitor Style: 'LIGHT'|'DARK'
        style: isDark ? 'DARK' : 'LIGHT',
        backgroundColor: cfg.theme.background,
      },
      // resize:'none' — 키보드 리사이즈는 safe-area 플러그인이 담당한다(IME 표시 시 WebView 하단을 키보드 높이만큼 패딩).
      //   Capacitor Keyboard 가 여기에 또 resize(native/body)하면 이중 축소 → 입력바가 화면 위로 튄다. onKeyboard 이벤트는 유지.
      Keyboard: { resize: 'none' },
      // 노치/펀치홀/제스처바 안전영역을 --safe-area-inset-* CSS 변수로 주입(Android env() 불안정 보완).
      // statusBarStyle/navigationBarStyle: edge-to-edge 에선 시스템바가 투명이라 아이콘 색을 theme 에 맞춰야 한다.
      //   plugin enum: LIGHT=밝은배경용 '어두운' 아이콘 / DARK=어두운배경용 '밝은' 아이콘 (theme.statusBarStyle 와 직결).
      //   단, 이 설정은 "구성 변경(다크모드 토글 등) 시 재적용"용이고, 앱 최초 시작 시 적용은
      //   네이티브 브릿지(AppBridgePlugin.load)가 담당한다(플러그인이 시작 시엔 적용 안 함).
      SafeArea: {
        statusBarStyle: isDark ? 'DARK' : 'LIGHT',
        navigationBarStyle: isDark ? 'DARK' : 'LIGHT',
      },
      // Capacitor v8 내장 SystemBars 의 인셋 처리를 끈다(safe-area 플러그인 요구사항).
      //   안 끄면 Capacitor 와 safe-area 플러그인이 IME(키보드) 인셋을 이중 적용 → 키보드 열 때
      //   WebView 뷰포트가 붕괴(innerHeight 급감, visualViewport=0)해 입력창이 화면 위로 튄다(Android 실기기).
      SystemBars: { insetsHandling: 'disable' },
      ...(cfg.features.push ? { PushNotifications: { presentationOptions: ['badge', 'sound', 'alert'] } } : {}),
      // Android 로컬 알림 작은 아이콘. apps/<slug>/notification_icon.(xml|png) 이 있을 때만 넣는다 —
      //   없으면 플러그인 기본(ⓘ 모양)이 나온다. 파일 복사는 patchAndroidNotificationIcon.
      ...(cfg.features.localNotification && notificationIconSource(cfg) ? {
        LocalNotifications: {
          smallIcon: NOTIFICATION_ICON_NAME,
          ...(cfg.android?.notificationIconColor ? { iconColor: cfg.android.notificationIconColor } : {}),
        },
      } : {}),
      // 기기 SQLite. iOS 기본 위치(Documents)는 파일 앱 공유·iCloud 백업 대상이라 Library 아래로 옮긴다.
      //   암호화(SQLCipher)는 끈다 — 키 관리가 따로 필요하고, 동기화 페이로드 암호화는 웹(앱 로직)의 몫이다.
      ...(cfg.features.sqlite ? {
        CapacitorSQLite: {
          iosDatabaseLocation: 'Library/CapacitorDatabase',
          iosIsEncryption: false,
          androidIsEncryption: false,
        },
      } : {}),
    },
    // iOS edge-to-edge: 'never' 로 WKWebView 콘텐츠를 세이프에어리어 밖(노치/상태바·홈인디케이터 밑)까지 확장.
    //   'always'(구값) = 콘텐츠를 세이프에어리어 안쪽으로 인셋 → 상/하단에 네이티브 배경(다크=검정)이 노출됨(검은 띠).
    //   웹은 viewport-fit=cover + env(safe-area-inset-*)/--safe-area-inset-* 로 콘텐츠 패딩을 직접 처리해야 가림이 없다.
    ios: { contentInset: 'never' },
    // adjustMarginsForEdgeToEdge:'disable' — Capacitor 의 edge-to-edge 마진 자동 보정을 끄고 safe-area 플러그인에 위임한다.
    //   (미지정 시 Capacitor 가 시스템바 마진을 추가로 넣어 safe-area 플러그인의 인셋 처리와 충돌.)
    android: { allowMixedContent: local, adjustMarginsForEdgeToEdge: 'disable' },
  };
}

/** apps/<slug>/notification_icon.xml(벡터) 또는 .png — 있으면 경로, 없으면 null. */
function notificationIconSource(cfg) {
  for (const ext of ['xml', 'png']) {
    const p = join(ROOT, 'apps', cfg.slug, `notification_icon.${ext}`);
    if (existsSync(p)) return p;
  }
  return null;
}

// config.android 로 켜는 손질(선언한 앱만 바뀐다): 알림 작은 아이콘 · 자동 백업 · 안 쓰는 권한 빼기.
function patchAndroidOptions(buildDir, cfg) {
  const main = join(buildDir, 'android', 'app', 'src', 'main');
  const manifest = join(main, 'AndroidManifest.xml');
  if (!existsSync(manifest)) return;

  const icon = cfg.features.localNotification ? notificationIconSource(cfg) : null;
  if (icon) {
    const dir = join(main, 'res', 'drawable');
    mkdirSync(dir, { recursive: true });
    for (const ext of ['xml', 'png']) rmSync(join(dir, `${NOTIFICATION_ICON_NAME}.${ext}`), { force: true });
    copyFileSync(icon, join(dir, `${NOTIFICATION_ICON_NAME}.${icon.endsWith('.xml') ? 'xml' : 'png'}`));
    log.ok(`android 알림 아이콘: drawable/${NOTIFICATION_ICON_NAME}`);
  }

  const before = readFileSync(manifest, 'utf8');
  let xml = before;
  if (typeof cfg.android?.allowBackup === 'boolean') xml = manifestWithAllowBackup(xml, cfg.android.allowBackup);
  const removed = permissionsToRemove(cfg.android);
  for (const p of removed) xml = manifestWithoutPermission(xml, p);
  if (xml !== before) {
    writeFileSync(manifest, xml);
    log.ok(`AndroidManifest: ${[
      typeof cfg.android?.allowBackup === 'boolean' ? `allowBackup=${cfg.android.allowBackup}` : null,
      removed.length ? `권한 제거 ${removed.map((p) => p.replace('android.permission.', '')).join('·')}` : null,
    ].filter(Boolean).join(', ')}`);
  }
}

function pluginsFor(cfg) {
  const set = new Set(BASE_PLUGINS);
  if (cfg.features.deepLink) set.add('@capacitor/app'); // 이미 base 에 있음, 명시
  for (const [feat, pkgs] of Object.entries(FEATURE_PLUGINS)) {
    if (cfg.features[feat]) pkgs.forEach((p) => set.add(p));
  }
  marketingSetup(cfg).plugins.forEach((p) => set.add(p));
  // platform 없이 호출한다 — plugins 는 provider 로만 결정되고(lib/auth-setup.mjs 의
  // AUTH_NATIVE_PLUGINS), platform 은 storeBlockers 판정에만 쓰이는데 여기선 쓰지 않는다.
  authSetup(cfg).plugins.forEach((p) => set.add(p));
  iapSetup(cfg).plugins.forEach((p) => set.add(p));
  // iOS ATT(추적동의) 플러그인. tracking.att 로 독립 제어하되, 어트리뷰션 벤더가 켜져 있으면
  // 예전 config(tracking 블록 없음)도 그대로 동작하도록 하위호환 유지.
  if (attEnabled(cfg)) set.add('capacitor-plugin-app-tracking-transparency');
  // Firebase Remote Config — 강제 업데이트 1차 소스 + 범용 원격 설정.
  // peer 로 firebase JS SDK 를 요구하지만 그건 플러그인의 웹 구현용이고, 셸은 네이티브만 쓴다.
  if (cfg.firebase?.enabled && cfg.firebase?.remoteConfig) {
    set.add('@capacitor-firebase/remote-config');
  }
  // 크래시 리포트(@sentry/capacitor)는 프레임워크 형제(@sentry/react|vue|angular)를 peer 로 요구하므로
  // 하네스가 자동설치하지 않는다 — 웹 앱이 자기 프레임워크에 맞춰 설치(docs/06-INTEGRATION.md). 브릿지는 graceful.
  return [...set];
}

// 빌드 디렉터리 package.json (없을 때만 생성). 플러그인 + 로컬 브릿지 의존성 선언.
/**
 * 기존 build 의 package.json 을 config 가 요구하는 플러그인 목록과 맞춘다.
 *
 * 왜 필요한가: 예전엔 build 가 이미 있으면 package.json 을 통째로 건너뛰었다. 그래서 config 에서
 * 기능을 새로 켜도(예: tracking.att.enabled) 그 플러그인이 영원히 설치되지 않았다.
 * 크래시가 아니라 **조용한 무동작**으로 나타나 원인을 찾기 어렵다 — 브릿지가 플러그인 import 에
 * 실패하면 'unavailable' 을 돌려주고 넘어가므로 로그에도 잘 안 남는다.
 *
 * **추가만 하고 삭제하지 않는다.** 사람이 손으로 넣은 의존성(벤더 SDK 등)을 날리지 않기 위해서다.
 * 기능을 껐을 때 남는 잉여 플러그인은 앱 용량만 늘 뿐 동작을 깨지 않는다 — capability 플래그가
 * off 라 브릿지가 호출하지 않는다.
 */
function reconcilePackageJson(buildDir, cfg, plugins) {
  const file = join(buildDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // 손상됐으면 새로 쓰는 편이 낫다.
    log.warn('build/package.json 을 읽을 수 없어 새로 생성한다');
    scaffoldPackageJson(buildDir, cfg, plugins);
    return;
  }
  const deps = pkg.dependencies || (pkg.dependencies = {});

  // 브릿지는 절대경로 file: 라 레포를 옮기면 깨진다 — 매번 현재 경로로 맞춘다.
  const bridgePath = `file:${join(ROOT, 'template', 'bridge')}`;
  const changed = [];
  if (deps['@ha3158987/harness-bridge'] !== bridgePath) {
    deps['@ha3158987/harness-bridge'] = bridgePath;
    changed.push('@ha3158987/harness-bridge(경로 갱신)');
  }
  for (const p of plugins) {
    const local = localPluginPath(p);
    if (local) {
      // 로컬 플러그인도 절대경로 file: 이라 브릿지와 같은 이유로 매번 맞춘다.
      if (deps[p] !== local) { deps[p] = local; changed.push(`${p}(경로 갱신)`); }
    } else if (!deps[p]) {
      deps[p] = versionFor(p); changed.push(p);
    }
  }
  // 플랫폼/CLI 는 scaffold 와 동일 규칙으로 보강
  for (const [p, v] of [['@capacitor/cli', '^8.0.0'], ['@capacitor/android', '^8.0.0']]) {
    if (!deps[p]) { deps[p] = v; changed.push(p); }
  }
  if (IS_MAC && !deps['@capacitor/ios']) { deps['@capacitor/ios'] = '^8.0.0'; changed.push('@capacitor/ios'); }

  if (!changed.length) {
    log.ok(`package.json: config 와 일치 (플러그인 ${plugins.length}개)`);
    return;
  }
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
  log.ok(`package.json: 누락 의존성 ${changed.length}개 추가 — ${changed.join(', ')}`);
  log.dim('  (기존 의존성은 삭제하지 않는다 — 수동 추가분 보호)');
}

function scaffoldPackageJson(buildDir, cfg, plugins) {
  const file = join(buildDir, 'package.json');
  const deps = {};
  for (const p of plugins) deps[p] = versionFor(p);
  deps['@capacitor/cli'] = '^8.0.0';
  // 플랫폼은 cap add 시점에 결정되지만 의존성으로 미리 선언
  deps['@capacitor/android'] = '^8.0.0';
  if (IS_MAC) deps['@capacitor/ios'] = '^8.0.0';
  // 공유 브릿지 (커스텀 Capacitor 플러그인 + JS SDK) — 로컬 file: 의존성
  deps['@ha3158987/harness-bridge'] = `file:${join(ROOT, 'template', 'bridge')}`;

  const pkg = {
    name: `app-${cfg.slug}`,
    version: cfg.version.name,
    private: true,
    dependencies: deps,
  };
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
  log.ok(`package.json (${plugins.length} base/feature 플러그인 + @ha3158987/harness-bridge)`);
}

// ── 네이티브 딥링크 / 권한 배선 ────────────────────────────────────────────
// 유니버설/앱 링크(patchAndroidDeepLinks · patchIosDeepLinks)와 그 호스트 판정은 lib/app-links.mjs 가 정본이다.
// 호스트 = navigation.appLinkDomains(명시) → 없으면 navigation.allowedDomains 전체(하위호환). features.deepLink 일 때만.

// features.push: Android 13+ 알림 런타임 권한을 명시 선언한다.
// firebase-messaging(23.0.6+) AAR 매니페스트 머지에 암묵 의존하면 라이브러리
// 버전에 따라 조용히 빠질 수 있다 — 권한이 없으면 requestPermissions 가
// 프롬프트 없이 거부되어 "알림이 안 오는데 에러도 없는" 상태가 된다.
function patchAndroidPushPermission(buildDir) {
  const manifest = join(buildDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!existsSync(manifest)) return;
  let xml = readFileSync(manifest, 'utf8');
  if (xml.includes('android.permission.POST_NOTIFICATIONS')) return; // idempotent
  const perm =
`    <!-- harness-push: Android 13+ 알림 권한 (generate-app 자동 주입) -->
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
`;
  const appTag = xml.indexOf('<application');
  if (appTag === -1) return;
  xml = xml.slice(0, appTag) + perm.trimEnd() + '\n\n    ' + xml.slice(appTag);
  writeFileSync(manifest, xml);
  log.ok('AndroidManifest: POST_NOTIFICATIONS (push)');
}

// ── 캐릭터 대화 알림 (features.pushConversation · Android) ────────────────────
// 캐릭터 선톡을 "사람이 보낸 메시지"처럼 — MessagingStyle + 대화 숏컷(알림 설정의 "대화" 섹션).
// 전제: BE 가 Android 에 **data-only 메시지**(android.notification 없음)를 보낼 때만 아래 서비스가
// 그린다. notification 메시지는 FCM SDK 가 종전대로 그린다(아이콘·채널만 meta-data 로 맞춘다).
//
// ★ 서비스 충돌 해소: @capacitor/push-notifications 가 com.google.firebase.MESSAGING_EVENT 를 받는
//   MessagingService 를 매니페스트에 등록한다. FCM 은 그 액션을 받는 서비스 **하나만** 호출하므로
//   우리 서비스를 그냥 추가하면 플러그인이 토큰(onNewToken)·포그라운드 수신 이벤트를 잃는다.
//   → 플러그인 서비스를 **상속**하고(대화 키가 없으면 super 로 넘겨 종전 동작 유지, 토큰 전달은 상속),
//     매니페스트 머저 `tools:node="remove"` 로 플러그인 항목을 빼고 우리 것만 등록한다. Gradle 무변경.
// ★ Kotlin 아님: 앱 모듈(app/build.gradle)에 kotlin-android 플러그인이 없다(MainActivity 도 .java).
//   플러그인 추가 = Gradle 변경이라 Java 로 작성한다.
// ★ 탭 라우팅: 플러그인 handleOnNewIntent 는 extras 에 "google.message_id" 가 있을 때만 data 로 묶어
//   pushNotificationActionPerformed 를 쏜다(브릿지가 data.url 로 딥링크). FCM SDK 가 notification 메시지
//   탭 인텐트에 넣는 것과 같은 모양 — data 전부 + google.message_id — 으로 extras 를 만든다.
const PUSH_CONVERSATION_CHANNEL_ID = 'character_messages';
const PUSH_CONVERSATION_MARK = 'harness-push-conversation';
// 우리가 상속·대체하는 플러그인 서비스. 플러그인 버전이 올라가 이름이 바뀌면 상속도 remove 도 조용히
// 깨지므로, node_modules 의 플러그인 매니페스트에서 MESSAGING_EVENT 를 받는 실제 서비스명을 읽어 대조한다.
const PUSH_PLUGIN_SERVICE = 'com.capacitorjs.plugins.pushnotifications.MessagingService';

function assertPushPluginService(buildDir) {
  const manifest = join(buildDir, 'node_modules', '@capacitor', 'push-notifications', 'android', 'src', 'main', 'AndroidManifest.xml');
  if (!existsSync(manifest)) {
    fail(`pushConversation: ${manifest} 가 없다 — @capacitor/push-notifications 가 설치돼야 서비스 상속을 검증할 수 있다(--skip-install 이면 먼저 설치).`);
  }
  const xml = readFileSync(manifest, 'utf8');
  const services = [...xml.matchAll(/<service\b[^>]*android:name="([^"]+)"[\s\S]*?<\/service>/g)]
    .filter((m) => m[0].includes('com.google.firebase.MESSAGING_EVENT'))
    .map((m) => m[1]);
  if (services.length !== 1 || services[0] !== PUSH_PLUGIN_SERVICE) {
    fail(`pushConversation: @capacitor/push-notifications 의 FCM 서비스가 예상(${PUSH_PLUGIN_SERVICE})과 다르다 — 받음: ${JSON.stringify(services)}. ` +
      'CharacterMessagingService 의 상속 대상과 매니페스트 tools:node="remove" 대상을 generate-app.mjs 에서 같이 갱신하라.');
  }
}

function androidConversationServiceJava(cfg) {
  return `package ${cfg.appId};

// ${PUSH_CONVERSATION_MARK}: generate-app 자동 생성 (features.pushConversation). 손으로 고치지 마라 — 재생성 시 덮어쓴다.
// 상세: docs/12-PUSH-NOTIFICATIONS.md §7

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.os.Build;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.graphics.drawable.IconCompat;
import com.google.firebase.messaging.RemoteMessage;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Collections;
import java.util.Map;

public class CharacterMessagingService extends ${PUSH_PLUGIN_SERVICE} {
    private static final String TAG = "CharacterMessaging";
    static final String CHANNEL_ID = "${PUSH_CONVERSATION_CHANNEL_ID}";
    private static final String[] REQUIRED = { "characterId", "characterName", "avatarUrl", "conversationId", "title", "body", "url" };
    private static final int AVATAR_PX = 256;
    private static final int AVATAR_TIMEOUT_MS = 5000;

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> data = message.getData();
        if (message.getNotification() == null && hasAll(data)) {
            try {
                showConversation(message, data);
                return; // 우리가 그렸다 — 플러그인으로 넘기지 않는다.
            } catch (Exception e) {
                Log.w(TAG, "conversation notification failed, falling back to plugin", e);
            }
        }
        super.onMessageReceived(message);
    }

    private static boolean hasAll(Map<String, String> data) {
        for (String k : REQUIRED) {
            String v = data.get(k);
            if (v == null || v.trim().isEmpty()) return false;
        }
        return true;
    }

    // 채널은 첫 data-only 메시지 수신 시점에 만들어진다. notification 메시지(FCM SDK 가 그림)가 먼저 오면
    // default_notification_channel_id 가 가리키는 채널이 아직 없어 SDK 폴백 채널로 뜬다 — 웹이
    // PushNotifications.createChannel({ id: "character_messages" }) 로 미리 만들어 두면 해소된다.
    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID,
                ctx.getString(R.string.harness_push_channel_character_messages), NotificationManager.IMPORTANCE_HIGH);
        nm.createNotificationChannel(ch);
    }

    private void showConversation(RemoteMessage message, Map<String, String> data) {
        ensureChannel(this);
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
            Log.i(TAG, "notifications disabled — skip");
            return;
        }
        String characterId = data.get("characterId");
        String characterName = data.get("characterName");
        String conversationId = data.get("conversationId");
        String body = data.get("body");
        int notificationId = conversationId.hashCode(); // 같은 대화 = 같은 알림(교체)

        Bitmap avatarBitmap = downloadAvatar(data.get("avatarUrl"));
        if (avatarBitmap == null) avatarBitmap = initialsAvatar(characterName);
        IconCompat avatar = IconCompat.createWithBitmap(circle(avatarBitmap));

        Person character = new Person.Builder()
                .setKey(characterId).setName(characterName).setIcon(avatar).setImportant(true).build();
        Person me = new Person.Builder().setKey("me").setName(getString(R.string.app_name)).build();

        Intent tap = tapIntent(message, data);
        ShortcutInfoCompat shortcut = new ShortcutInfoCompat.Builder(this, characterId)
                .setShortLabel(characterName).setLongLabel(characterName)
                .setIcon(avatar).setPerson(character).setLongLived(true)
                .setCategories(Collections.singleton("android.shortcut.conversation"))
                .setIntent(new Intent(tap))
                .build();
        try {
            ShortcutManagerCompat.pushDynamicShortcut(this, shortcut);
        } catch (Exception e) {
            Log.w(TAG, "pushDynamicShortcut failed", e); // 숏컷 없이도 알림은 뜬다(대화 섹션에만 안 올라감)
        }

        PendingIntent content = PendingIntent.getActivity(this, notificationId, tap,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.MessagingStyle style = new NotificationCompat.MessagingStyle(me)
                .addMessage(body, System.currentTimeMillis(), character);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setStyle(style)
                .setShortcutId(characterId)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setSmallIcon(R.drawable.ic_stat_push)
                .setLargeIcon(avatarBitmap)
                .setContentTitle(data.get("title"))
                .setContentText(body)
                .setContentIntent(content)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .build();
        NotificationManagerCompat.from(this).notify(notificationId, n);
    }

    // FCM SDK 가 notification 메시지 탭에 쓰는 인텐트와 같은 모양: 런처 Activity + data 전부 + google.message_id.
    private Intent tapIntent(RemoteMessage message, Map<String, String> data) {
        Intent i = new Intent(this, MainActivity.class);
        i.setAction(Intent.ACTION_MAIN);
        i.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        for (Map.Entry<String, String> e : data.entrySet()) i.putExtra(e.getKey(), e.getValue());
        String id = message.getMessageId();
        i.putExtra("google.message_id", id != null ? id : String.valueOf(System.currentTimeMillis()));
        return i;
    }

    private static Bitmap downloadAvatar(String url) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(AVATAR_TIMEOUT_MS);
            conn.setReadTimeout(AVATAR_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) return null;
            try (InputStream in = conn.getInputStream()) {
                Bitmap raw = BitmapFactory.decodeStream(in);
                if (raw == null) return null;
                return Bitmap.createScaledBitmap(raw, AVATAR_PX, AVATAR_PX, true);
            }
        } catch (Exception e) {
            Log.w(TAG, "avatar download failed: " + e.getMessage());
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // 다운로드 실패 시: 이름 첫 글자를 흰색으로 올린 단색 원.
    private static Bitmap initialsAvatar(String name) {
        Bitmap bmp = Bitmap.createBitmap(AVATAR_PX, AVATAR_PX, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        float hue = (Math.abs(name.hashCode()) % 360);
        p.setColor(Color.HSVToColor(new float[] { hue, 0.45f, 0.75f }));
        c.drawCircle(AVATAR_PX / 2f, AVATAR_PX / 2f, AVATAR_PX / 2f, p);
        p.setColor(Color.WHITE);
        p.setTextSize(AVATAR_PX * 0.5f);
        p.setTextAlign(Paint.Align.CENTER);
        String initial = name.substring(0, name.offsetByCodePoints(0, 1));
        Rect b = new Rect();
        p.getTextBounds(initial, 0, initial.length(), b);
        c.drawText(initial, AVATAR_PX / 2f, AVATAR_PX / 2f - b.exactCenterY(), p);
        return bmp;
    }

    private static Bitmap circle(Bitmap src) {
        int size = Math.min(src.getWidth(), src.getHeight());
        Bitmap out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(out);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        c.drawCircle(size / 2f, size / 2f, size / 2f, p);
        p.setXfermode(new android.graphics.PorterDuffXfermode(android.graphics.PorterDuff.Mode.SRC_IN));
        c.drawBitmap(src, (size - src.getWidth()) / 2f, (size - src.getHeight()) / 2f, p);
        return out;
    }
}
`;
}

function patchAndroidPushConversation(buildDir, cfg) {
  const androidDir = join(buildDir, 'android');
  if (!existsSync(androidDir)) return;
  assertPushPluginService(buildDir);
  const main = join(androidDir, 'app', 'src', 'main');
  const resDir = join(main, 'res');

  // 1) 서비스 소스 (항상 덮어쓴다 — 생성물이다)
  const javaDir = join(main, 'java', ...cfg.appId.split('.'));
  mkdirSync(javaDir, { recursive: true });
  writeFileSync(join(javaDir, 'CharacterMessagingService.java'), androidConversationServiceJava(cfg), 'utf8');

  // 2) 채널 이름 문자열. values/strings.xml 은 patchAndroidLocalizations 가 app_name 만 손대므로 별도 파일.
  mkdirSync(join(resDir, 'values'), { recursive: true });
  writeFileSync(join(resDir, 'values', 'harness_push.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    `<!-- ${PUSH_CONVERSATION_MARK}: generate-app 자동 생성 -->\n<resources>\n` +
    '    <string name="harness_push_channel_character_messages">캐릭터 메시지</string>\n' +
    '</resources>\n', 'utf8');

  // 3) 상태바 아이콘 자리. 안드로이드 알림 small icon 은 **24dp 흰색 실루엣(알파만)** 이어야 한다 —
  //    컬러 앱 아이콘을 넣으면 흰 네모로 뭉개진다. 디자인 에셋이 올 때까지 단색 원형 벡터로 컴파일만 되게 한다.
  //    앱 아이콘에서 자동 생성하지 않는다(의도적). 이미 파일이 있으면(디자인 반영) 건드리지 않는다.
  const drawableDir = join(resDir, 'drawable');
  mkdirSync(drawableDir, { recursive: true });
  const icon = join(drawableDir, 'ic_stat_push.xml');
  if (!existsSync(icon)) {
    writeFileSync(icon,
      '<?xml version="1.0" encoding="utf-8"?>\n' +
      `<!-- ${PUSH_CONVERSATION_MARK}: 임시 플레이스홀더(단색 원). 디자인 에셋(24dp 흰색 실루엣)으로 교체할 것 -->\n` +
      '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n' +
      '    android:width="24dp" android:height="24dp"\n' +
      '    android:viewportWidth="24" android:viewportHeight="24">\n' +
      '    <path android:fillColor="#FFFFFFFF"\n' +
      '        android:pathData="M12,2a10,10 0 1,0 0,20a10,10 0 1,0 0,-20z"/>\n' +
      '</vector>\n', 'utf8');
    log.warn('android drawable/ic_stat_push.xml: 임시 단색 원 — 디자인 에셋(24dp 흰색 실루엣) 필요');
  }

  // 4) app/build.gradle: firebase-messaging 컴파일 가시성. @capacitor/push-notifications 와
  //    @capacitor-community/fcm 은 firebase-messaging 을 `implementation`(비노출)으로만 들고 있어
  //    앱 모듈이 FirebaseMessagingService/RemoteMessage 를 못 본다 → 상속하려면 선언이 필요하다.
  //    플러그인과 같은 버전·같은 해석 규칙(firebaseMessagingVersion ?: 25.0.1)이라 APK 내용은 불변.
  const gradleFile = join(androidDir, 'app', 'build.gradle');
  if (existsSync(gradleFile) && !readFileSync(gradleFile, 'utf8').includes(PUSH_CONVERSATION_MARK)) {
    const snippet =
`
// ${PUSH_CONVERSATION_MARK}: CharacterMessagingService 가 FirebaseMessagingService 를 상속하기 위한
// 컴파일 가시성. 플러그인(@capacitor/push-notifications)과 같은 버전 규칙 — APK 에 새 라이브러리는 안 들어간다.
dependencies {
    implementation "com.google.firebase:firebase-messaging:\${project.hasProperty('firebaseMessagingVersion') ? rootProject.ext.firebaseMessagingVersion : '25.0.1'}"
}
`;
    writeFileSync(gradleFile, readFileSync(gradleFile, 'utf8') + snippet, 'utf8');
    log.ok('android/app/build.gradle: firebase-messaging 컴파일 의존성 (pushConversation)');
  }

  // 5) 매니페스트: 플러그인 서비스 제거 + 우리 서비스 등록 + FCM 기본 아이콘/채널 meta-data
  const manifest = join(main, 'AndroidManifest.xml');
  if (!existsSync(manifest)) return;
  let xml = readFileSync(manifest, 'utf8');
  if (xml.includes(PUSH_CONVERSATION_MARK)) { log.ok('AndroidManifest: 캐릭터 대화 알림 (이미 적용)'); return; }
  if (!xml.includes('xmlns:tools=')) {
    xml = xml.replace('<manifest xmlns:android="http://schemas.android.com/apk/res/android"',
      '<manifest xmlns:android="http://schemas.android.com/apk/res/android"\n    xmlns:tools="http://schemas.android.com/tools"');
  }
  const block =
`
        <!-- ${PUSH_CONVERSATION_MARK}: 캐릭터 대화 알림 (generate-app 자동 주입, features.pushConversation) -->
        <!-- 플러그인 서비스는 머지에서 제거하고, 그것을 상속한 우리 서비스만 MESSAGING_EVENT 를 받는다 -->
        <service android:name="${PUSH_PLUGIN_SERVICE}" tools:node="remove" />
        <service android:name=".CharacterMessagingService" android:exported="false">
            <intent-filter>
                <action android:name="com.google.firebase.MESSAGING_EVENT" />
            </intent-filter>
        </service>
        <!-- notification 메시지(FCM SDK 가 그림)도 같은 아이콘·채널을 쓰게 한다 -->
        <meta-data android:name="com.google.firebase.messaging.default_notification_icon"
            android:resource="@drawable/ic_stat_push" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id"
            android:value="${PUSH_CONVERSATION_CHANNEL_ID}" />
`;
  const close = xml.lastIndexOf('</application>');
  if (close === -1) return;
  xml = xml.slice(0, close) + block.replace(/^\n/, '') + '    ' + xml.slice(close);
  writeFileSync(manifest, xml, 'utf8');
  log.ok(`AndroidManifest: CharacterMessagingService + 채널 ${PUSH_CONVERSATION_CHANNEL_ID} + 기본 아이콘 (pushConversation)`);
}

// ── 딥링크 도메인 증명 파일 (.well-known) ──────────────────────────────────
// Universal Link(iOS) / App Link(Android) 는 **앱 설정만으로는 동작하지 않는다.**
// 도메인이 "이 앱을 신뢰한다"고 선언하는 파일 2개를 웹이 서빙해야 한다.
// 앱 쪽(entitlements / intent-filter)은 위 patch* 가 자동으로 넣지만, 이 파일들은
// 웹 레포 소관이라 하네스가 직접 배치할 수 없다 → build/<slug>/well-known/ 에 만들어 두고
// 웹에 옮기는 방법을 안내한다. 신규 앱이 손으로 JSON 을 짜다 틀리는 것을 막는 게 목적이다.

// Apple 팀 ID 해석: config → 환경변수. 조직 공통값이라 보통 환경변수 하나로 전 앱이 해결된다.
// FASTLANE_DEV_TEAM_ID 는 이미 fastlane 이 쓰는 이름이라 그대로 재사용한다(중복 설정 방지).
function resolveAppleTeamId(cfg) {
  return cfg.ios?.teamId
    || process.env.APPLE_TEAM_ID
    || process.env.FASTLANE_DEV_TEAM_ID
    || null;
}

// AASA/assetlinks 를 서빙해야 하는 실제 호스트 목록은 lib/app-links.mjs 의 wellKnownHosts() —
// navigation.appLinkDomains(명시)면 그 목록, 없으면 시작 호스트 + 와일드카드 아닌 allowedDomains.

// 같은 호스트를 선언한 **모든** 앱을 모은다.
// 한 도메인의 증명 파일은 그 도메인을 쓰는 앱 전부를 인가해야 한다 — dev/stage/prod 를
// 따로 쓰면 나중에 배포한 파일이 앞선 앱을 덮어 링크가 조용히 깨진다.
// (Poptale 의 AASA 도 한 파일에 prod/stage/dev 3개 appID 가 들어 있다.)
function collectAppsByHost(repoRoot) {
  const byHost = new Map(); // host → [{ appId, teamId, fps }]
  const appsDir = join(repoRoot, 'apps');
  if (!existsSync(appsDir)) return byHost;
  for (const slug of readdirSync(appsDir)) {
    let c;
    try {
      c = loadConfig(repoRoot, slug);
    } catch {
      continue; // 잘못된/미완성 config 는 조용히 건너뛴다 — 남의 앱 때문에 내 빌드가 죽지 않게
    }
    if (!c.features?.deepLink) continue;
    const entry = {
      appId: c.appId,
      teamId: resolveAppleTeamId(c),
      fps: c.android?.sha256CertFingerprints || [],
    };
    for (const host of wellKnownHosts(c)) {
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(entry);
    }
  }
  return byHost;
}

function writeWellKnown(buildDir, cfg) {
  const outDir = join(buildDir, 'well-known');
  const byHost = collectAppsByHost(ROOT);
  const myHosts = wellKnownHosts(cfg);
  const missing = new Set();
  let wrote = 0;

  for (const host of myHosts) {
    const apps = byHost.get(host) || [];
    const withTeam = apps.filter((a) => a.teamId);
    const withFps = apps.filter((a) => a.fps.length);
    const hostDir = join(outDir, host);

    // (1) apple-app-site-association — **확장자 없는 파일**. paths:["*"] = 모든 경로를 앱으로.
    if (withTeam.length) {
      const ids = [...new Set(withTeam.map((a) => `${a.teamId}.${a.appId}`))];
      const aasa = {
        applinks: {
          apps: [],
          details: ids.map((appID) => ({ appID, paths: ['*'] })),
        },
        // 앱↔웹 비밀번호 공유(iOS 자동 로그인). 있어서 손해 없고 없으면 기능이 안 붙는다.
        webcredentials: { apps: ids },
      };
      mkdirSync(hostDir, { recursive: true });
      writeFileSync(join(hostDir, 'apple-app-site-association'), JSON.stringify(aasa, null, 2) + '\n');
      log.ok(`${host}/apple-app-site-association — 앱 ${ids.length}개: ${ids.join(', ')}`);
      wrote++;
    } else {
      missing.add('Apple 팀 ID — config 의 ios.teamId 또는 환경변수 APPLE_TEAM_ID / FASTLANE_DEV_TEAM_ID');
    }

    // (2) assetlinks.json — 지문이 없으면 만들지 않는다. 틀린 지문을 배포하면 검증이 조용히
    //     실패해 링크가 브라우저로 열리는데, 파일이 없는 것보다 디버깅이 더 어렵다.
    if (withFps.length) {
      const assetlinks = withFps.map((a) => ({
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: a.appId,
          sha256_cert_fingerprints: a.fps,
        },
      }));
      mkdirSync(hostDir, { recursive: true });
      writeFileSync(join(hostDir, 'assetlinks.json'), JSON.stringify(assetlinks, null, 2) + '\n');
      log.ok(`${host}/assetlinks.json — 앱 ${withFps.length}개`);
      wrote++;
      for (const a of withFps) {
        if (a.fps.length === 1) {
          log.warn(`${a.appId} 지문이 1개다 — Play 앱 서명을 쓰면 업로드 키 + Play 앱 서명 키 ` +
            '2개가 모두 필요하다. 1개만 등록하면 App Link 검증이 조용히 실패한다.');
        }
      }
    } else {
      missing.add('Android SHA-256 지문 — config 의 android.sha256CertFingerprints ' +
        '(Play Console > 앱 > 설정 > 앱 서명 에서 업로드 키·앱 서명 키 2개)');
    }
  }

  if (missing.size) {
    log.warn('딥링크 도메인 증명 파일을 일부 만들지 못했다. 없으면 링크가 앱이 아니라 ' +
      '브라우저로 열린다(에러 없이 조용히):');
    missing.forEach((m) => log.warn(`  · ${m}`));
  }

  // 웹에 옮기는 방법 안내 — 하네스는 웹 레포를 모르므로 여기서부터는 사람의 몫이다.
  if (wrote) {
    log.info('각 호스트의 웹 서비스가 아래 경로로 서빙해야 한다:');
    log.dim('  <웹루트>/.well-known/apple-app-site-association   ← 확장자 없음, Content-Type: application/json');
    log.dim('  <웹루트>/.well-known/assetlinks.json');
    log.dim(`  생성물: ${outDir}/<host>/`);
    log.dim('  ⚠️ 리다이렉트 없이 200 이어야 하고, 인증 미들웨어에서 제외해야 한다(크롤러는 비로그인).');
    log.dim('  ⚠️ 한 호스트를 여러 앱(dev/stage/prod)이 쓰면 이 파일 하나에 전부 들어 있다 — ' +
      '앱별로 따로 올리지 말 것(덮어쓰면 다른 앱 링크가 깨진다).');
  }
}

// 기능별 iOS 권한 사용 설명 문구 주입. 누락 시 권한 요청 시점에 iOS 가 크래시한다.
function patchIosUsageStrings(buildDir, cfg) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (!existsSync(plistFile)) return;
  let xml = readFileSync(plistFile, 'utf8');
  // ATT: 추적 사용 설명 문구. 없으면 ATT 호출 시 iOS 가 크래시한다.
  // 기본 문구를 하네스가 제공하지 않는 이유 — 앱마다 실제 용도가 다른데 기본값이 그대로 출시되면
  // "표기한 목적과 실제 용도가 다른" 상태가 된다(Poptale 사례). config 로 강제한다.
  if (attEnabled(cfg)) {
    const desc = cfg.tracking?.att?.usageDescription;
    if (!(typeof desc === 'string' && desc.trim() !== '')) {
      if (cfg.tracking?.att?.enabled) {
        // loadConfig 가 이미 막지만, tracking 블록을 우회해 들어온 경우의 최종 방어선.
        fail('tracking.att.enabled=true 인데 tracking.att.usageDescription 이 비어 있음 — ' +
          'Info.plist 문구 없이 ATT 를 켜면 권한 요청 시점에 iOS 가 크래시한다.');
      } else {
        // 하위호환 경로(어트리뷰션 벤더만 켜둔 예전 config): 문구를 임의로 만들지 않고 경고만.
        log.warn('ATT 플러그인은 설치되지만 NSUserTrackingUsageDescription 이 없다 — ' +
          'tracking.att.usageDescription 을 채워라. 없으면 ATT 호출 시 크래시한다.');
      }
    }
  }
  // 기본 Info.plist 에는 **기본 로케일 값**만 넣는다. 언어별 값은 <code>.lproj/InfoPlist.strings
  // 가 덮어쓴다(patchIosLocalizations). 로케일 미선언 앱은 기본 로케일이 ko-KR 이라 지금과 동일.
  const add = Object.fromEntries(
    Object.entries(collectIosUsage(cfg)).map(([k, v]) => [k, v.base]));
  const entries = Object.entries(add).filter(([k]) => !xml.includes(`<key>${k}</key>`));
  if (!entries.length) return;
  const block = entries.map(([k, v]) => `\t<key>${k}</key>\n\t<string>${escXml(v)}</string>`).join('\n');
  const close = xml.lastIndexOf('</dict>');
  if (close === -1) return;
  xml = xml.slice(0, close) + block + '\n' + xml.slice(close);
  writeFileSync(plistFile, xml);
  log.ok(`iOS Info.plist: 권한 사용 설명 ${entries.length}개 주입`);
}

// ── 다국어(로케일) 리소스 ───────────────────────────────────────────────────
// 여기서 만드는 파일들은 **하네스 100% 소유 생성물**이라 재실행 때마다 통째로 덮어쓴다.
// (Info.plist 본문의 "없으면 추가, 있으면 안 고침" 규칙과 다르다 — 로케일을 늘렸는데 반영이
//  안 되면 곧바로 심사 사고이고, 사람이 손댈 이유가 없는 파일이라 덮어쓰기가 안전하다.)

/** Info.plist(XML) 값 이스케이프. 번역 문구에 &, <, > 가 들어오면 plist 가 깨진다. */
function escXml(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/** .strings 값 이스케이프 (백슬래시·따옴표·개행) */
function escStrings(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
/** Android string 리소스 이스케이프 (XML 엔티티 + 아포스트로피/따옴표) */
function escAndroid(v) {
  return String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
/**
 * strings.xml 의 app_name / title_activity_main 만 값으로 갱신한다(없으면 추가).
 * 치환자를 **함수**로 넘긴다 — 문자열이면 앱 이름 속 `$1` `$&` 가 캡처 그룹으로 해석돼 깨진다.
 */
function setAndroidStrings(xml, value) {
  let out = xml;
  for (const key of ['app_name', 'title_activity_main']) {
    const re = new RegExp(`(<string name="${key}">)[\\s\\S]*?(</string>)`);
    if (re.test(out)) out = out.replace(re, (m, open, close) => `${open}${value}${close}`);
    else out = out.replace('</resources>', `    <string name="${key}">${value}</string>\n</resources>`);
  }
  return out;
}

const GENERATED_NOTE = 'generate-app 생성물 — 직접 고치지 마라(재생성 시 덮어씀). 원본: apps/<slug>/app.config.json';

/**
 * 지원 목록에서 빠진 로케일 디렉터리를 지운다. **아는 로케일 이름만** 지운다 —
 * values-night / values-v26 / Base.lproj 처럼 우리가 만들지 않은 디렉터리는 건드리지 않는다.
 */
function pruneStaleLocaleDirs(parent, supported, dirNameOf, fileName) {
  const keep = new Set(supported.map(dirNameOf));
  const removed = [];
  const kept = [];
  for (const loc of Object.keys(LOCALES)) {
    const name = dirNameOf(loc);
    if (keep.has(name)) continue;
    const dir = join(parent, name);
    const file = join(dir, fileName);
    if (!existsSync(file)) continue;
    // **우리가 쓴 파일만** 지운다 — 판정은 생성물 주석(GENERATED_NOTE). 사람이 만든 로케일
    // 리소스를 지원 목록에서 뺐다고 지워버리면 복구가 안 된다.
    if (!readFileSync(file, 'utf8').includes(GENERATED_NOTE)) { kept.push(name); continue; }
    rmSync(file, { force: true });
    // 디렉터리는 비었을 때만 지운다(같은 폴더의 다른 리소스 보존).
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    else kept.push(name);
    removed.push(name);
  }
  if (removed.length) log.warn(`지원 목록에서 빠진 로케일 리소스 제거: ${removed.join(', ')}`);
  if (kept.length) {
    // 안드로이드는 res/ 아래를 전부 자동 컴파일하고, iOS 도 사람이 pbxproj 에 걸어 뒀을 수 있다.
    // 우리가 안 지운 게 남아 있다는 사실은 조용히 넘기면 안 된다 — 지원 목록과 실제 앱이 어긋난다.
    log.warn(`지원 목록에 없지만 하네스 생성물이 아니라 남겨 둔 로케일 리소스: ${[...new Set(kept)].join(', ')} — ` +
      '앱에는 계속 포함된다. 필요 없으면 직접 지워라.');
  }
}

// 로케일 비활성(supported: []) 정리.
// ⚠️ **하네스가 만든 흔적이 있을 때만 지운다.** locales 를 한 번도 안 쓴 앱(기존 5개 중 다수)에서
// 무조건 돌면, 사람이 손으로 넣은 로케일 설정을 generate-app 한 번에 날려버린다.
// 판정 근거: pbxproj 는 하네스 고정 ID, locales_config.xml 은 생성물 주석(GENERATED_NOTE).
function disableIosLocalizations(buildDir, plistFile) {
  const pbx = join(buildDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  if (!existsSync(pbx)) return;
  const before = readFileSync(pbx, 'utf8');
  if (!/FC0{18}C0[0-9A-F]{2} \/\* InfoPlist\.strings/.test(before)) return; // 하네스 배선 없음 → 남의 것
  let txt = stripLprojRefs(before);
  txt = rewriteKnownRegions(txt, { drop: Object.values(LOCALES).map((v) => v.ios), ensure: ['en'] });
  if (txt !== before) { writeFileSync(pbx, txt); log.warn('iOS project.pbxproj: 로케일 배선 제거(locales 비활성)'); }
  const plist = readFileSync(plistFile, 'utf8');
  const after = plist.replace(/\t<key>CFBundleLocalizations<\/key>\s*\n\t<array>[\s\S]*?<\/array>\n/, '');
  if (after !== plist) { writeFileSync(plistFile, after); log.warn('iOS Info.plist: CFBundleLocalizations 제거(locales 비활성)'); }
}

function disableAndroidLocalesConfig(buildDir, resDir) {
  const cfgFile = join(resDir, 'xml', 'locales_config.xml');
  if (!existsSync(cfgFile)) return;
  if (!readFileSync(cfgFile, 'utf8').includes(GENERATED_NOTE)) return; // 사람이 만든 파일 → 안 건드린다
  rmSync(cfgFile, { force: true });
  log.warn('android locales_config.xml 제거(locales 비활성)');
  const manifest = join(buildDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!existsSync(manifest)) return;
  const before = readFileSync(manifest, 'utf8');
  const after = before.replace(/\n\s*android:localeConfig="@xml\/locales_config"/, '');
  if (after !== before) { writeFileSync(manifest, after); log.warn('AndroidManifest: android:localeConfig 제거(locales 비활성)'); }
}

/**
 * iOS 다국어: <code>.lproj/InfoPlist.strings + Info.plist CFBundleLocalizations + pbxproj 등록.
 * pbxproj 등록을 빼먹으면 .lproj 가 번들에 안 들어가 **조용히 무시된다**(빌드는 성공한다).
 */
function patchIosLocalizations(buildDir, cfg) {
  const supported = cfg.locales?.supported ?? [];
  const appDir = join(buildDir, 'ios', 'App', 'App');
  const plistFile = join(appDir, 'Info.plist');
  if (!existsSync(plistFile)) return;

  // 0) 지원 목록에서 빠진 로케일 리소스 제거. Base.lproj 는 우리 것이 아니라 건드리지 않는다.
  pruneStaleLocaleDirs(appDir, supported, (l) => `${LOCALES[l].ios}.lproj`, 'InfoPlist.strings');
  // 로케일을 통째로 껐다면 pbxproj 참조와 CFBundleLocalizations 도 걷어낸다.
  // **참조만 남으면 삭제된 파일을 가리켜 iOS 빌드가 실패한다** (켤 때보다 끌 때가 더 위험하다).
  if (!supported.length) { disableIosLocalizations(buildDir, plistFile); return; }

  const appName = cfg.localized?.appName ?? { base: cfg.appName, map: null };
  const usage = collectIosUsage(cfg);

  // 1) <code>.lproj/InfoPlist.strings
  for (const loc of supported) {
    const code = LOCALES[loc].ios;
    const dir = join(appDir, `${code}.lproj`);
    mkdirSync(dir, { recursive: true });
    const kv = {
      CFBundleDisplayName: resolveLocalized(appName, loc),
      CFBundleName: resolveLocalized(appName, loc),
      ...Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, resolveLocalized(v, loc)])),
    };
    const body = Object.entries(kv)
      .map(([k, v]) => `"${k}" = "${escStrings(v)}";`).join('\n');
    writeFileSync(join(dir, 'InfoPlist.strings'), `/* ${GENERATED_NOTE} */\n${body}\n`, 'utf8');
  }

  // 2) Info.plist CFBundleLocalizations — 매번 갱신(로케일을 늘리면 즉시 반영돼야 한다)
  let xml = readFileSync(plistFile, 'utf8');
  const arr = supported.map((l) => `\t\t<string>${LOCALES[l].ios}</string>`).join('\n');
  const block = `\t<key>CFBundleLocalizations</key>\n\t<array>\n${arr}\n\t</array>\n`;
  const re = /\t<key>CFBundleLocalizations<\/key>\s*\n\t<array>[\s\S]*?<\/array>\n/;
  if (re.test(xml)) {
    xml = xml.replace(re, block);
  } else {
    const close = xml.lastIndexOf('</dict>');
    if (close === -1) return;
    xml = xml.slice(0, close) + block + xml.slice(close);
  }
  writeFileSync(plistFile, xml);
  log.ok(`iOS Info.plist: CFBundleLocalizations ${supported.length}종 (${supported.map((l) => LOCALES[l].ios).join(', ')})`);

  patchIosLprojPbxproj(buildDir, supported);
}

/** .lproj/InfoPlist.strings 를 App 타깃 리소스로 등록 (PBXVariantGroup + knownRegions) */
function patchIosLprojPbxproj(buildDir, supported) {
  const pbx = join(buildDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  if (!existsSync(pbx)) return;
  let txt = readFileSync(pbx, 'utf8');
  // **스킵이 아니라 지우고 다시 넣는다.** 예전엔 이미 있으면 건너뛰었는데, 그러면 로케일을
  // 추가/삭제해도 기존 build 의 pbxproj 가 옛 목록에 머문다 — 빌드는 통과하는데 새 언어만
  // 번들에 없는(또는 지운 언어가 남는) 상태가 된다. 하네스 소유 항목이라 매번 재구성한다.
  txt = stripLprojRefs(txt);
  // 고정 24-hex ID (재실행 안전). GoogleService-Info.plist 등록과 같은 방식.
  const id = (sfx) => 'FC' + '0'.repeat(22 - sfx.length) + sfx;
  const VG = id('C0FF');        // PBXVariantGroup
  const BF = id('C0FE');        // PBXBuildFile
  const refs = supported.map((l, i) => ({ code: LOCALES[l].ios, ref: id('C0' + String(i + 1).padStart(2, '0')) }));

  let ok = true;
  const need = (cond) => { if (!cond) ok = false; };

  need(txt.includes('/* Begin PBXBuildFile section */'));
  txt = txt.replace('/* Begin PBXBuildFile section */\n',
    `/* Begin PBXBuildFile section */\n\t\t${BF} /* InfoPlist.strings in Resources */ = {isa = PBXBuildFile; fileRef = ${VG} /* InfoPlist.strings */; };\n`);

  need(txt.includes('/* Begin PBXFileReference section */'));
  const fileRefs = refs.map(({ code, ref }) =>
    `\t\t${ref} /* ${code} */ = {isa = PBXFileReference; lastKnownFileType = text.plist.strings; name = "${code}"; path = "${code}.lproj/InfoPlist.strings"; sourceTree = "<group>"; };`).join('\n');
  txt = txt.replace('/* Begin PBXFileReference section */\n',
    `/* Begin PBXFileReference section */\n${fileRefs}\n`);

  // PBXVariantGroup — 없으면 섹션째 만든다(Capacitor 템플릿엔 storyboard 용으로 이미 있다).
  const group = `\t\t${VG} /* InfoPlist.strings */ = {\n\t\t\tisa = PBXVariantGroup;\n\t\t\tchildren = (\n` +
    refs.map(({ code, ref }) => `\t\t\t\t${ref} /* ${code} */,`).join('\n') +
    `\n\t\t\t);\n\t\t\tname = InfoPlist.strings;\n\t\t\tsourceTree = "<group>";\n\t\t};\n`;
  if (txt.includes('/* Begin PBXVariantGroup section */')) {
    txt = txt.replace('/* Begin PBXVariantGroup section */\n', `/* Begin PBXVariantGroup section */\n${group}`);
  } else {
    need(txt.includes('/* End PBXResourcesBuildPhase section */'));
    txt = txt.replace('/* End PBXResourcesBuildPhase section */\n',
      `/* End PBXResourcesBuildPhase section */\n\n/* Begin PBXVariantGroup section */\n${group}/* End PBXVariantGroup section */\n`);
  }

  // **App 타깃**의 Resources 빌드 페이즈에 추가한다.
  // ⚠️ "파일에서 첫 PBXResourcesBuildPhase" 로 잡으면 안 된다 — 알림 확장(NotificationService)이
  // 있는 앱은 확장 패치가 자기 섹션을 앞에 끼워 넣어, .lproj 가 App.app 이 아니라 .appex 로 들어간다.
  // 빌드는 성공하는데 앱 번들엔 번역이 없는 상태가 된다(실기기 빌드에서 실제로 발생).
  const at = appResourcesFilesAnchor(txt);
  need(at !== -1);
  if (at !== -1) {
    txt = txt.slice(0, at) + `\n\t\t\t\t${BF} /* InfoPlist.strings in Resources */,` + txt.slice(at);
  }

  // knownRegions — supported 기준으로 **재구성**한다(추가만 하면 지운 로케일이 남는다).
  txt = rewriteKnownRegions(txt, {
    drop: Object.values(LOCALES).map((v) => v.ios),
    add: refs.map((r) => r.code),
    ensure: ['en'],
  });

  // App 그룹(children)에도 넣어 Xcode 에서 보이게 한다(빌드엔 영향 없음).
  const grpRe = /(\/\* App \*\/ = \{\n\t+isa = PBXGroup;\n\t+children = \()/;
  if (grpRe.test(txt)) txt = txt.replace(grpRe, `$1\n\t\t\t\t${VG} /* InfoPlist.strings */,`);

  // 치환이 실제로 반영됐는지 확인한다. 앵커 문자열은 맞았는데 삽입이 빠지는 경우
  // (개행/포맷 차이)를 잡지 못하면 또 "빌드는 되는데 번역이 없는" 상태가 된다.
  need(txt.includes(`${BF} /* InfoPlist.strings in Resources */ = {isa = PBXBuildFile;`));
  need(txt.includes(`${VG} /* InfoPlist.strings */ = {`));
  need((txt.match(/InfoPlist\.strings in Resources \*\/,/g) || []).length === 1);
  need(refs.every(({ code }) => txt.includes(`path = "${code}.lproj/InfoPlist.strings"`)));
  need(refs.every(({ code }) => new RegExp(`knownRegions = \\([\\s\\S]*?"${code.replace('-', '\\-')}"[\\s\\S]*?\\);`).test(txt)));
  if (!ok) {
    // 경고로 넘기면 **빌드는 성공하는데 번역만 없는** 앱이 나간다 — 사용자 기기에서야 발견된다.
    // 로케일을 선언한 이상 배선 실패는 빌드를 세우는 게 맞다(ATT 문구 누락과 같은 취급).
    fail('iOS project.pbxproj 에 InfoPlist.strings 를 등록하지 못했습니다(앵커 불일치) — ' +
      '이대로 두면 .lproj 가 앱 번들에 들어가지 않아 번역이 전부 사라집니다. ' +
      'build/<slug> 를 지우고 다시 생성하거나, Xcode 프로젝트 형식 변경 여부를 확인하세요.');
  }
  writeFileSync(pbx, txt);
  log.ok(`iOS project.pbxproj: InfoPlist.strings ${refs.length}종 등록(PBXVariantGroup + knownRegions)`);
}

/**
 * Android 다국어: values[-<locale>]/strings.xml + locales_config.xml(안드13+ 언어별 앱 설정).
 * 리소스 수식어 표기는 lib/i18n.mjs 가 정본 — values-id / values-zh 같은 표기는 조용히 무시된다.
 */
function patchAndroidLocalizations(buildDir, cfg) {
  const resDir = join(buildDir, 'android', 'app', 'src', 'main', 'res');
  if (!existsSync(resDir)) return;
  const appName = cfg.localized?.appName ?? { base: cfg.appName, map: null };

  // 1) 기본 values/strings.xml 의 app_name/title_activity_main 을 config 값으로 맞춘다.
  //    (지금까지는 cap add 시점 값에서 영영 갱신되지 않아, appName 을 바꿔도 반영되지 않았다.)
  const baseFile = join(resDir, 'values', 'strings.xml');
  if (existsSync(baseFile)) {
    let xml = readFileSync(baseFile, 'utf8');
    const before = xml;
    xml = setAndroidStrings(xml, escAndroid(appName.base));
    if (xml !== before) {
      writeFileSync(baseFile, xml);
      log.ok(`android values/strings.xml: app_name="${appName.base}"`);
    }
  }

  const supported = cfg.locales?.supported ?? [];
  // 지원 목록에서 빠진 values-* 제거. **안드로이드는 res/ 아래 디렉터리를 전부 자동 컴파일한다** —
  // 참조를 지우는 개념이 없어서, 남겨두면 지운 언어의 번역이 그대로 앱에 실려 나간다(iOS 보다 위험).
  // supported 가 비어도(로케일 선언을 통째로 뺀 경우) 수행해야 하므로 early return 앞에 둔다.
  pruneStaleLocaleDirs(resDir, supported, (l) => LOCALES[l].androidRes, 'strings.xml');
  if (!supported.length) { disableAndroidLocalesConfig(buildDir, resDir); return; }

  // 2) 로케일별 values-*/strings.xml (기본 폴백 values/ 는 위에서 default 값으로 채웠다)
  const written = [];
  for (const loc of supported) {
    const { androidRes } = LOCALES[loc];
    const dir = join(resDir, androidRes);
    mkdirSync(dir, { recursive: true });
    const v = escAndroid(resolveLocalized(appName, loc));
    const file = join(dir, 'strings.xml');
    // 우리가 만든 파일이면 통째로 재작성한다. 아니면(사람이 만든 로케일 리소스) **두 키만 갱신**한다 —
    // 덮어쓰면 그 로케일의 다른 번역이 통째로 사라진다.
    if (existsSync(file) && !readFileSync(file, 'utf8').includes(GENERATED_NOTE)) {
      writeFileSync(file, setAndroidStrings(readFileSync(file, 'utf8'), v));
    } else {
      writeFileSync(file,
        '<?xml version="1.0" encoding="utf-8"?>\n' +
        `<!-- ${GENERATED_NOTE} -->\n<resources>\n` +
        `    <string name="app_name">${v}</string>\n` +
        `    <string name="title_activity_main">${v}</string>\n` +
        '</resources>\n', 'utf8');
    }
    written.push(androidRes);
  }
  log.ok(`android 로케일 리소스: ${written.join(', ')}`);

  // 3) locales_config.xml + AndroidManifest android:localeConfig
  //    (안드13+ 시스템 설정의 "앱 언어" 목록. iOS CFBundleLocalizations 의 대응물.)
  const xmlDir = join(resDir, 'xml');
  mkdirSync(xmlDir, { recursive: true });
  writeFileSync(join(xmlDir, 'locales_config.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    `<!-- ${GENERATED_NOTE} -->\n` +
    '<locale-config xmlns:android="http://schemas.android.com/apk/res/android">\n' +
    supported.map((l) => `    <locale android:name="${LOCALES[l].androidTag}"/>`).join('\n') +
    '\n</locale-config>\n', 'utf8');

  const manifest = join(buildDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (existsSync(manifest)) {
    let mx = readFileSync(manifest, 'utf8');
    if (!mx.includes('android:localeConfig')) {
      mx = mx.replace(/<application\b/, '<application\n        android:localeConfig="@xml/locales_config"');
      writeFileSync(manifest, mx);
    }
    log.ok(`android locales_config.xml ${supported.length}종 + manifest localeConfig`);
  }
}

// 로컬 dev 모드(--local) 전용: 평문 http 로컬 서버 로드를 위해 ATS 예외를 주입한다.
// NSAllowsArbitraryLoads=true 는 dev 한정 완화 — 프로덕션(원격 https) 빌드엔 절대 주입하지 않는다.
function patchIosLocalAts(buildDir) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (!existsSync(plistFile)) return;
  let xml = readFileSync(plistFile, 'utf8');
  if (xml.includes('<key>NSAppTransportSecurity</key>')) return; // 이미 있으면 손대지 않음
  const block =
    '\t<key>NSAppTransportSecurity</key>\n' +
    '\t<dict>\n' +
    '\t\t<key>NSAllowsArbitraryLoads</key>\n' +
    '\t\t<true/>\n' +
    '\t</dict>';
  const close = xml.lastIndexOf('</dict>');
  if (close === -1) return;
  xml = xml.slice(0, close) + block + '\n' + xml.slice(close);
  writeFileSync(plistFile, xml);
  log.ok('iOS Info.plist: ATS 예외 주입(NSAllowsArbitraryLoads, dev 로컬 전용)');
}

// ── 인증 네이티브 배선 ──────────────────────────────────────────────────────
// OAuth 복귀용 커스텀 URL scheme(= appId) 등록 + Apple Sign In 엔타이틀먼트.

function patchAndroidAuthScheme(buildDir, cfg) {
  const manifest = join(buildDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!existsSync(manifest)) return;
  let xml = readFileSync(manifest, 'utf8');
  const MARK = 'harness-oauth';
  if (xml.includes(MARK)) return;
  const scheme = cfg.appId; // 예: kr.co.aipia.app://oauth/<provider>
  const filter =
`            <!-- ${MARK}: OAuth 복귀 커스텀 스킴 (generate-app 자동 주입) -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="${scheme}" />
            </intent-filter>
`;
  const actClose = xml.indexOf('</activity>');
  if (actClose === -1) return;
  xml = xml.slice(0, actClose) + filter + '        ' + xml.slice(actClose);
  writeFileSync(manifest, xml);
  log.ok(`AndroidManifest: OAuth URL scheme "${scheme}://"`);
}

function patchUrlSchemes(buildDir, schemes) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (existsSync(plistFile)) {
    writeFileSync(plistFile, plistWithUrlSchemes(readFileSync(plistFile, 'utf8'), schemes));
    log.ok(`iOS Info.plist: URL scheme ${schemes.join(', ')}`);
  }
  const manifest = join(buildDir, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (existsSync(manifest)) {
    writeFileSync(manifest, manifestWithUrlSchemes(readFileSync(manifest, 'utf8'), schemes));
    log.ok(`AndroidManifest: URL scheme ${schemes.join(', ')}`);
  }
}

function patchIosAuthScheme(buildDir, cfg) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (!existsSync(plistFile)) return;
  let xml = readFileSync(plistFile, 'utf8');
  if (xml.includes('CFBundleURLTypes')) return; // 이미 있으면 수동 병합 필요
  const scheme = cfg.appId;
  const block =
`\t<key>CFBundleURLTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleURLSchemes</key>
\t\t\t<array>
\t\t\t\t<string>${scheme}</string>
\t\t\t</array>
\t\t</dict>
\t</array>
`;
  const close = xml.lastIndexOf('</dict>');
  if (close === -1) return;
  xml = xml.slice(0, close) + block + xml.slice(close);
  writeFileSync(plistFile, xml);
  log.ok(`iOS Info.plist: OAuth URL scheme "${scheme}://"`);
}

// Apple Sign In 엔타이틀먼트(applesignin) 추가. iOS 플랫폼 + apple 공급자일 때만.
function patchIosAppleEntitlement(buildDir, cfg) {
  const iosAppDir = join(buildDir, 'ios', 'App', 'App');
  if (!existsSync(iosAppDir)) return;
  if (!(cfg.auth?.providers || []).includes('apple')) return;
  const entFile = join(iosAppDir, 'App.entitlements');
  const KEY = 'com.apple.developer.applesignin';
  const block = `\t<key>${KEY}</key>\n\t<array>\n\t\t<string>Default</string>\n\t</array>\n`;
  if (existsSync(entFile)) {
    let xml = readFileSync(entFile, 'utf8');
    if (xml.includes(KEY)) return;
    const close = xml.lastIndexOf('</dict>');
    if (close === -1) return;
    xml = xml.slice(0, close) + block + xml.slice(close);
    writeFileSync(entFile, xml);
  } else {
    const plist =
`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${block}</dict>
</plist>
`;
    writeFileSync(entFile, plist);
  }
  log.ok('iOS App.entitlements: Sign in with Apple');
}

// ── iOS 원격 푸시(FCM) 네이티브 배선 ────────────────────────────────────────
// features.push + iOS 에 필요한 4가지: (1) aps-environment 엔타이틀먼트 (2) UIBackgroundModes
// remote-notification (3) GoogleService-Info.plist 번들 등록 (4) AppDelegate FirebaseApp.configure().
// ⚠️ (1) 을 넣는 순간 프로비저닝 프로파일에 Push Notifications capability 가 있어야 빌드가 통과한다
//    (associated-domains 와 동일 실패모드). App ID capability + match 프로파일 재생성 선행 필수 → docs/08-DEPLOY.md §9.
// ⚠️ (3)(4) 는 pbxproj/AppDelegate 정규식 편집 — 첫 macOS 빌드에서 검증 필요.

// (1) aps-environment. app-store/TestFlight 배포 = production APNs.
function patchIosPushEntitlement(buildDir) {
  const iosAppDir = join(buildDir, 'ios', 'App', 'App');
  if (!existsSync(iosAppDir)) return;
  const entFile = join(iosAppDir, 'App.entitlements');
  const KEY = 'aps-environment';
  const block = `\t<key>${KEY}</key>\n\t<string>production</string>\n`;
  if (existsSync(entFile)) {
    let xml = readFileSync(entFile, 'utf8');
    if (xml.includes(KEY)) return;
    const close = xml.lastIndexOf('</dict>');
    if (close === -1) return;
    xml = xml.slice(0, close) + block + xml.slice(close);
    writeFileSync(entFile, xml);
  } else {
    const plist =
`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${block}</dict>
</plist>
`;
    writeFileSync(entFile, plist);
  }
  log.ok('iOS App.entitlements: aps-environment = production (push)');
}

// ── iOS Communication Notifications (features.pushConversation) ────────────────
// 캐릭터 선톡 푸시를 "사람이 보낸 메시지"처럼 보이게 한다 — 아바타가 앱 아이콘 자리에 크게 뜨고,
// 요약 알림·Focus 를 기본으로 통과한다(Apple 문서 명시). 필요한 세 가지:
//   (a) App.entitlements `com.apple.developer.usernotifications.communication`
//   (b) App Info.plist `NSUserActivityTypes = [INSendMessageIntent]`
//   (c) NSE 가 INSendMessageIntent 를 기부(donate)하고 content.updating(from:) 으로 알림을 바꾼다 → nseSwift()
// ⚠️ (a) 를 넣는 순간 App ID 에 Communication Notifications capability 가 켜져 있어야 서명이 통과한다
//    (aps-environment 와 같은 실패모드) → App ID capability + match 프로파일 재생성 선행. docs/12 §6.
// https://developer.apple.com/documentation/usernotifications/implementing-communication-notifications

// (a) 엔타이틀먼트. patchIosPushEntitlement 와 같은 방식 — 없으면 추가, 있으면 안 고침.
function patchIosCommunicationEntitlement(buildDir) {
  const iosAppDir = join(buildDir, 'ios', 'App', 'App');
  if (!existsSync(iosAppDir)) return;
  const entFile = join(iosAppDir, 'App.entitlements');
  const KEY = 'com.apple.developer.usernotifications.communication';
  const block = `\t<key>${KEY}</key>\n\t<true/>\n`;
  if (existsSync(entFile)) {
    let xml = readFileSync(entFile, 'utf8');
    if (xml.includes(KEY)) return;
    const close = xml.lastIndexOf('</dict>');
    if (close === -1) return;
    xml = xml.slice(0, close) + block + xml.slice(close);
    writeFileSync(entFile, xml);
  } else {
    const plist =
`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${block}</dict>
</plist>
`;
    writeFileSync(entFile, plist);
  }
  log.ok(`iOS App.entitlements: ${KEY} = true (pushConversation)`);
}

// (b) NSUserActivityTypes. 이 선언이 없으면 iOS 가 INSendMessageIntent 기부를 받지 않아
//     엔타이틀먼트가 있어도 일반 알림으로 뜬다(조용히 실패한다).
function patchIosCommunicationActivityTypes(buildDir) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (!existsSync(plistFile)) return;
  let xml = readFileSync(plistFile, 'utf8');
  const INTENT = 'INSendMessageIntent';
  if (xml.includes(INTENT)) return; // idempotent
  const KEY = 'NSUserActivityTypes';
  if (xml.includes(`<key>${KEY}</key>`)) {
    // 다른 패치/템플릿이 이미 배열을 만들었다면 그 안에 끼운다.
    const re = new RegExp(`(<key>${KEY}</key>\\s*<array>)`);
    const next = xml.replace(re, `$1\n\t\t<string>${INTENT}</string>`);
    if (next === xml) {
      log.warn(`iOS Info.plist: ${KEY} 가 있지만 배열이 아님 — ${INTENT} 수동 추가 필요.`);
      return;
    }
    xml = next;
  } else {
    const block =
      `\t<key>${KEY}</key>\n` +
      '\t<array>\n' +
      `\t\t<string>${INTENT}</string>\n` +
      '\t</array>';
    const close = xml.lastIndexOf('</dict>');
    if (close === -1) return;
    xml = xml.slice(0, close) + block + '\n' + xml.slice(close);
  }
  writeFileSync(plistFile, xml);
  log.ok(`iOS Info.plist: ${KEY} ${INTENT} (pushConversation)`);
}

// (2) UIBackgroundModes remote-notification (백그라운드/사일런트 푸시 수신).
// iOS 수출 규정 준수(ITSAppUsesNonExemptEncryption).
//
// 이 키가 Info.plist 에 **없으면** App Store Connect 가 업로드된 빌드마다 암호화 사용 여부를
// 묻고, 답하기 전까지 그 빌드는 "수출 규정 준수 정보 누락" 으로 **내부 테스터에게도 안 나간다.**
// 업로드는 성공인데 아무도 못 받는, 조용히 새는 게이트다(Play 의 draft 와 같은 성격).
//
// 값은 **법적 신고 내용**이라 하네스가 임의로 정하지 않는다 — config 에 있을 때만 쓴다.
// 판단 기준과 값의 의미: docs/07-HOWTO-DEPLOY.md §6
function patchIosEncryptionCompliance(buildDir, cfg) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (!existsSync(plistFile)) return;
  const declared = cfg.ios?.usesNonExemptEncryption;
  if (declared == null) {
    log.warn(
      'iOS Info.plist: ITSAppUsesNonExemptEncryption 미선언 — App Store Connect 가 빌드마다 ' +
      '수출 규정을 묻고, 답하기 전엔 TestFlight 테스터에게 안 나갑니다. ' +
      '없애려면 app.config.json 에 "ios": { "usesNonExemptEncryption": false } (docs/07 §6)'
    );
    return;
  }
  let xml = readFileSync(plistFile, 'utf8');
  if (xml.includes('ITSAppUsesNonExemptEncryption')) return; // idempotent
  const block = `\t<key>ITSAppUsesNonExemptEncryption</key>\n\t<${declared ? 'true' : 'false'}/>`;
  const close = xml.lastIndexOf('</dict>');
  if (close === -1) return;
  xml = xml.slice(0, close) + block + '\n' + xml.slice(close);
  writeFileSync(plistFile, xml);
  log.ok(`iOS Info.plist: ITSAppUsesNonExemptEncryption=${declared} (수출 규정 신고 — ASC 질문 없음)`);
}

function patchIosPushBackgroundMode(buildDir) {
  const plistFile = join(buildDir, 'ios', 'App', 'App', 'Info.plist');
  if (!existsSync(plistFile)) return;
  let xml = readFileSync(plistFile, 'utf8');
  if (xml.includes('remote-notification')) return; // idempotent
  const block =
    '\t<key>UIBackgroundModes</key>\n' +
    '\t<array>\n' +
    '\t\t<string>remote-notification</string>\n' +
    '\t</array>';
  const close = xml.lastIndexOf('</dict>');
  if (close === -1) return;
  xml = xml.slice(0, close) + block + '\n' + xml.slice(close);
  writeFileSync(plistFile, xml);
  log.ok('iOS Info.plist: UIBackgroundModes remote-notification (push)');
}

// (3) GoogleService-Info.plist 를 App 타깃 번들 리소스로 등록(pbxproj). 실제 파일은
//     CI(release.yml) 또는 로컬 secrets 가 build/<slug>/ios/App/GoogleService-Info.plist 로 넣는다.
//     (pbxproj 참조가 sourceTree "<group>"=SOURCE_ROOT 로 잡혀 ios/App/ 기준으로 찾으므로 그 위치에 둔다.)
//     ⚠️ 이 참조를 넣으면 빌드 시 그 경로에 파일이 반드시 있어야 한다(없으면 xcodebuild 실패) → 시크릿 필수(docs/08-DEPLOY.md §9).
function patchIosGoogleServicePlistRef(buildDir) {
  const pbx = join(buildDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  if (!existsSync(pbx)) return;
  let txt = readFileSync(pbx, 'utf8');
  if (txt.includes('GoogleService-Info.plist')) return; // idempotent
  const NAME = 'GoogleService-Info.plist';
  const FILE_REF = 'FC00000000000000000A0001';  // 고정 24-hex ID (idempotent)
  const BUILD_FILE = 'FC00000000000000000B0001';
  let ok = true;
  const set = (cond) => { if (!cond) ok = false; };
  // PBXBuildFile
  set(txt.includes('/* Begin PBXBuildFile section */'));
  txt = txt.replace('/* Begin PBXBuildFile section */\n',
    `/* Begin PBXBuildFile section */\n\t\t${BUILD_FILE} /* ${NAME} in Resources */ = {isa = PBXBuildFile; fileRef = ${FILE_REF} /* ${NAME} */; };\n`);
  // PBXFileReference
  set(txt.includes('/* Begin PBXFileReference section */'));
  txt = txt.replace('/* Begin PBXFileReference section */\n',
    `/* Begin PBXFileReference section */\n\t\t${FILE_REF} /* ${NAME} */ = {isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = "${NAME}"; sourceTree = "<group>"; };\n`);
  // 첫 PBXResourcesBuildPhase 의 files 목록에 추가
  const resIdx = txt.indexOf('isa = PBXResourcesBuildPhase;');
  set(resIdx !== -1);
  if (resIdx !== -1) {
    const filesIdx = txt.indexOf('files = (', resIdx);
    set(filesIdx !== -1);
    if (filesIdx !== -1) {
      const at = filesIdx + 'files = ('.length;
      txt = txt.slice(0, at) + `\n\t\t\t\t${BUILD_FILE} /* ${NAME} in Resources */,` + txt.slice(at);
    }
  }
  if (!ok) {
    log.warn('GoogleService-Info.plist pbxproj 등록 실패(앵커 못 찾음) — Xcode 에서 수동 추가 필요.');
    return;
  }
  writeFileSync(pbx, txt);
  log.ok('iOS project.pbxproj: GoogleService-Info.plist 번들 리소스 등록');
}

// (4) AppDelegate 에 Firebase 초기화 주입 — @capacitor-community/fcm 가 FCM 토큰을 내려면 필요.
function patchIosFirebaseInit(buildDir) {
  const appDelegate = join(buildDir, 'ios', 'App', 'App', 'AppDelegate.swift');
  if (!existsSync(appDelegate)) return;
  let txt = readFileSync(appDelegate, 'utf8');
  if (txt.includes('FirebaseApp.configure()')) return; // idempotent
  if (!/^import Firebase(Core)?\b/m.test(txt)) {
    txt = txt.replace(/^(import Capacitor\s*)$/m, '$1\nimport FirebaseCore');
  }
  const m = txt.match(/(func application\([^)]*didFinishLaunchingWithOptions[^)]*\)[^{]*\{[ \t]*\n)/);
  if (!m) {
    log.warn('AppDelegate didFinishLaunching 앵커 못 찾음 — FirebaseApp.configure() 수동 추가 필요.');
    return;
  }
  txt = txt.replace(m[1], `${m[1]}        FirebaseApp.configure()\n`);
  writeFileSync(appDelegate, txt);
  log.ok('iOS AppDelegate.swift: FirebaseApp.configure() 주입');
}

// 릴리즈 서명 배선: keystore.properties(=build/<slug>/android/keystore.properties)가 있으면
// 릴리즈 서명을 적용하고, 없으면 건드리지 않는다(디버그 빌드/CI 외 로컬에 안전). CI 가 시크릿으로 주입.
const ANDROID_SIGNING_SNIPPET = `
// harness-signing: 릴리즈 서명 (generate-app 자동 주입). keystore.properties 있을 때만 적용.
def harnessKsFile = rootProject.file("keystore.properties")
if (harnessKsFile.exists()) {
    def harnessKs = new Properties()
    harnessKsFile.withInputStream { harnessKs.load(it) }
    android {
        signingConfigs {
            release {
                storeFile rootProject.file(harnessKs['storeFile'])
                storePassword harnessKs['storePassword']
                keyAlias harnessKs['keyAlias']
                keyPassword harnessKs['keyPassword']
            }
        }
        buildTypes {
            release {
                signingConfig signingConfigs.release
            }
        }
    }
}
`;

function patchAndroidSigning(buildDir) {
  const gradleFile = join(buildDir, 'android', 'app', 'build.gradle');
  if (!existsSync(gradleFile)) return;
  let txt = readFileSync(gradleFile, 'utf8');
  if (txt.includes('harness-signing')) return; // idempotent
  txt += `\n${ANDROID_SIGNING_SNIPPET}\n`;
  writeFileSync(gradleFile, txt);
  log.ok('android/app/build.gradle: 릴리즈 서명 설정(keystore.properties 조건부)');
}

// (5) iOS Notification Service Extension — 푸시 알림에 캐릭터 프로필 사진을 붙인다.
//
// 왜 확장이 필요한가: **APNs 는 페이로드로 이미지를 못 붙인다.** Android 는 FCM SDK 가
// `notification.image` 를 받아 펼친 큰 사진과 접힌 `largeIcon`(프로필 자리)에 알아서
// 쓰지만, iOS 는 `mutable-content: 1` 로 확장을 깨워 확장이 직접 내려받아 첨부하는
// 경로밖에 없다. 확장이 없으면 서버가 이미지를 보내도 앱 아이콘만 뜬다.
//
// 다운로드 코드는 직접 쓰지 않는다. FCM iOS SDK 의
// `Messaging.serviceExtension().populateNotificationContent` 가 `apns.fcm_options.image`
// 를 보고 내려받아 첨부까지 해 준다 — 서버가 그 키를 보내고 있다(BE `fcm.py`).
//
// pbxproj 는 문자열 앵커로 직접 편집한다(이 파일의 다른 patch 들과 같은 방식). 새 타깃
// 하나는 14개 섹션에 걸쳐 있어 양이 많지만, 고정 24-hex ID 를 쓰므로 재실행해도
// 같은 결과가 되고(idempotent) 의존성이 늘지 않는다. 앵커를 못 찾으면 경고만 남기고
// 아무것도 쓰지 않는다 — 반쯤 편집된 프로젝트 파일은 Xcode 가 아예 못 여는 게 최악이라
// 실패는 눈에 보이는 쪽으로 둔다.
const NSE_NAME = 'NotificationService';
// 이 블록의 고정 ID들 — `FC…0C…` 대역. 다른 patch(0A/0B 대역)와 겹치지 않는다.
const NSE_IDS = {
  group: 'FC00000000000000000C0001',
  appexRef: 'FC00000000000000000C0002',
  swiftRef: 'FC00000000000000000C0003',
  plistRef: 'FC00000000000000000C0004',
  swiftBuild: 'FC00000000000000000C0005',
  appexBuild: 'FC00000000000000000C0006',
  sources: 'FC00000000000000000C0007',
  frameworks: 'FC00000000000000000C0008',
  resources: 'FC00000000000000000C0009',
  target: 'FC00000000000000000C000A',
  cfgDebug: 'FC00000000000000000C000B',
  cfgRelease: 'FC00000000000000000C000C',
  cfgList: 'FC00000000000000000C000D',
  proxy: 'FC00000000000000000C000E',
  dependency: 'FC00000000000000000C000F',
  embed: 'FC00000000000000000C0010',
};

// NSE Swift 소스. 플래그 off 면 종전과 **바이트 단위로 같은** 파일이 나와야 한다(기존 앱 산출물 불변).
function nseSwift(cfg) {
  const conversation = !!cfg.features.pushConversation;
  return `// 하네스 자동 생성 (scripts/generate-app.mjs) — 직접 수정하면 재생성 시 덮어씁니다.
//
// 푸시 알림에 캐릭터 프로필 사진을 붙이는 확장. APNs 는 페이로드만으로 이미지를
// 붙일 수 없어서, 서버가 \`mutable-content: 1\` 로 이 확장을 깨우고 여기서 이미지를
// 내려받아 첨부한다.
//
// 다운로드/첨부는 FCM SDK 헬퍼가 한다 — \`apns.fcm_options.image\` 를 읽는다.
// 직접 URLSession 을 굴리지 않는 이유: 캐싱·타임아웃·파일 확장자 판별을 SDK 가
// 이미 처리하고, 서버가 보내는 키와 계약이 한곳에 모인다.
${conversation ? `//
// features.pushConversation: data 에 characterId·characterName·avatarUrl·conversationId 가
// 전부 있으면 Communication Notification(INSendMessageIntent) 으로 바꾼다 — 캐릭터 아바타가
// 앱 아이콘 자리에 크게 뜨고 요약 알림·Focus 를 기본으로 통과한다. 이 경로에서는 아바타가
// 이미 보이므로 FCM 이미지 첨부는 건너뛴다. 키가 하나라도 없거나 에러가 나면 위의 FCM 경로.
// https://developer.apple.com/documentation/usernotifications/implementing-communication-notifications
` : ''}
import UserNotifications
import FirebaseMessaging${conversation ? '\nimport Intents' : ''}

final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttempt: UNMutableNotificationContent?
${conversation ? `  private var avatarTask: URLSessionDownloadTask?
` : ''}
  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
      // 복제 실패는 이론상 없지만, 그때도 알림 자체는 떠야 한다(이미지만 포기).
      contentHandler(request.content)
      return
    }
    self.bestAttempt = mutable
${conversation ? `
    if #available(iOS 15.0, *), let message = ConversationMessage(userInfo: request.content.userInfo) {
      applyCommunication(message, to: mutable, fallback: {
        Messaging.serviceExtension().populateNotificationContent(mutable, withContentHandler: contentHandler)
      })
      return
    }
` : ''}    Messaging.serviceExtension().populateNotificationContent(mutable, withContentHandler: contentHandler)
  }

  override func serviceExtensionTimeWillExpire() {
    // 시간이 다 되면 지금까지 만든 내용으로 낸다. 이걸 빼면 이미지 다운로드가 느릴 때
    // **알림이 아예 안 뜬다** — 사진보다 알림이 뜨는 게 중요하다.
${conversation ? `    avatarTask?.cancel()
` : ''}    if let handler = contentHandler, let content = bestAttempt {
${conversation ? `      contentHandler = nil
` : ''}      handler(content)
    }
  }
${conversation ? `
  // MARK: - Communication Notification (features.pushConversation)

  /// BE 가 data 에 보내는 4개 키. 하나라도 없거나 비어 있으면 nil → 일반 FCM 경로.
  private struct ConversationMessage {
    let characterId: String
    let characterName: String
    let avatarUrl: URL
    let conversationId: String

    init?(userInfo: [AnyHashable: Any]) {
      func text(_ key: String) -> String? {
        guard let raw = userInfo[key] as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
      }
      guard
        let characterId = text("characterId"),
        let characterName = text("characterName"),
        let avatarText = text("avatarUrl"),
        let avatarUrl = URL(string: avatarText),
        let conversationId = text("conversationId")
      else { return nil }
      self.characterId = characterId
      self.characterName = characterName
      self.avatarUrl = avatarUrl
      self.conversationId = conversationId
    }
  }

  @available(iOS 15.0, *)
  private func applyCommunication(
    _ message: ConversationMessage,
    to content: UNMutableNotificationContent,
    fallback: @escaping () -> Void
  ) {
    // 아바타는 확장 임시 디렉터리에 내려받는다. 8초 안에 못 받으면 이미지 없이 진행한다 —
    // NSE 전체 시간 제한(약 30초) 안에서 알림이 뜨는 게 사진보다 중요하다.
    downloadAvatar(message.avatarUrl) { [weak self] imageData in
      guard let self = self else { return }
      let handle = INPersonHandle(value: message.characterId, type: .unknown)
      let sender = INPerson(
        personHandle: handle,
        nameComponents: nil,
        displayName: message.characterName,
        image: imageData.map { INImage(imageData: $0) },
        contactIdentifier: nil,
        customIdentifier: message.characterId
      )
      let intent = INSendMessageIntent(
        recipients: nil,
        outgoingMessageType: .outgoingMessageText,
        content: content.body,
        speakableGroupName: nil,
        conversationIdentifier: message.conversationId,
        serviceName: nil,
        sender: sender,
        attachments: nil
      )
      let interaction = INInteraction(intent: intent, response: nil)
      interaction.direction = .incoming
      interaction.donate(completion: nil)
      do {
        let updated = try content.updating(from: intent)
        self.deliver(updated)
      } catch {
        // 인텐트 적용 실패 — 종전 FCM 경로(이미지 첨부)로 그대로 낸다.
        fallback()
      }
    }
  }

  private func downloadAvatar(_ url: URL, completion: @escaping (Data?) -> Void) {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 8
    config.timeoutIntervalForResource = 8
    let session = URLSession(configuration: config)
    let task = session.downloadTask(with: url) { location, response, _ in
      defer { session.finishTasksAndInvalidate() }
      let status = (response as? HTTPURLResponse)?.statusCode ?? 200
      guard let location = location, (200..<300).contains(status) else {
        completion(nil)
        return
      }
      // downloadTask 의 임시 파일은 이 클로저가 끝나면 지워지므로 여기서 바로 읽는다.
      completion(try? Data(contentsOf: location))
    }
    avatarTask = task
    task.resume()
  }

  /// 한 번만 내보낸다 — serviceExtensionTimeWillExpire 와 경합해 두 번 부르면 안 된다.
  private func deliver(_ content: UNNotificationContent) {
    guard let handler = contentHandler else { return }
    contentHandler = nil
    handler(content)
  }
` : ''}}
`;
}

function nseInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>${NSE_NAME}</string>
\t<key>CFBundleExecutable</key>
\t<string>$(EXECUTABLE_NAME)</string>
\t<key>CFBundleIdentifier</key>
\t<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
\t<key>CFBundleInfoDictionaryVersion</key>
\t<string>6.0</string>
\t<key>CFBundleName</key>
\t<string>$(PRODUCT_NAME)</string>
\t<key>CFBundlePackageType</key>
\t<string>$(PRODUCT_BUNDLE_PACKAGE_TYPE)</string>
\t<key>CFBundleShortVersionString</key>
\t<string>$(MARKETING_VERSION)</string>
\t<key>CFBundleVersion</key>
\t<string>$(CURRENT_PROJECT_VERSION)</string>
\t<key>NSExtension</key>
\t<dict>
\t\t<key>NSExtensionPointIdentifier</key>
\t\t<string>com.apple.usernotifications.service</string>
\t\t<key>NSExtensionPrincipalClass</key>
\t\t<string>$(PRODUCT_MODULE_NAME).${NSE_NAME}</string>
\t</dict>
</dict>
</plist>
`;
}

// Podfile 에 확장 타깃을 추가한다. `pod install` 은 이 뒤(cap sync)에 돌아가므로
// 그때 Pods-NotificationService.*.xcconfig 가 생기고 baseConfigurationReference 도
// CocoaPods 가 알아서 연결한다.
function patchIosPodfileNotificationExtension(buildDir) {
  const podfile = join(buildDir, 'ios', 'App', 'Podfile');
  if (!existsSync(podfile)) return true;
  let txt = readFileSync(podfile, 'utf8');
  if (txt.includes(`target '${NSE_NAME}'`)) return true; // idempotent
  // `target 'App' do` … 그 블록의 **첫** `end` 까지. 홑/쌍따옴표 둘 다 받는다.
  // 비탐욕(`*?`)이라 중첩 블록이 있으면 안쪽 end 에서 끊기는데, 그건 삽입 위치가
  // 조금 이를 뿐 유효한 Podfile 이다(타깃 블록 사이에 들어간다).
  const anchor = /\ntarget ['"]App['"] do\n[\s\S]*?\nend\n/;
  if (!anchor.test(txt)) {
    log.warn(`Podfile 의 target 'App' 블록을 못 찾음 — ${NSE_NAME} pod 수동 추가 필요.`);
    return false;
  }
  // FirebaseMessaging 만 넣는다. 확장은 앱과 별개 바이너리라 Capacitor 플러그인 전체를
  // 링크할 이유가 없고, 넣으면 확장 크기 제한(메모리 24MB)에 불리하다.
  txt = txt.replace(anchor, (m) => `${m}\ntarget '${NSE_NAME}' do\n  pod 'FirebaseMessaging'\nend\n`);
  writeFileSync(podfile, txt);
  log.ok(`iOS Podfile: target '${NSE_NAME}' (pod FirebaseMessaging) 추가`);
  return true;
}

function patchIosNotificationServiceExtension(buildDir, cfg) {
  const iosApp = join(buildDir, 'ios', 'App');
  const pbxPath = join(iosApp, 'App.xcodeproj', 'project.pbxproj');
  if (!existsSync(pbxPath)) return;
  let txt = readFileSync(pbxPath, 'utf8');
  if (txt.includes(NSE_IDS.target) || txt.includes(`${NSE_NAME}.appex`)) {
    // 이미 등록됨 — Podfile 만 확인(먼저 실패한 실행의 잔여 상태 보정).
    patchIosPodfileNotificationExtension(buildDir);
    // Swift 소스는 생성물이라 매번 다시 쓴다 — features.pushConversation 을 켜고 끄는 게
    // 기존 build/ 에도 반영돼야 한다. 내용이 같으면 파일도 같다(off 앱 산출물 불변).
    const swiftFile = join(iosApp, NSE_NAME, `${NSE_NAME}.swift`);
    if (existsSync(swiftFile)) writeFileSync(swiftFile, nseSwift(cfg));
    return;
  }
  // 확장 타깃 이름이 Podfile 표기와 어긋나면 안 되므로 `target '…'`(홑따옴표) 형태를
  // 전제로 한다. Capacitor 가 생성하는 Podfile 이 그 형태다.

  // 앵커 탐색 — 하드코딩 대신 프로젝트에서 읽는다(Capacitor 템플릿이 바뀌어도 견딘다).
  const appTarget = txt.match(/([0-9A-F]{24}) \/\* App \*\/ = \{\s*\n\s*isa = PBXNativeTarget;/);
  const mainGroup = txt.match(/mainGroup = ([0-9A-F]{24});/);
  const productsGroup = txt.match(/([0-9A-F]{24}) \/\* Products \*\/ = \{/);

  // 빌드 설정은 **App 타깃의 설정 블록 안에서만** 읽는다. 파일 전체에서 첫 매칭을
  // 쓰면 다른 타깃(테스트·위젯, 그리고 이 확장 자체)의 값이 잡혀 확장 번들 id 가
  // `엉뚱한앱id.NotificationService` 가 되거나 배포 설정이 앱과 어긋난다.
  const appCfgListId = txt.match(
    new RegExp(`${appTarget?.[1] ?? '\\x00'} \\/\\* App \\*\\/ = \\{[\\s\\S]*?buildConfigurationList = ([0-9A-F]{24})`),
  )?.[1];
  let appSettingsText = '';
  if (appCfgListId) {
    const cfgListBlock = txt.match(
      new RegExp(`${appCfgListId}[^=]*= \\{\\s*\\n\\s*isa = XCConfigurationList;[\\s\\S]*?buildConfigurations = \\(([\\s\\S]*?)\\);`),
    )?.[1];
    for (const id of cfgListBlock?.match(/[0-9A-F]{24}/g) ?? []) {
      const block = txt.match(new RegExp(`${id}[^=]*= \\{\\s*\\n\\s*isa = XCBuildConfiguration;[\\s\\S]*?\\n\\t\\t\\};`));
      if (block) appSettingsText += block[0];
    }
  }
  const pick = (key) => appSettingsText.match(new RegExp(`${key} = ([^;\\n]+);`));

  const bundleId = pick('PRODUCT_BUNDLE_IDENTIFIER');
  const deployTarget = pick('IPHONEOS_DEPLOYMENT_TARGET');
  const swiftVersion = pick('SWIFT_VERSION');
  const team = pick('DEVELOPMENT_TEAM');
  // 버전은 App 타깃과 반드시 같아야 한다 — 다르면 App Store 업로드가 거부된다.
  const marketing = pick('MARKETING_VERSION');
  const projectVersion = pick('CURRENT_PROJECT_VERSION');

  const missing = [];
  if (!appSettingsText) missing.push('App 타깃 빌드 설정');
  if (!appTarget) missing.push('App 네이티브 타깃');
  if (!mainGroup) missing.push('mainGroup');
  if (!productsGroup) missing.push('Products 그룹');
  if (!bundleId) missing.push('PRODUCT_BUNDLE_IDENTIFIER');
  if (missing.length) {
    log.warn(`iOS ${NSE_NAME} 확장 등록 실패(앵커 없음: ${missing.join(', ')}) — Xcode 에서 수동 추가 필요.`);
    return;
  }

  const APP_TARGET = appTarget[1];
  const MAIN_GROUP = mainGroup[1];
  const PRODUCTS_GROUP = productsGroup[1];
  const EXT_BUNDLE_ID = `${bundleId[1].trim()}.${NSE_NAME}`;
  const DEPLOY = (deployTarget?.[1] ?? '15.0').trim();
  const SWIFT = (swiftVersion?.[1] ?? '5.0').trim();

  // Podfile 을 **먼저** 고친다. 확장 Swift 는 `import FirebaseMessaging` 을 하므로
  // pod 없이 타깃만 생기면 빌드가 깨진다 — "타깃 없음"보다 "빌드 안 되는 타깃"이
  // 나쁘다. 실패하면 pbxproj 는 손대지 않고 여기서 끝낸다.
  if (!patchIosPodfileNotificationExtension(buildDir)) {
    log.warn(`iOS ${NSE_NAME} 확장 등록을 건너뛴다 — Podfile 을 고칠 수 없어 빌드가 깨진다.`);
    return;
  }

  // 소스 파일 먼저 — pbxproj 만 고쳐 놓고 파일이 없으면 빌드가 깨진다.
  const extDir = join(iosApp, NSE_NAME);
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, `${NSE_NAME}.swift`), nseSwift(cfg));
  writeFileSync(join(extDir, 'Info.plist'), nseInfoPlist());

  const I = NSE_IDS;
  let ok = true;
  const anchor = (marker, insert) => {
    if (!txt.includes(marker)) { ok = false; return; }
    txt = txt.replace(marker, `${marker}${insert}`);
  };

  anchor('/* Begin PBXBuildFile section */\n',
    `\t\t${I.swiftBuild} /* ${NSE_NAME}.swift in Sources */ = {isa = PBXBuildFile; fileRef = ${I.swiftRef} /* ${NSE_NAME}.swift */; };\n` +
    // `CodeSignOnCopy` 를 넣는다 — 임베드된 사본을 앱의 서명 아이덴티티로 다시
    // 서명하게 한다. 없으면 배포 아카이브에서 확장 서명이 앱과 어긋나 거부될 수
    // 있다(시뮬레이터 빌드는 서명을 안 해서 이 차이가 안 드러난다).
    `\t\t${I.appexBuild} /* ${NSE_NAME}.appex in Embed App Extensions */ = {isa = PBXBuildFile; fileRef = ${I.appexRef} /* ${NSE_NAME}.appex */; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, CodeSignOnCopy, ); }; };\n`);

  anchor('/* Begin PBXFileReference section */\n',
    `\t\t${I.appexRef} /* ${NSE_NAME}.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = "${NSE_NAME}.appex"; sourceTree = BUILT_PRODUCTS_DIR; };\n` +
    `\t\t${I.swiftRef} /* ${NSE_NAME}.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "${NSE_NAME}.swift"; sourceTree = "<group>"; };\n` +
    `\t\t${I.plistRef} /* Info.plist */ = {isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = "<group>"; };\n`);

  anchor('/* Begin PBXGroup section */\n',
    `\t\t${I.group} /* ${NSE_NAME} */ = {\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\t${I.swiftRef} /* ${NSE_NAME}.swift */,\n\t\t\t\t${I.plistRef} /* Info.plist */,\n\t\t\t);\n\t\t\tpath = ${NSE_NAME};\n\t\t\tsourceTree = "<group>";\n\t\t};\n`);

  // 확장 그룹을 프로젝트 루트 그룹에, .appex 를 Products 그룹에 넣는다.
  const addChild = (groupId, child) => {
    const re = new RegExp(`(${groupId}[^=]*= \\{\\s*\\n\\s*isa = PBXGroup;[\\s\\S]*?children = \\()`);
    const next = txt.replace(re, `$1\n\t\t\t\t${child},`);
    if (next === txt) {
      ok = false;
      log.warn(`PBXGroup ${groupId} 에 ${child} 추가 실패(패턴 불일치).`);
      return;
    }
    txt = next;
  };
  addChild(MAIN_GROUP, `${I.group} /* ${NSE_NAME} */`);
  addChild(PRODUCTS_GROUP, `${I.appexRef} /* ${NSE_NAME}.appex */`);

  anchor('/* Begin PBXFrameworksBuildPhase section */\n',
    `\t\t${I.frameworks} /* Frameworks */ = {\n\t\t\tisa = PBXFrameworksBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t};\n`);

  anchor('/* Begin PBXResourcesBuildPhase section */\n',
    `\t\t${I.resources} /* Resources */ = {\n\t\t\tisa = PBXResourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t};\n`);

  anchor('/* Begin PBXSourcesBuildPhase section */\n',
    `\t\t${I.sources} /* Sources */ = {\n\t\t\tisa = PBXSourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t\t${I.swiftBuild} /* ${NSE_NAME}.swift in Sources */,\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t};\n`);

  anchor('/* Begin PBXNativeTarget section */\n',
    `\t\t${I.target} /* ${NSE_NAME} */ = {\n\t\t\tisa = PBXNativeTarget;\n\t\t\tbuildConfigurationList = ${I.cfgList} /* Build configuration list for PBXNativeTarget "${NSE_NAME}" */;\n\t\t\tbuildPhases = (\n\t\t\t\t${I.sources} /* Sources */,\n\t\t\t\t${I.frameworks} /* Frameworks */,\n\t\t\t\t${I.resources} /* Resources */,\n\t\t\t);\n\t\t\tbuildRules = (\n\t\t\t);\n\t\t\tdependencies = (\n\t\t\t);\n\t\t\tname = ${NSE_NAME};\n\t\t\tproductName = ${NSE_NAME};\n\t\t\tproductReference = ${I.appexRef} /* ${NSE_NAME}.appex */;\n\t\t\tproductType = "com.apple.product-type.app-extension";\n\t\t};\n`);

  const extSettings = (isDebug) => [
    'CLANG_ENABLE_MODULES = YES;',
    'CODE_SIGN_STYLE = Automatic;',
    `CURRENT_PROJECT_VERSION = ${(projectVersion?.[1] ?? '1').trim()};`,
    ...(team ? [`DEVELOPMENT_TEAM = ${team[1].trim()};`] : []),
    'INFOPLIST_FILE = NotificationService/Info.plist;',
    `IPHONEOS_DEPLOYMENT_TARGET = ${DEPLOY};`,
    'LD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks";',
    `MARKETING_VERSION = ${(marketing?.[1] ?? '1.0.0').trim()};`,
    'MTL_ENABLE_DEBUG_INFO = ' + (isDebug ? 'INCLUDE_SOURCE;' : 'NO;'),
    `PRODUCT_BUNDLE_IDENTIFIER = ${EXT_BUNDLE_ID};`,
    'PRODUCT_NAME = "$(TARGET_NAME)";',
    'SKIP_INSTALL = YES;',
    `SWIFT_ACTIVE_COMPILATION_CONDITIONS = ${isDebug ? 'DEBUG' : '""'};`,
    `SWIFT_OPTIMIZATION_LEVEL = "${isDebug ? '-Onone' : '-O'}";`,
    `SWIFT_VERSION = ${SWIFT};`,
    'TARGETED_DEVICE_FAMILY = "1,2";',
  ].map((line) => `\t\t\t\t${line}`).join('\n');

  anchor('/* Begin XCBuildConfiguration section */\n',
    `\t\t${I.cfgDebug} /* Debug */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${extSettings(true)}\n\t\t\t};\n\t\t\tname = Debug;\n\t\t};\n` +
    `\t\t${I.cfgRelease} /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${extSettings(false)}\n\t\t\t};\n\t\t\tname = Release;\n\t\t};\n`);

  anchor('/* Begin XCConfigurationList section */\n',
    `\t\t${I.cfgList} /* Build configuration list for PBXNativeTarget "${NSE_NAME}" */ = {\n\t\t\tisa = XCConfigurationList;\n\t\t\tbuildConfigurations = (\n\t\t\t\t${I.cfgDebug} /* Debug */,\n\t\t\t\t${I.cfgRelease} /* Release */,\n\t\t\t);\n\t\t\tdefaultConfigurationIsVisible = 0;\n\t\t\tdefaultConfigurationName = Release;\n\t\t};\n`);

  // 앱이 확장을 먼저 빌드하도록 의존성 — 없으면 첫 빌드에서 .appex 가 없어 임베드가 실패한다.
  const projectId = txt.match(/([0-9A-F]{24}) \/\* Project object \*\/ = \{/);
  if (!projectId) ok = false;
  if (projectId) {
    const containerSection = '/* Begin PBXContainerItemProxy section */\n';
    const proxyBlock = `\t\t${I.proxy} /* PBXContainerItemProxy */ = {\n\t\t\tisa = PBXContainerItemProxy;\n\t\t\tcontainerPortal = ${projectId[1]} /* Project object */;\n\t\t\tproxyType = 1;\n\t\t\tremoteGlobalIDString = ${I.target};\n\t\t\tremoteInfo = ${NSE_NAME};\n\t\t};\n`;
    if (txt.includes(containerSection)) {
      txt = txt.replace(containerSection, `${containerSection}${proxyBlock}`);
    } else {
      // 이 템플릿에는 섹션이 아직 없다 — PBXFileReference 앞에 새로 만든다.
      txt = txt.replace('/* Begin PBXFileReference section */',
        `/* Begin PBXContainerItemProxy section */\n${proxyBlock}/* End PBXContainerItemProxy section */\n\n/* Begin PBXFileReference section */`);
    }
    const depSection = '/* Begin PBXTargetDependency section */\n';
    const depBlock = `\t\t${I.dependency} /* PBXTargetDependency */ = {\n\t\t\tisa = PBXTargetDependency;\n\t\t\ttarget = ${I.target} /* ${NSE_NAME} */;\n\t\t\ttargetProxy = ${I.proxy} /* PBXContainerItemProxy */;\n\t\t};\n`;
    if (txt.includes(depSection)) {
      txt = txt.replace(depSection, `${depSection}${depBlock}`);
    } else {
      txt = txt.replace('/* Begin PBXVariantGroup section */',
        `/* Begin PBXTargetDependency section */\n${depBlock}/* End PBXTargetDependency section */\n\n/* Begin PBXVariantGroup section */`);
    }
  }

  // 임베드 단계 — .appex 를 앱 번들 PlugIns/ 로 복사(dstSubfolderSpec 13).
  // 이 섹션은 Capacitor 기본 프로젝트에 **없다.** 없으면 아래에서 새로 만든다.
  const embedBlock = `\t\t${I.embed} /* Embed App Extensions */ = {\n\t\t\tisa = PBXCopyFilesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tdstPath = "";\n\t\t\tdstSubfolderSpec = 13;\n\t\t\tfiles = (\n\t\t\t\t${I.appexBuild} /* ${NSE_NAME}.appex in Embed App Extensions */,\n\t\t\t);\n\t\t\tname = "Embed App Extensions";\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t};\n`;
  if (txt.includes('/* Begin PBXCopyFilesBuildPhase section */\n')) {
    txt = txt.replace('/* Begin PBXCopyFilesBuildPhase section */\n', `/* Begin PBXCopyFilesBuildPhase section */\n${embedBlock}`);
  } else {
    txt = txt.replace('/* Begin PBXFrameworksBuildPhase section */',
      `/* Begin PBXCopyFilesBuildPhase section */\n${embedBlock}/* End PBXCopyFilesBuildPhase section */\n\n/* Begin PBXFrameworksBuildPhase section */`);
  }

  // App 타깃에: 임베드 단계를 buildPhases 끝에, 의존성을 dependencies 에.
  const appTargetBlock = new RegExp(`(${APP_TARGET} \\/\\* App \\*\\/ = \\{[\\s\\S]*?productType = "com.apple.product-type.application";\\s*\\n\\s*\\};)`);
  const found = txt.match(appTargetBlock);
  if (!found) {
    ok = false;
    log.warn('App 네이티브 타깃 블록을 못 찾음 — 확장 임베드/의존성을 붙일 수 없다.');
  } else {
    let block = found[1];
    // 치환이 실제로 일어났는지 **반드시 확인한다.** 조용히 넘어가면 확장 타깃은
    // 있는데 임베드가 안 된 프로젝트가 되고, 그러면 **빌드는 성공하지만 확장이
    // 앱에 안 들어가** 알림 이미지가 안 붙는다 — 원인 찾기가 가장 어려운 실패다.
    const must = (re, repl, label) => {
      const next = block.replace(re, repl);
      if (next === block) {
        ok = false;
        log.warn(`App 타깃에 ${label} 추가 실패(패턴 불일치).`);
        return;
      }
      block = next;
    };
    // 임베드는 Pods 복사 단계 뒤(맨 끝)에 온다 — 확장이 프레임워크를 찾을 수 있어야 한다.
    must(/(buildPhases = \([\s\S]*?)(\n\t\t\t\);)/, `$1\n\t\t\t\t${I.embed} /* Embed App Extensions */,$2`, '임베드 단계');
    // `dependencies` 는 비어 있을 수도, 이미 항목이 있을 수도 있다 — 둘 다 받는다.
    // 빈 목록만 가정하면 다른 의존성이 생긴 순간 조용히 건너뛴다.
    must(/dependencies = \(/, `dependencies = (\n\t\t\t\t${I.dependency} /* PBXTargetDependency */,`, '타깃 의존성');
    txt = txt.replace(found[1], block);
  }

  // 프로젝트의 targets 목록에 확장 추가 — 빠지면 Xcode 가 타깃을 아예 안 보여준다.
  const targetsRe = /(targets = \()/;
  if (!targetsRe.test(txt)) ok = false;
  else txt = txt.replace(targetsRe, `$1\n\t\t\t\t${I.target} /* ${NSE_NAME} */,`);

  if (!ok) {
    log.warn(`iOS ${NSE_NAME} 확장 등록 실패(앵커 불일치) — project.pbxproj 를 쓰지 않았다. Xcode 에서 수동 추가 필요.`);
    return;
  }
  writeFileSync(pbxPath, txt);
  log.ok(`iOS ${NSE_NAME} 확장 등록 (알림에 캐릭터 프로필 첨부, bundleId=${EXT_BUNDLE_ID})`);
}

// 네이티브 버전 주입: app.config.json 의 version 을 네이티브 프로젝트에 직접 박는다.
// CI 경로(빌드 스킬 미사용, generate-app 직접 호출)에서도 버전이 반영되도록 한다.
// (안 하면 빌드번호가 Capacitor 기본 1 고정 → 재업로드 시 스토어가 중복 거부)
function patchNativeVersion(buildDir, cfg) {
  const code = cfg.version?.code;
  const name = cfg.version?.name;
  if (!code && !name) return;

  // Android: app/build.gradle defaultConfig (versionCode 정수, versionName 문자열)
  const gradleFile = join(buildDir, 'android', 'app', 'build.gradle');
  if (existsSync(gradleFile)) {
    let txt = readFileSync(gradleFile, 'utf8');
    if (code) txt = txt.replace(/versionCode\s+\d+/, `versionCode ${code}`);
    if (name) txt = txt.replace(/versionName\s+"[^"]*"/, `versionName "${name}"`);
    writeFileSync(gradleFile, txt);
    log.ok(`android versionCode=${code} / versionName="${name}"`);
  }

  // iOS: project.pbxproj (Debug/Release 빌드설정 모두). CURRENT_PROJECT_VERSION=빌드번호, MARKETING_VERSION=표시버전
  const pbxproj = join(buildDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  if (existsSync(pbxproj)) {
    let txt = readFileSync(pbxproj, 'utf8');
    if (code) txt = txt.replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${code};`);
    if (name) txt = txt.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${name};`);
    writeFileSync(pbxproj, txt);
    log.ok(`iOS CURRENT_PROJECT_VERSION=${code} / MARKETING_VERSION=${name}`);
  }
}

// 안드로이드 12+ 스플래시 배선. 안드12+ 는 OS 가 시작화면을 "단색 배경 + 가운데 아이콘"으로 강제한다
// (풀스크린 이미지 불가 — poptale 도 동일). Capacitor 기본 styles.xml 은 windowSplashScreen* 미설정이라
// 시스템 기본(밝은) 배경이 나오는 버그가 있어, 여기서 배경색 + 전용 아이콘을 주입한다.
//   배경색  = theme.splashBackground || theme.background
//   아이콘  = apps/<slug>/splash_icon.png(투명 권장) 있으면 사용, 없으면 런처 foreground
//   다크    = theme.splashBackgroundDark → values-night, apps/<slug>/splash_icon-dark.png → drawable-night
//             (iOS 다크는 @capacitor/assets 가 splash-dark.png 로 처리한다)
function patchAndroidSplash(buildDir, cfg) {
  const resDir = join(buildDir, 'android', 'app', 'src', 'main', 'res');
  const stylesFile = join(resDir, 'values', 'styles.xml');
  if (!existsSync(stylesFile)) return;
  const splashBg = cfg.theme.splashBackground || cfg.theme.background;

  // 1) colors.xml 에 splashBackground 등록(없으면 생성, 있으면 갱신).
  //    다크 배경은 같은 이름을 values-night 에 두어 OS 가 모드에 맞춰 고르게 한다.
  const putSplashColor = (dir, color) => {
    const colorsFile = join(resDir, dir, 'colors.xml');
    let colors = existsSync(colorsFile)
      ? readFileSync(colorsFile, 'utf8')
      : '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n</resources>\n';
    if (colors.includes('name="splashBackground"')) {
      colors = colors.replace(/<color name="splashBackground">[^<]*<\/color>/,
        `<color name="splashBackground">${color}</color>`);
    } else {
      colors = colors.replace('</resources>',
        `    <color name="splashBackground">${color}</color>\n</resources>`);
    }
    mkdirSync(dirname(colorsFile), { recursive: true });
    writeFileSync(colorsFile, colors);
  };
  putSplashColor('values', splashBg);
  if (cfg.theme.splashBackgroundDark) putSplashColor('values-night', cfg.theme.splashBackgroundDark);

  // 2) 전용 스플래시 아이콘(투명 배경 권장) 복사. 없으면 런처 foreground 로 폴백.
  let animatedIcon = '@mipmap/ic_launcher_foreground';
  const srcIcon = join(ROOT, 'apps', cfg.slug, 'splash_icon.png');
  if (existsSync(srcIcon)) {
    const dstIcon = join(resDir, 'drawable', 'splash_icon.png');
    mkdirSync(dirname(dstIcon), { recursive: true });
    copyFileSync(srcIcon, dstIcon);
    animatedIcon = '@drawable/splash_icon';
    const srcIconDark = join(ROOT, 'apps', cfg.slug, 'splash_icon-dark.png');
    if (existsSync(srcIconDark)) {
      const dstIconDark = join(resDir, 'drawable-night', 'splash_icon.png');
      mkdirSync(dirname(dstIconDark), { recursive: true });
      copyFileSync(srcIconDark, dstIconDark);
    }
  }

  // 3) AppTheme.NoActionBarLaunch 에 windowSplashScreen* 주입 (idempotent)
  let styles = readFileSync(stylesFile, 'utf8');
  if (styles.includes('windowSplashScreenBackground')) {
    log.ok('android 스플래시 테마: 이미 적용됨(스킵)');
    return;
  }
  styles = styles.replace(
    /(<style name="AppTheme\.NoActionBarLaunch"[^>]*>)/,
    '$1\n        <item name="windowSplashScreenBackground">@color/splashBackground</item>' +
    `\n        <item name="windowSplashScreenAnimatedIcon">${animatedIcon}</item>` +
    '\n        <item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>',
  );
  writeFileSync(stylesFile, styles);
  log.ok(`android 스플래시 테마: 배경 ${splashBg} + ${animatedIcon} (안드12+ 시스템 스플래시)`);
}

// iOS Podfile 정적 링크. Capacitor 8 + CocoaPods 에서 동적 프레임워크(use_frameworks!)면 플러그인
// 클래스가 NSClassFromString 으로 안 잡혀 등록 실패(isPluginAvailable=false) → 네이티브 미동작.
// 정적 링크(:linkage => :static)로 앱 본체에 합쳐야 플러그인이 등록된다. (실기기 검증됨)
function patchIosPodfileStaticLinkage(buildDir) {
  const podfile = join(buildDir, 'ios', 'App', 'Podfile');
  if (!existsSync(podfile)) return;
  let txt = readFileSync(podfile, 'utf8');
  if (txt.includes(':linkage => :static')) {
    log.ok('iOS Podfile: 정적 링크 이미 적용됨');
    return;
  }
  if (!/^use_frameworks!\s*$/m.test(txt)) return; // 예상 형태 아니면 손대지 않음
  txt = txt.replace(/^use_frameworks!\s*$/m, 'use_frameworks! :linkage => :static');
  writeFileSync(podfile, txt);
  // CocoaPods 는 UTF-8 로케일을 요구(경고/실패 방지)
  if (!/UTF-8/i.test(process.env.LANG || '')) process.env.LANG = 'en_US.UTF-8';
  log.ok('iOS Podfile: use_frameworks! :linkage => :static (플러그인 등록 위해) → pod install');
  run('pod', ['install'], join(buildDir, 'ios', 'App'));
}

// iOS 엔타이틀먼트를 Xcode 프로젝트에 연결(CODE_SIGN_ENTITLEMENTS). App.entitlements 가 있을 때만.
// App 타깃 빌드설정(= PRODUCT_BUNDLE_IDENTIFIER 보유 블록)에 경로를 주입한다. (수동 Xcode 단계 제거)
// ⚠️ iOS 빌드는 현재 미검증 환경 — 첫 macOS 빌드에서 확인 권장.
function patchIosPbxEntitlements(buildDir, cfg) {
  const pbx = join(buildDir, 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
  const ent = join(buildDir, 'ios', 'App', 'App', 'App.entitlements');
  if (!existsSync(pbx) || !existsSync(ent)) return;
  let txt = readFileSync(pbx, 'utf8');
  if (txt.includes('CODE_SIGN_ENTITLEMENTS')) return; // 이미 연결됨
  const before = txt;
  // ⚠️ **App 타깃에만** 붙인다. 예전엔 PRODUCT_BUNDLE_IDENTIFIER 를 가진 블록이 App 뿐이라
  // 전역 치환으로 충분했는데, 알림 확장이 생기면서 확장 타깃에도 앱 entitlements 가 붙었다.
  // 그러면 확장이 aps-environment / associated-domains 를 요구하는데 확장 프로파일엔 그
  // 권한이 없어 빌드가 거부된다("doesn't include the ... entitlements").
  // 확장은 자체 entitlements 가 필요 없으므로 번들 id 가 정확히 앱 id 인 블록만 고른다.
  const escaped = cfg.appId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(\\n(\\s*)PRODUCT_BUNDLE_IDENTIFIER = ${escaped};)`, 'g');
  txt = txt.replace(re, '$1\n$2CODE_SIGN_ENTITLEMENTS = App/App.entitlements;');
  if (txt === before) return;
  writeFileSync(pbx, txt);
  const n = (txt.match(/CODE_SIGN_ENTITLEMENTS/g) || []).length;
  log.ok(`iOS project.pbxproj: CODE_SIGN_ENTITLEMENTS 연결 (App 타깃 ${n}개 설정)`);
}


function main() {
  const args = parseArgs(process.argv.slice(2));

  log.step(`config 로딩: apps/${args.slug}/app.config.json`);
  let cfg;
  try {
    cfg = loadConfig(ROOT, args.slug);
  } catch (e) {
    fail(e.message);
  }
  log.ok(`${cfg.appName} (${cfg.appId}) v${cfg.version.name}+${cfg.version.code}`);
  // 로컬 dev 모드: startUrl 을 로컬 서버로 바꾸고, 해당 호스트를 셸 내부 탐색 화이트리스트에 추가한다.
  if (args.local) {
    cfg.startUrl = args.local;
    const host = new URL(args.local).hostname;
    if (!cfg.navigation.allowedDomains.includes(host)) cfg.navigation.allowedDomains.push(host);
    log.warn(`로컬 dev 모드: server.url=${args.local} (cleartext+ATS 허용 — dev 전용 빌드, 스토어 제출 금지)`);
  }
  log.info(`startUrl: ${cfg.startUrl}`);
  log.info(`기능: ${Object.entries(cfg.features)
    .filter(([, v]) => v === true || v?.enabled)
    .map(([k]) => k).join(', ') || '(없음 — 순수 래퍼)'}`);

  // 수동 연동 안내
  for (const [feat, note] of Object.entries(MANUAL_FEATURES)) {
    if (cfg.features[feat] === true || cfg.features[feat]?.enabled) log.warn(note);
  }
  // 마케팅 SDK 안내
  const mkt = marketingSetup(cfg);
  const activeMkt = ['attribution', 'analytics', 'crm']
    .map((c) => cfg.marketing?.[c]?.provider && `${c}:${cfg.marketing[c].provider}`)
    .filter(Boolean);
  if (activeMkt.length) log.info(`마케팅: ${activeMkt.join(', ')}`);
  mkt.warnings.forEach((w) => log.warn(w));
  // 인증/SSO 안내
  const authConf = authSetup(cfg, args.platform);
  if ((cfg.auth?.providers || []).length) log.info(`인증: ${cfg.auth.providers.join(', ')}`);
  authConf.warnings.forEach((w) => log.warn(w));
  // 스토어 요건은 릴리즈에서만 치명적이다 — dev 빌드는 경고로 통과시킨다.
  if (args.release) {
    if (authConf.storeBlockers.length) {
      authConf.storeBlockers.forEach((m) => console.error(`  ✗ ${m}`));
      console.error(`\n릴리즈 빌드 중단 — 위 ${authConf.storeBlockers.length}건을 먼저 해결하세요. ` +
        '(dev 빌드는 --release 없이 실행하면 경고로 통과합니다)');
      process.exit(1);
    }
  } else {
    authConf.storeBlockers.forEach((w) => log.warn(w));
  }
  // 인앱결제 안내
  const iapConf = iapSetup(cfg);
  if ((cfg.iap?.products || []).length) log.info(`인앱결제: ${cfg.iap.products.length}개 상품(${cfg.iap.products.map((p) => p.id).join(', ')})`);
  iapConf.warnings.forEach((w) => log.warn(w));

  const buildDir = join(ROOT, 'build', cfg.slug);
  const wwwDir = join(buildDir, 'www');
  const isNew = !existsSync(buildDir);
  mkdirSync(buildDir, { recursive: true });

  // 1) 웹 자산 → www
  //    remote(기본): 셸 웹 자산(오프라인/에러/로딩 화면) — template/src → www. 웹 본체는 server.url 로 원격 로드.
  //    bundled: 웹 빌드 폴더 → www. 이게 앱의 화면 자체다(오프라인 셸은 넣지 않는다 — index.html 이 겹친다).
  //    cpSync 가 www 를 생성한다 (Windows 에선 미리 mkdir 한 dest 로 복사 시 EIO 가 날 수 있음).
  const bundled = cfg.web.source === 'bundled' && !args.local;
  if (bundled) {
    const src = cfg.web.bundleDir;
    if (!existsSync(src) || !statSync(src).isDirectory()) {
      fail(`web.bundleDir 폴더가 없음: ${src} — 웹을 먼저 빌드하라(apps/${cfg.slug}/ 기준 상대경로).`);
    }
    if (!existsSync(join(src, 'index.html'))) {
      fail(`web.bundleDir 에 index.html 이 없음: ${src} — 웹 빌드 결과물 폴더(정적 export)를 가리켜야 한다.`);
    }
    if (existsSync(join(src, 'app-config.json'))) {
      log.warn('웹 빌드에 app-config.json 이 있음 — 하네스가 생성한 런타임 config 로 덮어쓴다.');
    }
    log.step(`웹 번들 복사 (${src} → www)`);
    rmSync(wwwDir, { recursive: true, force: true });
    copyDir(src, wwwDir);
    log.ok('www 갱신 (bundled — server.url 없음, 앱 안의 웹을 띄운다)');
  } else if (cfg.web.offlineBundleDir && !args.local) {
    // remote + 오프라인 폴백 번들: 웹 본체는 server.url 로 원격 로드하고, www 에는 오프라인 셸 대신 웹 빌드를 넣는다.
    //   브릿지가 연결 계열 오류일 때 www/index.html?from=&home= 을 띄우므로 오프라인에서도 앱 전체가 로컬에서 뜬다.
    const src = cfg.web.offlineBundleDir;
    if (!existsSync(src) || !statSync(src).isDirectory()) {
      fail(`web.offlineBundleDir 폴더가 없음: ${src} — 웹을 먼저 빌드하라(apps/${cfg.slug}/ 기준 상대경로).`);
    }
    if (!existsSync(join(src, 'index.html'))) {
      fail(`web.offlineBundleDir 에 index.html 이 없음: ${src} — 웹 빌드 결과물 폴더(정적 export)를 가리켜야 한다.`);
    }
    log.step(`오프라인 폴백 웹 번들 복사 (${src} → www)`);
    rmSync(wwwDir, { recursive: true, force: true });
    copyDir(src, wwwDir);
    log.ok('www 갱신 (remote + 오프라인 폴백 번들 — 연결 오류 때 앱 안의 웹을 띄운다)');
  } else {
    if (cfg.web.source === 'bundled') log.warn('--local: bundled 앱이지만 dev 서버를 원격 로드한다(웹 번들 복사 생략).');
    log.step('셸 웹 자산 복사 (template/src → www)');
    rmSync(wwwDir, { recursive: true, force: true });
    copyDir(join(ROOT, 'template', 'src'), wwwDir);
    log.ok('www 갱신');
  }

  // 2) 런타임 config 주입 — 웹(www) + 네이티브 에셋 양쪽.
  //    브릿지 SDK 는 네이티브에선 AppBridge.getConfig(), 웹 폴백에선 이 파일을 읽는다.
  const rc = runtimeConfig(cfg);
  const rcJson = JSON.stringify(rc, null, 2);      // 시크릿 없음 → www 폴백용
  writeFileSync(join(wwwDir, 'app-config.json'), rcJson);
  log.ok('www/app-config.json (키 미포함)');
  // 네이티브 베이크용: 환경변수 시크릿(AppsFlyer devKey 등) 주입. build/ 는 gitignore.
  const bakedJson = JSON.stringify(bakedConfig(cfg, rc), null, 2);

  // 3) capacitor.config.json
  log.step('capacitor.config.json 생성');
  writeFileSync(
    join(buildDir, 'capacitor.config.json'),
    JSON.stringify(buildCapacitorConfig(cfg, { local: !!args.local }), null, 2) + '\n',
  );
  log.ok(`${bundled ? 'server.url 없음(bundled — www 로컬 로드)' : `server.url = ${cfg.startUrl}`}` +
    ` / allowNavigation: ${cfg.navigation.allowedDomains.join(', ')}`);

  // 4) package.json + 의존성
  const plugins = pluginsFor(cfg);
  if (isNew || !existsSync(join(buildDir, 'package.json'))) {
    scaffoldPackageJson(buildDir, cfg, plugins);
  } else {
    // 기존 build 라도 config 가 요구하는 플러그인이 빠져 있으면 채운다.
    reconcilePackageJson(buildDir, cfg, plugins);
  }

  // 4b) 딥링크 도메인 증명 파일. config 만으로 만들 수 있어(네이티브 플랫폼 불필요)
  // 설치/sync 앞에 둔다 — 웹 담당자가 --skip-install 드라이 실행만으로 파일을 받아갈 수 있게.
  if (cfg.features.deepLink) {
    log.step('딥링크 도메인 증명 파일 (.well-known)');
    // 앱 링크 호스트를 드라이 실행에서도 보이게 찍는다 — intent-filter·entitlements 는 네이티브 단계에서 만든다.
    log.info(`앱 링크 호스트: ${appLinkHosts(cfg).join(', ') || '(없음)'}` +
      (hasExplicitAppLinks(cfg)
        ? ' — navigation.appLinkDomains'
        : ' — navigation.allowedDomains 전체(appLinkDomains 미지정, 하위호환)'));
    appLinkWarnings(cfg).forEach((w) => log.warn(w));
    writeWellKnown(buildDir, cfg);
  }

  if (args.skipInstall) {
    log.warn('--skip-install: npm install / cap add / sync 건너뜀 (드라이 생성)');
    log.step('완료 (드라이)');
    return;
  }

  // 5) 의존성 설치
  log.step('npm install');
  run('npm', ['install'], buildDir);

  // 6) 플랫폼 추가 (idempotent — 이미 있으면 cap add 가 스킵/경고)
  const wantAndroid = args.platform === 'android' || args.platform === 'both';
  const wantIos = (args.platform === 'ios' || args.platform === 'both');
  if (wantIos && !IS_MAC) {
    log.warn('iOS 는 macOS 에서만 빌드 가능 — 이 환경에선 iOS 플랫폼을 건너뜀.');
  }

  if (wantAndroid && !existsSync(join(buildDir, 'android'))) {
    log.step('cap add android');
    run('npx', ['cap', 'add', 'android'], buildDir);
  }
  if (wantIos && IS_MAC && !existsSync(join(buildDir, 'ios'))) {
    log.step('cap add ios');
    // CocoaPods 명시: 커스텀 브릿지(HarnessBridge)는 podspec 기반 → SPM 비호환. CocoaPods 로 추가.
    run('npx', ['cap', 'add', 'ios', '--packagemanager', 'CocoaPods'], buildDir);
  }
  // iOS Podfile 정적 링크 — Capacitor 플러그인 등록에 필수(동적 프레임워크면 NSClassFromString 실패로
  // isPluginAvailable=false → 네이티브 미동작). regenerate 시에도 보장하려고 ios 존재 시 항상 적용.
  if (wantIos && IS_MAC && existsSync(join(buildDir, 'ios'))) {
    patchIosPodfileStaticLinkage(buildDir);
  }

  // 7) 네이티브 에셋에 런타임 config 복사 (AppBridge.getConfig() 가 읽음)
  log.step('네이티브에 app-config.json 주입');
  if (existsSync(join(buildDir, 'android'))) {
    const dst = join(buildDir, 'android', 'app', 'src', 'main', 'assets', 'public', 'app-config.json');
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, bakedJson);
    log.ok('android assets/public/app-config.json');

    // 한글 등 non-ASCII 사용자명 경로(예: C:\Users\김바다)면 AGP 가 빌드를 거부한다.
    // 순수 웹뷰 앱은 overridePathCheck 로 안전하게 우회된다(검증됨).
    if (/[^\x00-\x7F]/.test(buildDir)) {
      const gp = join(buildDir, 'android', 'gradle.properties');
      let txt = existsSync(gp) ? readFileSync(gp, 'utf8') : '';
      if (!txt.includes('android.overridePathCheck')) {
        txt += `${txt.endsWith('\n') || txt === '' ? '' : '\n'}` +
          '\n# non-ASCII 경로(한글 사용자명 등) 우회 — generate-app 자동 주입\n' +
          'android.overridePathCheck=true\n';
        writeFileSync(gp, txt);
        log.ok('gradle.properties: android.overridePathCheck=true (non-ASCII 경로 우회)');
      }
    }
    patchAndroidSigning(buildDir); // 릴리즈 서명(keystore.properties 조건부) — CI 배포용
    patchAndroidSplash(buildDir, cfg); // 안드12+ 스플래시(배경색+가운데 아이콘)
    patchAndroidOptions(buildDir, cfg); // config.android: 알림 아이콘 · allowBackup · 정확한 알람 권한
  }
  if (existsSync(join(buildDir, 'ios'))) {
    const dst = join(buildDir, 'ios', 'App', 'App', 'public', 'app-config.json');
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, bakedJson);
    log.ok('ios App/public/app-config.json');
  }

  // 웹뷰가 준비되기 전에도 브랜드 장면과 모션을 보여준다. static splash는 OS가
  // 즉시 그린 뒤 이 오버레이가 이어서 재생하므로 앱 첫 프레임이 비지 않는다.
  patchNativeLaunchMotion(ROOT, buildDir, cfg);

  // 7a-2) 네이티브 버전 주입 (CI 경로에서도 version.code/name 반영 — 재배포 중복거부 방지)
  patchNativeVersion(buildDir, cfg);

  // 7b) 딥링크 네이티브 배선 (features.deepLink) + iOS 권한 사용 설명
  if (cfg.features.deepLink) {
    log.step('딥링크 네이티브 배선 (App Links / Universal Links)');
    patchAndroidDeepLinks(buildDir, cfg);
    patchIosDeepLinks(buildDir, cfg);
    // .well-known 파일은 위 4b) 에서 이미 생성됐다(네이티브 불필요).
  }
  // 7b-2) 푸시 배선 (features.push)
  if (cfg.features.push) {
    patchAndroidPushPermission(buildDir);
    // Android 캐릭터 대화 알림(MessagingStyle + 대화 숏컷). data-only 메시지만 그린다 — docs/12 §7
    if (cfg.features.pushConversation) patchAndroidPushConversation(buildDir, cfg);
    // iOS 원격 푸시(FCM): 엔타이틀먼트 + 백그라운드 모드는 항상, plist 등록/Firebase 초기화는 firebase.fcm 일 때만.
    patchIosPushEntitlement(buildDir);
    patchIosPushBackgroundMode(buildDir);
    if (cfg.firebase?.enabled && cfg.firebase?.fcm) {
      patchIosGoogleServicePlistRef(buildDir);
      patchIosFirebaseInit(buildDir);
      // 알림에 캐릭터 프로필 사진을 붙이는 확장. FCM SDK 헬퍼를 쓰므로 firebase.fcm
      // 이 켜진 경우에만 의미가 있다(패치가 pod 'FirebaseMessaging' 을 추가한다).
      // patchNativeVersion 뒤에 와야 한다 — 확장 버전을 App 타깃에서 읽어 맞춘다.
      patchIosNotificationServiceExtension(buildDir, cfg);
      // Communication Notifications(features.pushConversation) — 확장이 INSendMessageIntent 를
      // 기부하려면 앱 쪽 엔타이틀먼트 + NSUserActivityTypes 가 있어야 한다. NSE 안의 코드는
      // 위 patchIosNotificationServiceExtension 이 cfg 를 보고 넣는다.
      if (cfg.features.pushConversation) {
        patchIosCommunicationEntitlement(buildDir);
        patchIosCommunicationActivityTypes(buildDir);
      }
    } else if (cfg.features.pushConversation) {
      log.warn('features.pushConversation=true 인데 firebase.enabled/fcm 이 꺼져 있음 — 알림 확장(NSE)이 생성되지 않아 커뮤니케이션 알림이 동작하지 않는다.');
    }
  }
  log.step('iOS 권한 사용 설명(Info.plist) 점검');
  patchIosUsageStrings(buildDir, cfg);
  // 수출 규정 준수 — 푸시 여부와 무관하게 모든 iOS 빌드에 해당한다.
  patchIosEncryptionCompliance(buildDir, cfg);
  // 7b-3) 다국어 리소스. 앱 이름/권한 문구는 웹이 뜨기 전에 OS 가 직접 보여주므로 네이티브가 갖는다.
  //       locales.supported 가 비면(=미선언 앱) 아무것도 만들지 않는다.
  if (cfg.locales?.supported?.length) {
    log.step(`다국어 리소스 (${cfg.locales.supported.join(', ')} — 기본 ${cfg.locales.default})`);
  }
  patchIosLocalizations(buildDir, cfg);
  patchAndroidLocalizations(buildDir, cfg);
  if (args.local) patchIosLocalAts(buildDir); // 로컬 dev 평문 http 허용(ATS 예외)

  // 7c) 인증 네이티브 배선 (OAuth 복귀 URL scheme + Apple Sign In)
  //
  // ★ 두 배선의 조건이 **다르다.** 예전에는 한 조건에 묶여 있었는데, 그래서 네이티브
  //   OAuth 를 안 하는 앱(브로커 로그인)이 복귀 스킴을 얻을 방법이 없었다 —
  //   auth.providers 를 채우면 스킴은 오지만 쓰지도 않는 clientId 누락이 storeBlockers
  //   로 잡혀 릴리즈 빌드가 막혔다.
  //   · 복귀 URL 스킴  — 네이티브 OAuth 를 하거나(hasOAuth), 브로커로 복귀만 받거나.
  //   · Apple 엔타이틀먼트 — **네이티브** Sign in with Apple 을 쓸 때만. 브로커는 애플도
  //     웹 경로로 처리하므로 엔타이틀먼트가 필요 없다(넣으면 심사에서 쓰지 않는 권한을
  //     선언하게 된다).
  const needsReturnScheme = needsOAuthReturnScheme(cfg, authConf);
  const needsAppleNative = usesNativeApple(cfg);
  if (needsReturnScheme || needsAppleNative) {
    log.step('인증 네이티브 배선 (OAuth URL scheme / Apple Sign In)');
    if (needsReturnScheme) {
      patchAndroidAuthScheme(buildDir, cfg);
      patchIosAuthScheme(buildDir, cfg);
    }
    if (needsAppleNative) patchIosAppleEntitlement(buildDir, cfg);
  }

  // 7c-2) 앱 전용 커스텀 URL 스킴(config.urlSchemes). OAuth 스킴 뒤에 더하기만 한다 — 비면 아무것도 안 바꾼다.
  if (cfg.urlSchemes.length) {
    log.step(`커스텀 URL 스킴 (${cfg.urlSchemes.map((s) => `${s}://`).join(', ')})`);
    patchUrlSchemes(buildDir, cfg.urlSchemes);
  }

  // 7d) iOS 엔타이틀먼트를 Xcode 프로젝트에 연결(App.entitlements 있을 때만)
  patchIosPbxEntitlements(buildDir, cfg);

  // 8) 동기화 — 요청한 플랫폼만 sync 한다. (android 만 빌드할 때 iOS pod install 로 깨지는 것 방지)
  if (!args.skipSync) {
    log.step('cap sync');
    const syncArgs = args.platform === 'both' ? ['cap', 'sync'] : ['cap', 'sync', args.platform];
    run('npx', syncArgs, buildDir);
  }

  log.step('완료');
  log.info(`프로젝트: build/${cfg.slug}`);
  log.info('다음: generate-assets(아이콘/스플래시) → gradlew(Android) / xcodebuild(iOS)');
  if (cfg.version.code) log.dim(`버전 v${cfg.version.name}+${cfg.version.code} — 네이티브(versionCode/CFBundleVersion)에 주입됨`);
}

main();
