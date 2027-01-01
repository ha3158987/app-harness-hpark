package com.harness.bridge

import android.net.Uri
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.Logger
import java.io.InputStream

/**
 * 메인 화면이 **네트워크 오류**로 못 뜨면 로컬 오프라인 셸(www/index.html)을 띄운다.
 *
 * 왜 Capacitor `server.errorPath` 를 쓰지 않나(2026-10-07 결정):
 *  - Android 의 errorPath 는 onReceivedHttpError(HTTP 4xx/5xx)에서도 오류 페이지로 갈아 끼운다
 *    → 웹이 직접 그린 404·점검 페이지가 오프라인 셸로 덮인다.
 *  - 실패한 주소를 오류 페이지에 넘기지 않아, 다시 시도하면 딥링크 목적지 대신 홈으로 간다.
 * 그래서 여기서는 메인 프레임 + 연결 계열 오류만 골라, 실패한 주소(from)와 시작 주소(home)를 셸에 넘긴다.
 * 셸(template/src/shell.js)이 '다시 시도'·네트워크 복귀 때 from(없으면 home)으로 돌아간다.
 *
 * 증상(수정 전, 디바이스 랩 실측): 오프라인 콜드 스타트 → WebView 기본 오류 페이지
 * '웹페이지를 사용할 수 없음 · net::ERR_INTERNET_DISCONNECTED' 에 서버 주소가 그대로 노출.
 */
