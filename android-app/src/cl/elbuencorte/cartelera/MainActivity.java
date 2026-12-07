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

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import org.json.JSONObject;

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
    // Después de un corte de luz, el router reparte IPs nuevas a todo — la TV
    // se reconecta sola, pero la URL guardada arriba queda apuntando al PC
    // del servidor con su IP VIEJA, y antes de este cambio eso dejaba la
    // cartelera muerta hasta que alguien volviera a hacer el deploy a mano
    // con la IP nueva. Ahora, cuando el WebView no logra cargar, se barre el
    // resto de la misma subred (casi siempre los primeros 3 octetos no
    // cambian aunque DHCP reparta otro último número) buscando a quien
    // conteste /api/discover con el cuerpo esperado — si aparece, se seguro
    // que es este servidor (no cualquier otro aparato con algo en ese
    // puerto) y se reintenta con esa IP nueva, sin que nadie toque nada.
    private static final int SCAN_CONNECT_TIMEOUT_MS = 800;
    private static final int SCAN_THREAD_POOL_SIZE = 24;
    private static final int SCAN_TOTAL_TIMEOUT_SECONDS = 20;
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
                if (hadError) discoverAndReload();
            }
        }, RETRY_DELAY_MS);
    }

    // Corre en un hilo aparte (HttpURLConnection/el barrido bloquean, y acá
    // no se puede hacer red en el hilo principal) — si encuentra un servidor
    // en otra IP, lo guarda y recarga con esa; si no, recarga igual con la
    // URL de siempre (deja que el próximo "onReceivedError" dispare otro
    // intento, el mismo mecanismo de antes).
    private void discoverAndReload() {
        final String currentUrl = resolvePlayerUrl(getIntent());
        new Thread(new Runnable() {
            @Override
            public void run() {
                final String discovered = discoverServerUrl(currentUrl);
                handler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (discovered != null && !discovered.equals(currentUrl)) {
                            getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                                .edit().putString(PREF_PLAYER_URL, discovered).apply();
                            loadPlayer(discovered);
                        } else if (hadError) {
                            loadPlayer(currentUrl);
                        }
                    }
                });
            }
        }).start();
    }

    // null si ni la IP guardada ni nadie más en la subred contestó (red
    // todavía caída, servidor apagado de verdad, etc.) — en ese caso no hay
    // nada que descubrir todavía y hay que esperar al próximo intento.
    private String discoverServerUrl(String baseUrl) {
        ParsedUrl parsed = ParsedUrl.parse(baseUrl);
        if (parsed == null) return null;

        // Puede que el problema haya sido otra cosa (ej. un corte de un
        // segundo) y la IP guardada siga sirviendo — probarla primero evita
        // un barrido completo innecesario.
        if (checkDiscoverAt(parsed.host, parsed.port)) return baseUrl;

        String[] octets = parsed.host.split("\\.");
        if (octets.length != 4) return null;
        final String prefix = octets[0] + "." + octets[1] + "." + octets[2] + ".";
        final int port = parsed.port;

        ExecutorService pool = Executors.newFixedThreadPool(SCAN_THREAD_POOL_SIZE);
        final AtomicReference<String> foundHost = new AtomicReference<>(null);
        final CountDownLatch latch = new CountDownLatch(254);
        for (int i = 1; i <= 254; i++) {
            final String candidate = prefix + i;
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (foundHost.get() == null && checkDiscoverAt(candidate, port)) {
                            foundHost.compareAndSet(null, candidate);
                        }
                    } finally {
                        latch.countDown();
                    }
                }
            });
        }
        try {
            latch.await(SCAN_TOTAL_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        pool.shutdownNow();

        String host = foundHost.get();
        if (host == null) return null;
        return "http://" + host + ":" + port + parsed.path;
    }

    // Confirma que quien contesta en esa IP es de verdad este servidor (y no
    // cualquier otro aparato de la red con algo escuchando en ese puerto)
    // revisando la forma exacta de la respuesta, no solo que contestó algo.
    private boolean checkDiscoverAt(String host, int port) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://" + host + ":" + port + "/api/discover");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(SCAN_CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(SCAN_CONNECT_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return false;
            InputStream in = conn.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[256];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            JSONObject json = new JSONObject(out.toString("UTF-8"));
            return "ebcorte-cartelera".equals(json.optString("app"));
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static class ParsedUrl {
        String host;
        int port;
        String path;

        static ParsedUrl parse(String s) {
            try {
                URL u = new URL(s);
                ParsedUrl p = new ParsedUrl();
                p.host = u.getHost();
                p.port = u.getPort() == -1 ? 4010 : u.getPort();
                p.path = u.getFile();
                if (p.path == null || p.path.isEmpty()) p.path = "/";
                return p;
            } catch (Exception e) {
                return null;
            }
        }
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
