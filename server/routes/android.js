const path = require('path');
const fs = require('fs');
const express = require('express');
const { broadcast } = require('../ws');
const { detectServerIp } = require('../network-info');
const { spawnSafe, killTree } = require('../spawn-safe');
const jobLock = require('../job-lock');

const router = express.Router();
const INSTALL_ROOT = path.join(__dirname, '..', '..');
const ADB_EXE = path.join(INSTALL_ROOT, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
// App propia (WebView a pantalla completa, android-app/), compilada una sola
// vez con android-app/build-apk.sh y commiteada acá — mismo criterio que
// tizen-studio-installer.exe: un binario ya armado, listo para que el
// servidor lo instale con "adb install" sin depender de tener el SDK de
// Android completo en el PC del local. No lleva ninguna URL grabada adentro:
// la URL de la cartelera se la pasa este mismo deploy() como "extra" del
// intent que abre la app (ver MainActivity.java), así un solo .apk sirve
// para cualquier local/pantalla sin recompilar.
const CARTELERA_APK_PATH = path.join(INSTALL_ROOT, 'android-app', 'dist', 'cartelera.apk');
const CARTELERA_PACKAGE = 'cl.elbuencorte.cartelera';
const CARTELERA_COMPONENT = `${CARTELERA_PACKAGE}/.MainActivity`;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
// Igual que IPV4_RE pero con un ":puerto" opcional al final — para el caso
// de "Depuración inalámbrica" (ver parseTarget más abajo), donde el puerto
// de conexión real no es el 5555 de siempre.
const IPV4_WITH_PORT_RE = /^(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?$/;
// Subido de 60s a 90s: el deploy ahora hace más llamadas de adb en serie
// (conectar, listar paquetes, abrir el navegador, revisar qué quedó en
// primer plano) para confirmar de verdad que la TV cambió de pantalla, no
// solo que el comando no devolvió un error.
const JOB_TIMEOUT_MS = 90 * 1000;

function adbAvailable() {
  return fs.existsSync(ADB_EXE);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// La IP de la TV puede venir sola ("192.168.1.42", el puerto clásico 5555
// de siempre) o con su propio puerto ("192.168.1.42:41231") — los Android/
// Google TV modernos (Android 11+) separan "Depuración USB" de "Depuración
// inalámbrica" (Wireless debugging): esta última no escucha en el 5555
// fijo de antes, sino en un puerto que cambia cada vez y que primero hay
// que emparejar con un código (ver /pair más abajo) antes de poder
// conectar normalmente — el puerto de conexión real que muestra esa
// pantalla de la TV es distinto al puerto de emparejamiento.
function parseTarget(tvIp) {
  const [host, port] = String(tvIp).split(':');
  return `${host}:${port || '5555'}`;
}

router.get('/check', (req, res) => {
  res.json({ ready: adbAvailable(), serverIp: detectServerIp(), busy: jobLock.isBusy(), busyWith: jobLock.currentLabel() });
});

// Emparejamiento de "Depuración inalámbrica" (Android 11+): a diferencia
// del modo viejo (activar un toggle y listo, puerto 5555 fijo), este exige
// un "adb pair" único con un código de 6 dígitos ANTES de poder conectar —
// la TV muestra una pantalla separada para esto ("Emparejar dispositivo con
// código"), con su propia IP:puerto (normalmente distinto del puerto de
// conexión real que se usa después en "IP de la TV"). Solo hace falta una
// vez por TV; una vez emparejada, sigue sirviendo aunque se reinicie la TV.
router.post('/pair', (req, res) => {
  const { pairAddress, code } = req.body;
  if (!pairAddress || !IPV4_WITH_PORT_RE.test(pairAddress) || !pairAddress.includes(':')) {
    return res.status(400).json({ error: 'La dirección de emparejamiento debe ser IP:puerto (la que muestra la TV)' });
  }
  if (!code || !/^\d{6}$/.test(String(code))) {
    return res.status(400).json({ error: 'El código de emparejamiento son 6 dígitos' });
  }
  if (!adbAvailable()) return res.status(409).json({ error: 'No se encontraron las herramientas de Android en este PC' });

  broadcast('android:log', { line: `Emparejando con ${pairAddress}...` });
  const started = runTrackedJob({
    label: 'android-pair',
    doneEvent: 'android:done',
    logEvent: 'android:log',
    fn: async (cancelToken) => {
      const { output } = await runAdb(['pair', pairAddress, String(code)], 'android:log', cancelToken);
      const ok = /success|paired/i.test(output);
      broadcast('android:log', {
        line: ok
          ? '==> Emparejado. Ahora escribe la IP y el puerto de CONEXIÓN (no el de emparejamiento) en "IP de la TV" de abajo.'
          : '==> No se pudo emparejar — revisa que el código no haya expirado (son válidos por poco tiempo) y vuelve a intentar con uno nuevo.',
      });
      return ok;
    },
  });

  if (!started) return res.status(409).json({ error: `Ya hay una operación en curso (${jobLock.currentLabel()})` });
  res.status(202).json({ started: true });
});

// Corre un comando de adb y manda la salida por WebSocket a medida que
// llega. Resuelve con {code, output} siempre que el proceso haya podido
// correr — adb no siempre refleja el éxito real en su código de salida
// (connect/am start suelen devolver 0 incluso cuando fallan), así que cada
// caller decide si además necesita revisar el texto de salida.
function runAdb(args, logEvent = 'android:log', cancelToken) {
  return new Promise((resolve, reject) => {
    const child = spawnSafe(ADB_EXE, args);
    if (cancelToken) cancelToken.activeChild = child;
    let output = '';
    const forward = (data) => {
      output += data.toString();
      data
        .toString()
        .split('\n')
        .filter((l) => l.trim())
        .forEach((line) => broadcast(logEvent, { line }));
    };
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

// Corre `fn` bajo el candado global, con un timeout real (broadcast de
// fallo + liberar el candado) si se cuelga — ej. un `adb connect` contra una
// TV apagada o cuya wifi descarta el paquete en silencio en vez de
// rechazarlo, que si no tendría a esta ruta "ocupada" para siempre.
function runTrackedJob({ label, doneEvent, logEvent, fn }) {
  if (!jobLock.tryAcquire(label)) return false;

  // `cancelToken.activeChild` deja rastro del proceso de adb que esté
  // corriendo en este momento preciso, para poder matarlo DE VERDAD (no
  // solo dejar de esperarlo) si el timeout se cumple — sin esto, un "adb
  // connect" colgado contra una TV que descarta paquetes en silencio
  // seguía corriendo de fondo después de que el panel ya mostraba el error,
  // y un reintento inmediato lanzaba un segundo adb en paralelo con el
  // primero, mezclando la salida de ambos en el mismo registro.
  const cancelToken = { activeChild: null };
  let settled = false;
  const timeoutId = setTimeout(() => {
    if (cancelToken.activeChild) killTree(cancelToken.activeChild);
    finish(false, `Cancelado — tardó más de ${JOB_TIMEOUT_MS / 1000}s.`);
  }, JOB_TIMEOUT_MS);

  function finish(success, errorLine) {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutId);
    if (errorLine) broadcast(logEvent, { line: errorLine });
    broadcast(doneEvent, { success, error: errorLine || null });
    jobLock.release(label);
  }

  fn(cancelToken)
    .then((success = true) => finish(success))
    .catch((err) => finish(false, `Error: ${err.message}`));

  return true;
}

async function currentForegroundPackage(target, cancelToken) {
  // "dumpsys window windows" es más viejo pero más compatible entre
  // versiones de Android TV que el "dumpsys window" más nuevo — se prueban
  // los dos patrones de línea que trae históricamente ("mCurrentFocus" y
  // "mFocusedApp") porque el formato cambió entre versiones de Android.
  const { output } = await runAdb(['-s', target, 'shell', 'dumpsys', 'window', 'windows'], 'android:log', cancelToken);
  const line = output.split('\n').find((l) => /mCurrentFocus|mFocusedApp/.test(l)) || '';
  const match = line.match(/([a-zA-Z0-9_.]+)\/[a-zA-Z0-9_.$]+/);
  return match ? match[1] : null;
}

async function deploy(tvIp, playerUrl, cancelToken) {
  const target = parseTarget(tvIp);
  broadcast('android:log', { line: `==> Conectando a ${target}...` });
  const { output: connectOutput } = await runAdb(['connect', target], 'android:log', cancelToken);
  if (!/connected/i.test(connectOutput)) {
    throw new Error(
      'No se pudo conectar. Revisa que la depuración por red/USB esté activada en la TV y que la IP sea correcta. ' +
        'Si la TV es un Android/Google TV moderno (Android 11+) con "Depuración inalámbrica", puede que use un puerto ' +
        'distinto a 5555 y necesite emparejarse primero con el botón de abajo.'
    );
  }

  if (!fs.existsSync(CARTELERA_APK_PATH)) {
    throw new Error('No se encontró android-app/dist/cartelera.apk junto al programa. Reinstala con la versión más reciente.');
  }

  broadcast('android:log', { line: '==> Instalando la app "Cartelera El Buen Corte" en la TV...' });
  const { output: installOutput } = await runAdb(['-s', target, 'install', '-r', CARTELERA_APK_PATH], 'android:log', cancelToken);
  if (!/success/i.test(installOutput)) {
    const lastLine = installOutput.trim().split('\n').pop() || installOutput;
    throw new Error(`La TV rechazó la instalación de la app (${lastLine}).`);
  }

  broadcast('android:log', { line: `==> Abriendo la app con ${playerUrl}...` });
  const start = await runAdb(
    [
      '-s', target, 'shell', 'am', 'start',
      '-n', CARTELERA_COMPONENT,
      '-a', 'android.intent.action.MAIN',
      '-e', 'player_url', playerUrl,
    ],
    'android:log',
    cancelToken
  );
  if (start.code !== 0 || /error/i.test(start.output)) {
    throw new Error('La TV no abrió la app recién instalada.');
  }

  // "am start" puede "funcionar" (código 0, sin la palabra "error") y aun
  // así no haber dejado la app realmente en pantalla — se confirma
  // revisando qué app quedó de verdad en primer plano después de intentarlo.
  await sleep(1500);
  const foreground = await currentForegroundPackage(target, cancelToken);
  if (foreground && foreground !== CARTELERA_PACKAGE) {
    throw new Error(`La TV no quedó mostrando la app (sigue en "${foreground}") — prueba de nuevo o reinicia la TV.`);
  }
  broadcast('android:log', {
    line: '==> Listo. "Cartelera El Buen Corte" ya está instalada — búscala en el menú Apps de la TV.',
  });
}

router.post('/deploy', (req, res) => {
  const { tvIp, serverIp } = req.body;
  if (!tvIp || !IPV4_WITH_PORT_RE.test(tvIp)) return res.status(400).json({ error: 'La IP de la TV no es válida' });
  if (!serverIp || !IPV4_RE.test(serverIp)) return res.status(400).json({ error: 'La IP del servidor no es válida' });
  if (!adbAvailable()) return res.status(409).json({ error: 'No se encontraron las herramientas de Android en este PC' });

  const screenId = req.body.screenId || 1; // 1 = la única pantalla que existía antes de haber perfiles
  const playerUrl = `http://${serverIp}:4010/player/${screenId}`;
  broadcast('android:log', { line: `Conectando con ${tvIp}...` });
  const started = runTrackedJob({
    label: 'android-deploy',
    doneEvent: 'android:done',
    logEvent: 'android:log',
    fn: (cancelToken) => deploy(tvIp, playerUrl, cancelToken),
  });

  if (!started) return res.status(409).json({ error: `Ya hay una operación en curso (${jobLock.currentLabel()})` });
  res.status(202).json({ started: true });
});

router.use((err, req, res, next) => {
  if (err) return res.status(400).json({ error: err.message });
  next();
});

module.exports = router;