class OfflineShellWebViewClient(private val bridge: Bridge) : BridgeWebViewClient(bridge) {

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        super.onReceivedError(view, request, error)
        if (!request.isForMainFrame) return
        val desc = error.description?.toString() ?: ""
        Logger.debug(TAG, "main frame error ${error.errorCode} $desc ${request.url}")
        if (!isNetworkError(error.errorCode, desc)) return
        val failed = request.url.toString()
        // 셸 자체(로컬 자산)가 실패한 경우는 다시 셸을 띄우지 않는다 — 루프 방지
        if (failed.startsWith(shellBase())) return
        view.loadUrl(
            shellBase() +
                "?from=" + Uri.encode(failed) +
                "&home=" + Uri.encode(bridge.serverUrl ?: ""),
        )
    }

    /**
     * 로컬 자산 주소(https://localhost/…)는 여기서 직접 앱 자산(assets/public)으로 응답한다.
     * server.url 이 원격이면 Capacitor 로컬 서버는 https://localhost 를 errorPath 와 '정확히 같은' 주소일 때만
     * 로컬로 내주고 나머지는 네트워크로 보낸다 → 셸이 ERR_CONNECTION_REFUSED 로 안 떴다(실측).
     * errorPath 를 켜면 HTTP 4xx/5xx 갈아 끼우기가 다시 살아나므로 여기서 처리한다.
     *
     * 하위 폴더까지 내준다(2027-01-01): 오프라인 폴백이 웹 빌드(web.offlineBundleDir)면 index.html 이
     * assets/ 아래 JS·CSS 를 부른다. 셸 세 파일만 내주던 때는 그 요청이 네트워크로 나가 실패해 빈 화면이 떴다(에뮬레이터 실측).
     * 자산에 없는 경로는 그대로 부모에게 넘긴다.
     */
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        if (url.scheme == bridge.scheme && url.host == bridge.host) {
            val segments = url.pathSegments
            val path = if (segments.isEmpty()) "index.html" else segments.joinToString("/")
            val mime = MIME_TYPES[path.substringAfterLast('.', "").lowercase()]
            if (mime != null && segments.none { it == ".." || it.isEmpty() }) {
                try {
                    val asset = bridge.context.assets.open("public/$path")
                    val body = if (mime == "text/html") withCapacitorScript(asset) else asset
                    return WebResourceResponse(mime, if (mime in TEXT_TYPES) "utf-8" else null, body)
                } catch (e: java.io.IOException) {
                    // 자산에 없다 — 아래에서 부모가 처리한다
                }
            }
        }
        return super.shouldInterceptRequest(view, request)
    }

    /**
     * 로컬 HTML 에 Capacitor 네이티브 연결 스크립트를 넣는다.
     *
     * 왜 직접 넣나: Capacitor 는 이 스크립트를 "문서 시작 스크립트"로 허용 출처에만 넣는데, server.url 에 경로가 있으면
     * (예: https://example.github.io/app/) 출처 규칙 묶음이 통째로 거부돼 **원격 출처 하나에만** 들어간다
     * (로그: "Invalid url, using fallback"). 그러면 https://localhost 로 띄운 오프라인 웹에서는
     * `"App" plugin is not implemented on android` — 기기 DB·알림·뒤로 버튼이 모두 끊긴다(에뮬레이터 실측).
     *
     * Capacitor 가 공개하지 않는 Bridge.getJSInjector() 를 리플렉션으로 부른다. Capacitor 가 이름을 바꾸면
     * 실패하고, 그때는 스크립트 없이 그대로 내준다(이전 동작) — Capacitor 메이저를 올릴 때 오프라인 실행을 확인할 것.
     */
    private val jsInjector: Any? by lazy {
        try {
            Bridge::class.java.getDeclaredMethod("getJSInjector").apply { isAccessible = true }.invoke(bridge)
        } catch (e: Exception) {
            Logger.error(TAG, "Capacitor 스크립트를 얻지 못했다 — 오프라인 웹에서 네이티브 기능이 꺼진다", e)
            null
        }
    }

    private fun withCapacitorScript(html: InputStream): InputStream {
        val injector = jsInjector ?: return html
        return try {
            val method = injector.javaClass.getDeclaredMethod("getInjectedStream", InputStream::class.java)
            method.isAccessible = true
            method.invoke(injector, html) as InputStream
        } catch (e: Exception) {
            Logger.error(TAG, "Capacitor 스크립트를 넣지 못했다", e)
            html
        }
    }

    /** Capacitor 로컬 자산 주소(기본 https://localhost) 의 셸 페이지 */
    private fun shellBase(): String = "${bridge.scheme}://${bridge.host}/index.html"

    companion object {
        private const val TAG = "OfflineShell"

        /** 로컬 자산으로 내주는 확장자 → MIME. 여기 없는 확장자는 내주지 않는다. */
        private val MIME_TYPES = mapOf(
            "html" to "text/html",
            "css" to "text/css",
            "js" to "application/javascript",
            "mjs" to "application/javascript",
            "json" to "application/json",
            "svg" to "image/svg+xml",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "webp" to "image/webp",
            "gif" to "image/gif",
            "ico" to "image/x-icon",
            "woff" to "font/woff",
            "woff2" to "font/woff2",
            "ttf" to "font/ttf",
            "otf" to "font/otf",
            "wasm" to "application/wasm",
        )
        private val TEXT_TYPES = setOf("text/html", "text/css", "application/javascript", "application/json", "image/svg+xml")

        /**
         * 연결 계열만 셸로 보낸다. WebView 는 Chromium 오류를 WebViewClient.ERROR_* 로 뭉뚱그리는데
         * ERR_INTERNET_DISCONNECTED 같은 핵심 오류가 ERROR_UNKNOWN(-1)으로 오기도 해서(실측),
         * 코드와 함께 Chromium 오류 이름(description)도 본다. 취소(ERR_ABORTED)·인증서·HTTP 상태는
         * 넣지 않는다 — 셸이 아니라 원래 화면(또는 웹의 오류 페이지)이 맞다.
         */
        private val NETWORK_ERROR_CODES = setOf(
            WebViewClient.ERROR_HOST_LOOKUP,
            WebViewClient.ERROR_CONNECT,
            WebViewClient.ERROR_TIMEOUT,
            WebViewClient.ERROR_IO,
        )
        private val NETWORK_NET_ERRORS = listOf(
            "ERR_INTERNET_DISCONNECTED",
            "ERR_NAME_NOT_RESOLVED",
            "ERR_NAME_RESOLUTION_FAILED",
            "ERR_ADDRESS_UNREACHABLE",
            "ERR_CONNECTION_REFUSED",
            "ERR_CONNECTION_RESET",
            "ERR_CONNECTION_CLOSED",
            "ERR_CONNECTION_FAILED",
            "ERR_CONNECTION_TIMED_OUT",
            "ERR_TIMED_OUT",
            "ERR_NETWORK_CHANGED",
            "ERR_PROXY_CONNECTION_FAILED",
        )

        fun isNetworkError(code: Int, description: String): Boolean {
            if (description.contains("ERR_ABORTED")) return false
            return code in NETWORK_ERROR_CODES || NETWORK_NET_ERRORS.any { description.contains(it) }
        }
    }
}
