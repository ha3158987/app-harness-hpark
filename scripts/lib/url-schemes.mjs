// 앱 전용 커스텀 URL 스킴(config.urlSchemes) — 예: 웨딩스텝 초대 링크 weddingstep://join#…
//
// OAuth 복귀 스킴(= appId, generate-app 의 patch*AuthScheme)과는 따로 둔다. 그 배선은 그대로 두고, 이 모듈은
// 그 뒤에 **추가만** 한다 — urlSchemes 가 비면 산출물이 한 바이트도 바뀌지 않는다.
// 유니버설/앱 링크(features.deepLink)와 달리 엔타이틀먼트·도메인 증명이 필요 없다. 앱에 들어온 URL 은
// 브릿지 onDeepLink(appUrlOpen) 로 같은 경로를 탄다.

// RFC 3986 scheme. 대문자는 받지 않는다(iOS·Android 모두 소문자로 비교 — 대소문자 섞이면 헷갈린다).
export const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,31}$/;
// 다른 앱·시스템이 처리하는 스킴은 가로채면 안 된다.
export const RESERVED_SCHEMES = new Set([
  'http', 'https', 'file', 'ftp', 'mailto', 'tel', 'sms', 'data', 'javascript', 'about', 'blob',
  'content', 'intent', 'market', 'itms', 'itms-apps', 'itms-services', 'facetime', 'capacitor', 'ionic',
]);

/** config 검증. 잘못된 값이면 이유 문자열 배열(비면 통과). */
export function urlSchemeProblems(raw, appId) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return ['urlSchemes 는 문자열 배열이어야 함 (예: ["weddingstep"])'];
  const out = [];
  for (const s of raw) {
    if (typeof s !== 'string' || !URL_SCHEME_RE.test(s)) {
      out.push(`urlSchemes 의 ${JSON.stringify(s)} — 소문자로 시작하는 2~32자 스킴 이름만 (":"·"//" 없이, 예: "weddingstep")`);
    } else if (RESERVED_SCHEMES.has(s)) {
      out.push(`urlSchemes 의 "${s}" — 시스템·다른 앱이 쓰는 스킴은 등록하지 않는다`);
    } else if (s === String(appId).toLowerCase()) {
      out.push(`urlSchemes 의 "${s}" — appId 스킴은 OAuth 복귀용으로 따로 등록된다(auth.oauthReturnScheme)`);
    }
  }
  return out;
}

/** iOS Info.plist 에 스킴을 더한다. 이미 있는 스킴은 건너뛴다. CFBundleURLTypes 가 있으면 그 배열에 dict 를 덧붙인다. */
export function plistWithUrlSchemes(xml, schemes) {
  const missing = schemes.filter((s) => !xml.includes(`<string>${s}</string>`));
  if (missing.length === 0) return xml;
  const dicts = missing
    .map((s) => `\t\t<dict>\n\t\t\t<key>CFBundleURLName</key>\n\t\t\t<string>${s}</string>\n\t\t\t<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>${s}</string>\n\t\t\t</array>\n\t\t</dict>\n`)
    .join('');
  const m = xml.match(/<key>CFBundleURLTypes<\/key>\s*<array>\s*?\n/);
  if (m) {
    const at = m.index + m[0].length;
    return xml.slice(0, at) + dicts + xml.slice(at);
  }
  const close = xml.lastIndexOf('</dict>');
  if (close === -1) throw new Error('Info.plist 에 최상위 </dict> 가 없음');
  return xml.slice(0, close) + `\t<key>CFBundleURLTypes</key>\n\t<array>\n${dicts}\t</array>\n` + xml.slice(close);
}

/** AndroidManifest 의 메인 액티비티에 스킴별 intent-filter 를 더한다. 마커로 중복을 막는다. */
export function manifestWithUrlSchemes(xml, schemes) {
  let out = xml;
  for (const s of schemes) {
    const mark = `harness-url-scheme:${s}`;
    if (out.includes(mark)) continue;
    const filter =
`            <!-- ${mark} (generate-app 자동 주입, config.urlSchemes) -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="${s}" />
            </intent-filter>
`;
    const close = out.indexOf('</activity>');
    if (close === -1) throw new Error('AndroidManifest 에 </activity> 가 없음');
    out = out.slice(0, close) + filter + '        ' + out.slice(close);
  }
  return out;
}
