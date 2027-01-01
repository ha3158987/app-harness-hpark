// 앱 설정(config.android)으로 켜는 Android 매니페스트·알림 아이콘 손질.
//
// 모두 **선언한 앱만** 바뀐다 — 키가 없으면 산출물이 한 바이트도 달라지지 않는다.
//   android.allowBackup: false      기기 데이터(앱 DB 등)를 Google 자동 백업에 올리지 않는다.
//   android.exactAlarms: false      SCHEDULE_EXACT_ALARM 권한을 뺀다. 로컬 알림 플러그인이 자동으로 선언하는데,
//                                   "몇 시쯤" 알림이면 필요 없다. 웹은 scheduleNotification({ exact: false }) 로 예약해야
//                                   한다 — 안 그러면 Android 12+ 에서 예약할 때마다 '알람 및 리마인더' 설정 화면이 뜬다.
//   android.removePermissions: []   플러그인이 자동으로 선언하지만 이 앱은 쓰지 않는 권한을 뺀다
//                                   (예: sqlite 플러그인의 READ_EXTERNAL_STORAGE · USE_BIOMETRIC). 스토어 권한 목록이 정직해진다.
//   android.notificationIconColor   로컬 알림 작은 아이콘에 입힐 색(#RRGGBB).
//   apps/<slug>/notification_icon.xml|png   로컬 알림 작은 아이콘(흰 실루엣). 없으면 플러그인 기본(ⓘ 모양)이 나온다.

export const NOTIFICATION_ICON_NAME = 'ic_stat_notification';
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const PERMISSION_RE = /^android\.permission\.[A-Z][A-Z0-9_]*$/;

/** 매니페스트에서 뺄 권한 목록: exactAlarms:false 와 removePermissions 를 합친다(중복 없이). */
export function permissionsToRemove(android = {}) {
  const list = [];
  if (android.exactAlarms === false) list.push('android.permission.SCHEDULE_EXACT_ALARM');
  for (const p of android.removePermissions ?? []) if (!list.includes(p)) list.push(p);
  return list;
}

/** config 검증. 잘못된 값이면 이유 문자열 배열(비면 통과). */
export function androidOptionProblems(android = {}) {
  const out = [];
  for (const key of ['allowBackup', 'exactAlarms']) {
    if (android[key] != null && typeof android[key] !== 'boolean') {
      out.push(`android.${key} 는 true/false 불리언이어야 함 (받은 값: ${JSON.stringify(android[key])})`);
    }
  }
  if (android.removePermissions != null) {
    if (!Array.isArray(android.removePermissions)) {
      out.push('android.removePermissions 는 권한 이름 배열이어야 함 (예: ["android.permission.READ_EXTERNAL_STORAGE"])');
    } else {
      for (const p of android.removePermissions) {
        if (typeof p !== 'string' || !PERMISSION_RE.test(p)) {
          out.push(`android.removePermissions 의 ${JSON.stringify(p)} — "android.permission.이름" 형태여야 함`);
        }
      }
    }
  }
  if (android.notificationIconColor != null && !HEX_COLOR_RE.test(String(android.notificationIconColor))) {
    out.push(`android.notificationIconColor "${android.notificationIconColor}" 형식 오류 — #RRGGBB`);
  }
  return out;
}

/** <application android:allowBackup="…"> 값을 바꾼다. 속성이 없으면 더한다. */
export function manifestWithAllowBackup(xml, allow) {
  const value = allow ? 'true' : 'false';
  if (/android:allowBackup="[^"]*"/.test(xml)) {
    return xml.replace(/android:allowBackup="[^"]*"/, `android:allowBackup="${value}"`);
  }
  if (!/<application\b/.test(xml)) throw new Error('AndroidManifest 에 <application> 이 없음');
  return xml.replace(/<application\b/, `<application\n        android:allowBackup="${value}"`);
}

/** 라이브러리(플러그인)가 선언한 권한을 매니페스트 머저로 뺀다. 마커로 중복을 막는다. */
export function manifestWithoutPermission(xml, permission) {
  const mark = `harness-remove-permission:${permission}`;
  if (xml.includes(mark)) return xml;
  let out = xml;
  if (!out.includes('xmlns:tools=')) {
    const head = '<manifest xmlns:android="http://schemas.android.com/apk/res/android"';
    if (!out.includes(head)) throw new Error('AndroidManifest 의 <manifest> 머리를 찾지 못함');
    out = out.replace(head, `${head}\n    xmlns:tools="http://schemas.android.com/tools"`);
  }
  const close = out.lastIndexOf('</manifest>');
  if (close === -1) throw new Error('AndroidManifest 에 </manifest> 가 없음');
  const line =
`    <!-- ${mark} (generate-app 자동 주입, config.android) -->
    <uses-permission android:name="${permission}" tools:node="remove" />
`;
  return out.slice(0, close) + line + out.slice(close);
}
