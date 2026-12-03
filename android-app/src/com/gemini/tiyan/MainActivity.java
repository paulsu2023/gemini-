package com.gemini.tiyan;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

public class MainActivity extends Activity {
    private static final String PREFS = "gemini_tiyan_prefs";
    private static final String KEY_URL = "server_url";
    private static final String LAN_URL = "http://192.168.15.118:3000";
    private static final String CLOUD_URL = "https://gemini-tiyan.vercel.app";
    private static final String DEFAULT_URL = CLOUD_URL;
    private static final int FILE_CHOOSER_REQ = 1001;

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout errorView;
    private TextView errorMsgView;
    private ValueCallback<Uri[]> filePathCallback;
    private long lastBackPressMs = 0L;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window win = getWindow();
        win.setStatusBarColor(Color.parseColor("#F6F1E7"));
        win.setNavigationBarColor(Color.parseColor("#F6F1E7"));

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#F6F1E7"));
        root.setFitsSystemWindows(true);

        // 1. WebView
        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#F6F1E7"));
        configureWebView();
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 2. 顶部极细加载进度条（朱砂红）
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.getProgressDrawable().setTint(Color.parseColor("#C8442D"));
        progressBar.setVisibility(View.GONE);
        FrameLayout.LayoutParams pbLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3), Gravity.TOP);
        root.addView(progressBar, pbLp);

        // 3. 离线 / 加载失败恢复页
        errorView = buildErrorView();
        errorView.setVisibility(View.GONE);
        root.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
        loadCurrentUrl();
    }

    private void configureWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new NativeBridge(), "AndroidApp");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                try {
                    String path = req.getUrl().getPath();
                    if (path != null && path.startsWith("/vendor/")) {
                        String fileName = path.substring(path.lastIndexOf('/') + 1);
                        String mime = fileName.endsWith(".css") ? "text/css" : "application/javascript";
                        return new WebResourceResponse(mime, "UTF-8", getAssets().open(fileName));
                    }
                } catch (Exception ignored) {}
                return super.shouldInterceptRequest(view, req);
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                errorView.setVisibility(View.GONE);
                progressBar.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
                injectMobileBridge();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri uri = req.getUrl();
                String host = uri.getHost() == null ? "" : uri.getHost();
                String curHost = Uri.parse(getServerUrl()).getHost();
                if (curHost != null && host.equalsIgnoreCase(curHost)) {
                    return false;
                }
                if ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme())) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                        return true;
                    } catch (Exception ignored) {}
                }
                return false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) {
                    progressBar.setVisibility(View.GONE);
                    String desc = err.getDescription() != null ? err.getDescription().toString() : "网络连接失败";
                    errorMsgView.setText("无法连接服务器：\n" + getServerUrl() + "\n(" + desc + ")");
                    errorView.setVisibility(View.VISIBLE);
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                android.util.Log.e("GT_JS", cm.messageLevel() + " [" + cm.sourceId() + ":" + cm.lineNumber() + "] " + cm.message());
                return true;
            }

            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progressBar.setProgress(newProgress);
                if (newProgress >= 100) progressBar.setVisibility(View.GONE);
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择图片、文档或音视频"), FILE_CHOOSER_REQ);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.grant(request.getResources());
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                triggerJsBlobDownload(url, name, mimeType);
            } else {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception e) {
                    Toast.makeText(this, "下载失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    private void injectMobileBridge() {
        // 1) 拦截 blob:/data: 媒体下载并直接存入手机 Download/GeminiTiyan/
        // 2) 长按顶部标题区域可快速切换服务器地址（线上 Vercel / 家庭局域网本机）
        String js = "(function(){"
                + "var p=document.getElementById('panel');if(p&&window.innerWidth<1100)p.classList.add('closed');"
                + "if(window.__gtAndroidInjected)return;window.__gtAndroidInjected=true;"
                + "var st=document.createElement('style');st.textContent='@media(max-width:760px){.chips{flex-wrap:nowrap!important;overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:calc(100vw - 120px);scrollbar-width:none}.chips::-webkit-scrollbar{display:none}.composer-bar{flex-wrap:nowrap!important}.welcome{padding:14px 14px 16px!important}.welcome h1{font-size:26px!important}}';document.head.appendChild(st);"
                + "document.addEventListener('click',function(e){"
                + "  var a=e.target.closest('a[download]');if(!a)return;"
                + "  var href=a.getAttribute('href')||'';"
                + "  if(href.indexOf('blob:')===0||href.indexOf('data:')===0){"
                + "    e.preventDefault();e.stopPropagation();"
                + "    var fn=a.getAttribute('download')||('gemini-'+Date.now());"
                + "    fetch(href).then(function(r){return r.blob();}).then(function(b){"
                + "      var fr=new FileReader();fr.onload=function(){"
                + "        var b64=(fr.result||'').split(',')[1]||'';"
                + "        window.AndroidApp&&window.AndroidApp.saveFile(b64,fn,b.type||'application/octet-stream');"
                + "      };fr.readAsDataURL(b);"
                + "    }).catch(function(err){window.AndroidApp&&window.AndroidApp.toast('下载失败:'+err);});"
                + "  }"
                + "},true);"
                + "var syncTheme=function(){"
                + "  var dark=document.documentElement.getAttribute('data-theme')==='dark';"
                + "  window.AndroidApp&&window.AndroidApp.setTheme(dark);"
                + "};"
                + "syncTheme();"
                + "new MutationObserver(syncTheme).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});"
                + "var foot=document.querySelector('.sidebar-foot');"
                + "if(foot&&!document.getElementById('androidSrvBtn')){"
                + "  var btn=document.createElement('button');btn.id='androidSrvBtn';btn.className='foot-btn';btn.type='button';"
                + "  btn.innerHTML='<span class=\"fi\">🌐</span><span class=\"fl\">线路</span>';"
                + "  btn.onclick=function(){window.AndroidApp&&window.AndroidApp.openServerDialog();};"
                + "  foot.appendChild(btn);"
                + "}"
                + "})();";
        webView.evaluateJavascript(js, null);
    }

    private void triggerJsBlobDownload(String url, String fileName, String mime) {
        String safeUrl = url.replace("'", "\\'");
        String safeName = fileName.replace("'", "\\'");
        String safeMime = (mime == null ? "application/octet-stream" : mime).replace("'", "\\'");
        String js = "fetch('" + safeUrl + "').then(r=>r.blob()).then(b=>{var fr=new FileReader();fr.onload=()=>{var b64=(fr.result||'').split(',')[1]||'';window.AndroidApp.saveFile(b64,'" + safeName + "',b.type||'" + safeMime + "');};fr.readAsDataURL(b);});";
        webView.evaluateJavascript(js, null);
    }

    private LinearLayout buildErrorView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#F6F1E7"));
        box.setPadding(dp(28), dp(28), dp(28), dp(28));

        TextView title = new TextView(this);
        title.setText("✦ Gemini 体验");
        title.setTextSize(22);
        title.setTextColor(Color.parseColor("#C8442D"));
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        errorMsgView = new TextView(this);
        errorMsgView.setTextColor(Color.parseColor("#4A443B"));
        errorMsgView.setTextSize(14);
        errorMsgView.setGravity(Gravity.CENTER);
        errorMsgView.setPadding(0, dp(14), 0, dp(20));
        box.addView(errorMsgView);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER);

        Button retry = new Button(this);
        retry.setText("重新加载");
        retry.setBackgroundColor(Color.parseColor("#C8442D"));
        retry.setTextColor(Color.WHITE);
        retry.setOnClickListener(v -> loadCurrentUrl());
        row.addView(retry);

        View spacer = new View(this);
        row.addView(spacer, new LinearLayout.LayoutParams(dp(12), dp(1)));

        Button switchBtn = new Button(this);
        switchBtn.setText("切换服务器地址");
        switchBtn.setOnClickListener(v -> showServerDialog());
        row.addView(switchBtn);

        box.addView(row);
        return box;
    }

    private String getServerUrl() {
        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        String url = sp.getString(KEY_URL, DEFAULT_URL);
        return (url == null || url.trim().isEmpty()) ? DEFAULT_URL : url.trim();
    }

    private void setServerUrl(String url) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url.trim()).apply();
    }

    private void loadCurrentUrl() {
        errorView.setVisibility(View.GONE);
        webView.loadUrl(getServerUrl());
    }

    private void showServerDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(getServerUrl());
        input.setHint("https://gemini-tiyan.vercel.app");

        LinearLayout wrap = new LinearLayout(this);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setPadding(dp(20), dp(12), dp(20), dp(4));

        TextView tip = new TextView(this);
        tip.setText("输入线上网址（Vercel/自定义域名）或家庭 Wi-Fi 电脑局域网地址（如 http://192.168.x.x:3000）：");
        tip.setTextSize(12.5f);
        tip.setTextColor(Color.parseColor("#666055"));
        tip.setPadding(0, 0, 0, dp(8));
        wrap.addView(tip);
        wrap.addView(input);

        new AlertDialog.Builder(this)
                .setTitle("切换服务器线路")
                .setView(wrap)
                .setPositiveButton("保存并打开", (d, w) -> {
                    String u = input.getText().toString().trim();
                    if (!u.startsWith("http://") && !u.startsWith("https://")) u = "https://" + u;
                    setServerUrl(u);
                    loadCurrentUrl();
                })
                .setNeutralButton("局域网电脑直连", (d, w) -> {
                    setServerUrl(LAN_URL);
                    loadCurrentUrl();
                })
                .setNegativeButton("线上云端(Vercel)", (d, w) -> {
                    setServerUrl(CLOUD_URL);
                    loadCurrentUrl();
                })
                .show();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQ && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    results = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        results[i] = clip.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{ data.getData() };
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackPressMs < 1800) {
            super.onBackPressed();
        } else {
            lastBackPressMs = now;
            Toast.makeText(this, "再按一次返回退出 Gemini 体验", Toast.LENGTH_SHORT).show();
        }
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private class NativeBridge {
        @JavascriptInterface
        public void saveFile(String base64, String fileName, String mimeType) {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                String safeName = (fileName == null || fileName.trim().isEmpty())
                        ? "gemini-" + System.currentTimeMillis() : fileName.replaceAll("[^a-zA-Z0-9._\\-\\u4e00-\\u9fa5]", "_");
                if (!safeName.contains(".") && mimeType != null) {
                    String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
                    if (ext != null) safeName += "." + ext;
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    cv.put(MediaStore.Downloads.MIME_TYPE, mimeType != null ? mimeType : "application/octet-stream");
                    cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/GeminiTiyan");
                    ContentResolver cr = getContentResolver();
                    Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    if (uri != null) {
                        try (OutputStream os = cr.openOutputStream(uri)) {
                            if (os != null) os.write(bytes);
                        }
                    }
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "GeminiTiyan");
                    if (!dir.exists()) dir.mkdirs();
                    try (FileOutputStream fos = new FileOutputStream(new File(dir, safeName))) {
                        fos.write(bytes);
                    }
                }
                final String finalName = safeName;
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "✅ 已保存到「下载/GeminiTiyan」：" + finalName, Toast.LENGTH_LONG).show());
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "保存失败：" + e.getMessage(), Toast.LENGTH_SHORT).show());
            }
        }

        @JavascriptInterface
        public void setTheme(boolean dark) {
            runOnUiThread(() -> {
                int bg = Color.parseColor(dark ? "#15130F" : "#F6F1E7");
                Window w = getWindow();
                w.setStatusBarColor(bg);
                w.setNavigationBarColor(bg);
                View decor = w.getDecorView();
                int flags = decor.getSystemUiVisibility();
                if (dark) {
                    flags &= ~(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
                } else {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
                decor.setSystemUiVisibility(flags);
            });
        }

        @JavascriptInterface
        public void openServerDialog() {
            runOnUiThread(MainActivity.this::showServerDialog);
        }

        @JavascriptInterface
        public void toast(String msg) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
        }
    }
}
