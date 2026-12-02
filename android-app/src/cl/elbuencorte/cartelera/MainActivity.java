package cl.elbuencorte.cartelera;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * App mínima: abre, a pantalla completa, la cartelera que corre en el
 * servidor (mismo rol que tizen-app/index.html para la TV Samsung). Si la
 * carga falla (el PC del servidor todavía no prendió, la wifi se cayó un
 * instante, etc.) reintenta sola cada pocos segundos en vez de quedarse en
 * una pantalla de error para siempre.
 *
 * A diferencia de Tizen (donde la URL del server se grababa DENTRO del
 * paquete antes de instalar), acá no se recompila nada en cada deploy:
 * server/routes/android.js instala siempre el mismo .apk ya armado y le
 * pasa la URL como "extra" del intent que abre la app (-e player_url ...).
 * Esa URL se guarda en SharedPreferences la primera vez que llega, para
 * que la app la siga usando sola si la TV se reinicia o alguien la abre
 * desde el menú Apps en vez de por el botón del panel.
 */
public class MainActivity extends Activity {
    private static final long RETRY_DELAY_MS = 4000;
    private static final String PREFS_NAME = "cartelera";
    private static final String PREF_PLAYER_URL = "player_url";
    private WebView webView;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean hadError = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_FULLSCREEN
        );

        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                hadError = true;
                scheduleRetry();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                hadError = false;
            }
        });

        loadPlayer(resolvePlayerUrl(getIntent()));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // launchMode="singleTask": si la app ya estaba abierta, un nuevo
        // "am start" (ej. otro deploy desde el panel con otra pantalla/URL)
        // llega acá en vez de pasar por onCreate de nuevo.
        setIntent(intent);
        loadPlayer(resolvePlayerUrl(intent));
    }

    private String resolvePlayerUrl(Intent intent) {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String fromIntent = intent != null ? intent.getStringExtra(PREF_PLAYER_URL) : null;
        if (fromIntent != null && !fromIntent.trim().isEmpty()) {
            prefs.edit().putString(PREF_PLAYER_URL, fromIntent).apply();
            return fromIntent;
        }
        String saved = prefs.getString(PREF_PLAYER_URL, null);
        if (saved != null && !saved.trim().isEmpty()) return saved;
        return getString(R.string.player_url);
    }

    private void loadPlayer(String url) {
        webView.loadUrl(url);
    }

    private void scheduleRetry() {
        handler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (hadError) loadPlayer(resolvePlayerUrl(getIntent()));
            }
        }, RETRY_DELAY_MS);
    }

    @Override
    protected void onResume() {
        super.onResume();
        webView.onResume();
    }

    @Override
    protected void onPause() {
        webView.onPause();
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemUi();
    }

    private void hideSystemUi() {
        webView.setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        );
    }
}
