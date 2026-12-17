package com.iplauction.liquidglass;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.Locale;

public class MainActivity extends Activity {
    private static final String ENTRY_URL = "file:///android_asset/web/index.html";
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
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setAllowUniversalAccessFromFileURLs(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);

        initFemaleTts();
        webView.addJavascriptInterface(new TtsBridge(), "AndroidTTS");

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame() && req.getUrl() != null
                        && !"file".equalsIgnoreCase(req.getUrl().getScheme())) {
                    view.loadUrl(ENTRY_URL);
                }
            }
        });

        webView.loadUrl(ENTRY_URL);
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
        @JavascriptInterface
        public void speak(String text, float rate, float pitch, boolean interrupt) {
            if (!ttsReady || tts == null) return;
            runOnUiThread(() -> {
                tts.setSpeechRate(rate > 0 ? rate : 1.25f);
                tts.setPitch(pitch > 0 ? pitch : 1.04f);
                int mode = interrupt ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
                tts.speak(text, mode, null, "ipl-" + System.currentTimeMillis());
            });
        }

        @JavascriptInterface
        public void stop() {
            if (tts != null) {
                runOnUiThread(() -> tts.stop());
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
