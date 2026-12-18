package com.iplauction.liquidglass;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

public class MainActivity extends Activity {
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String ENTRY_URL = "https://" + APP_HOST + "/web/index.html";
    private WebView webView;
    private TextToSpeech tts;
    private boolean ttsReady = false;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#050507"));
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);

        initFemaleTts();
        webView.addJavascriptInterface(new TtsBridge(), "AndroidTTS");

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null && APP_HOST.equalsIgnoreCase(uri.getHost())) {
                    String path = uri.getPath();
                    if (path == null || path.isEmpty() || "/".equals(path) || "/web".equals(path) || "/web/".equals(path)) {
                        path = "/web/index.html";
                    }
                    String assetPath = path.startsWith("/") ? path.substring(1) : path;
                    if (!assetPath.startsWith("web/")) {
                        assetPath = "web/" + assetPath;
                    }
                    try {
                        InputStream is = getAssets().open(assetPath);
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Access-Control-Allow-Origin", "*");
                        headers.put("Cache-Control", "no-store");
                        return new WebResourceResponse(guessMimeType(assetPath), "UTF-8", 200, "OK", headers, is);
                    } catch (IOException e) {
                        byte[] msg = ("Asset not found: " + assetPath).getBytes(StandardCharsets.UTF_8);
                        return new WebResourceResponse(
                                "text/plain",
                                "UTF-8",
                                404,
                                "Not Found",
                                null,
                                new ByteArrayInputStream(msg)
                        );
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame() && req.getUrl() != null
                        && !APP_HOST.equalsIgnoreCase(req.getUrl().getHost())) {
                    view.loadUrl(ENTRY_URL);
                }
            }
        });

        webView.loadUrl(ENTRY_URL);
    }

    private static String guessMimeType(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        return "application/octet-stream";
    }

    private void initFemaleTts() {
        tts = new TextToSpeech(this, status -> {
            if (status == TextToSpeech.SUCCESS) {
                int res = tts.setLanguage(new Locale("en", "IN"));
                if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                    tts.setLanguage(Locale.UK);
                }
                try {
                    Voice bestFemale = null;
                    for (Voice v : tts.getVoices()) {
                        String n = v.getName().toLowerCase(Locale.ROOT);
                        String lang = v.getLocale().toString().toLowerCase(Locale.ROOT);
                        if (lang.startsWith("en") && (n.contains("female") || n.contains("neerja")
                                || n.contains("en-in-x-end") || n.contains("en-in-x-ena")
                                || n.contains("en-gb-x-gba") || n.contains("en-us-x-sfg"))) {
                            bestFemale = v;
                            break;
                        }
                    }
                    if (bestFemale != null) {
                        tts.setVoice(bestFemale);
                    }
                } catch (Exception ignored) {
                }
                tts.setSpeechRate(1.25f);
                tts.setPitch(1.04f);
                ttsReady = true;
            }
        });
    }

    public class TtsBridge {
        private float lastRate = 1.25f;
        private float lastPitch = 1.04f;

        @JavascriptInterface
        public void speak(String text, float rate, float pitch, boolean interrupt) {
            if (!ttsReady || tts == null || text == null || text.isEmpty()) return;
            try {
                float r = rate > 0 ? rate : 1.25f;
                float p = pitch > 0 ? pitch : 1.04f;
                if (Math.abs(r - lastRate) > 0.01f) {
                    tts.setSpeechRate(r);
                    lastRate = r;
                }
                if (Math.abs(p - lastPitch) > 0.01f) {
                    tts.setPitch(p);
                    lastPitch = p;
                }
                int mode = interrupt ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
                tts.speak(text, mode, null, "ipl-" + System.currentTimeMillis());
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void stop() {
            if (tts != null) {
                try {
                    tts.stop();
                } catch (Exception ignored) {
                }
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (tts != null) {
            tts.stop();
            tts.shutdown();
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
