#!/bin/bash
# Compila android-app/ a un .apk firmado, sin Gradle, usando las
# herramientas de línea de comandos del Android SDK directamente
# (mismo criterio que windows-installer/build-installer.sh: sin
# frameworks pesados).
#
# A diferencia de tizen-app (donde la URL del server se grababa DENTRO del
# paquete en cada deploy), este .apk es genérico — no lleva ninguna URL de
# local grabada adentro: server/routes/android.js se la pasa en cada deploy
# como "extra" del intent que abre la app. Por eso este script solo hace
# falta correrlo cuando cambia el código de la app (android-app/src,
# AndroidManifest.xml, íconos), no en cada deploy — el resultado se commitea
# en android-app/dist/cartelera.apk y el servidor usa siempre esa copia.
#
# Uso:
#   bash android-app/build-apk.sh
#
# Deja el APK firmado en: android-app/.build/out/cartelera.apk
# y además una copia en: android-app/dist/cartelera.apk (la que usa el server)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$SCRIPT_DIR"
BUILD_DIR="$APP_DIR/.build"
OUT_DIR="$BUILD_DIR/out"
DIST_DIR="$APP_DIR/dist"

ANDROID_SDK="$HOME/Library/Android/sdk"
BUILD_TOOLS="$ANDROID_SDK/build-tools/33.0.1"
PLATFORM_JAR="$ANDROID_SDK/platforms/android-33/android.jar"
JAVA_HOME_DIR="/Users/macoem/dev-tools/jdk-17.0.20+8/Contents/Home"
JAVAC="$JAVA_HOME_DIR/bin/javac"
JAVA_BIN="$JAVA_HOME_DIR/bin/java"

AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
APKSIGNER="$BUILD_TOOLS/apksigner"
ZIPALIGN="$BUILD_TOOLS/zipalign"

KEYSTORE="$APP_DIR/keystore/release.keystore"
KEYSTORE_PASSWORD_FILE="$APP_DIR/keystore/password.txt"
KEY_ALIAS="ebcorte"

for bin in "$AAPT2" "$D8" "$APKSIGNER" "$ZIPALIGN" "$JAVAC"; do
  if [ ! -x "$bin" ]; then
    echo "ERROR: no se encontró o no es ejecutable: $bin" >&2
    exit 1
  fi
done
if [ ! -f "$PLATFORM_JAR" ]; then
  echo "ERROR: no se encontró android.jar en $PLATFORM_JAR" >&2
  exit 1
fi
if [ ! -f "$KEYSTORE_PASSWORD_FILE" ]; then
  echo "ERROR: no se encontró $KEYSTORE_PASSWORD_FILE" >&2
  exit 1
fi
KEYSTORE_PASSWORD="$(cat "$KEYSTORE_PASSWORD_FILE" | tr -d '\n')"

echo "==> Limpiando build anterior..."
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/gen" "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$OUT_DIR"

echo "==> Copiando fuentes y recursos..."
cp -R "$APP_DIR/res" "$BUILD_DIR/res"
cp "$APP_DIR/AndroidManifest.xml" "$BUILD_DIR/AndroidManifest.xml"

echo "==> Compilando recursos (aapt2 compile)..."
"$AAPT2" compile --dir "$BUILD_DIR/res" -o "$BUILD_DIR/compiled_res.zip"

echo "==> Enlazando recursos (aapt2 link) -> genera R.java y APK base..."
"$AAPT2" link \
  -o "$BUILD_DIR/base.apk" \
  --manifest "$BUILD_DIR/AndroidManifest.xml" \
  -I "$PLATFORM_JAR" \
  --java "$BUILD_DIR/gen" \
  --auto-add-overlay \
  "$BUILD_DIR/compiled_res.zip"

echo "==> Compilando fuentes Java..."
# Se usan arrays de bash (no @argfiles) para pasar las rutas: la ruta del
# proyecto tiene espacios ("Anuncios en pantalla") y ni javac ni d8
# interpretan comillas dentro de un @argfile de la misma forma, así que
# el array es la única forma portable de pasar cada ruta como un solo
# argumento.
java_sources=()
while IFS= read -r -d '' f; do java_sources+=("$f"); done < <(find "$APP_DIR/src" "$BUILD_DIR/gen" -name '*.java' -print0)
"$JAVAC" \
  -source 8 -target 8 \
  -bootclasspath "$PLATFORM_JAR" \
  -classpath "$PLATFORM_JAR" \
  -d "$BUILD_DIR/classes" \
  "${java_sources[@]}"

echo "==> Convirtiendo a DEX (d8)..."
class_files=()
while IFS= read -r -d '' f; do class_files+=("$f"); done < <(find "$BUILD_DIR/classes" -name '*.class' -print0)
"$D8" --output "$BUILD_DIR/dex" --lib "$PLATFORM_JAR" "${class_files[@]}"

echo "==> Empaquetando APK sin firmar..."
UNSIGNED_APK="$BUILD_DIR/unsigned.apk"
cp "$BUILD_DIR/base.apk" "$UNSIGNED_APK"
(cd "$BUILD_DIR/dex" && zip -q -X "$UNSIGNED_APK" classes.dex)

echo "==> Alineando (zipalign)..."
ALIGNED_APK="$BUILD_DIR/aligned.apk"
"$ZIPALIGN" -f -p 4 "$UNSIGNED_APK" "$ALIGNED_APK"

echo "==> Firmando (apksigner)..."
FINAL_APK="$OUT_DIR/cartelera.apk"
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-pass "pass:$KEYSTORE_PASSWORD" \
  --ks-key-alias "$KEY_ALIAS" \
  --out "$FINAL_APK" \
  "$ALIGNED_APK"

echo "==> Verificando firma..."
"$APKSIGNER" verify "$FINAL_APK"

mkdir -p "$DIST_DIR"
cp "$FINAL_APK" "$DIST_DIR/cartelera.apk"

echo ""
echo "OK: APK generado en $FINAL_APK"
echo "OK: copiado a $DIST_DIR/cartelera.apk (la copia que usa el servidor)"
ls -lh "$FINAL_APK" "$DIST_DIR/cartelera.apk"
