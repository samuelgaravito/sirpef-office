# SirpefOffice Firma (Android)

Aplicación nativa para aprobar y firmar memorándums de SirpefOffice desde el
teléfono. La identidad se valida con SVA y la firma se sella en el backend.

## Requisitos

- JDK 17 (con `jlink`).
- Android SDK Platform 35 y Build-Tools 35.
- `local.properties` con `sdk.dir=/ruta/al/android-sdk`.

```bash
export JAVA_HOME=/home/toor/jdk17
export ANDROID_HOME=/home/toor/android-sdk
```

## Comandos

Desarrollo (se instala como «SirpefOffice Firma Dev», al lado de producción):

```bash
./gradlew :app:testDebugUnitTest :app:lintDebug
./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Producción (requiere el keystore de la raíz del repositorio):

```bash
./mobile/scripts/create-release-keystore.sh   # una sola vez
./gradlew :app:assembleRelease
adb install -r app/build/outputs/apk/release/app-release.apk
```

La versión se lee de `version.properties` y se puede sobrescribir con
`-PversionCode=... -PversionName=...`.

## URLs

El build `debug` usa por defecto:

- SVA: `http://10.0.2.2:5005/` (emulador → host).
- SirpefOffice: `http://10.0.2.2:3101/api/`.
- Paquete: `ve.gob.mppef.sirpefoffice.firma.dev`.

El build `release` usa por defecto las URLs de producción y solo permite
HTTPS:

- SVA: `https://sva.mppef.gob.ve/`
- SirpefOffice: `https://sirpefoffice.mppef.gob.ve/api/`

Para un teléfono físico con backend local:

```bash
./gradlew :app:assembleDebug \
  -PsvaBaseUrl=http://192.168.1.50:5005/ \
  -PsirpefBaseUrl=http://192.168.1.50:3101/api/
```

Para otro entorno de producción:

```bash
./gradlew :app:assembleRelease \
  -PsvaBaseUrl=https://sva.ejemplo.gob.ve/ \
  -PsirpefBaseUrl=https://sirpefoffice.ejemplo.gob.ve/api/
```

Mientras el servidor no tenga TLS, se puede compilar un release temporal por
HTTP con `-PallowHttpRelease=true`:

```bash
./gradlew :app:assembleRelease \
  -PsvaBaseUrl=http://bfesirpef.mppef.gob.ve/ \
  -PsirpefBaseUrl=http://sirpefoffice.mppef.gob.ve/api/ \
  -PallowHttpRelease=true
```

## Teléfono físico por Wi-Fi

El APK de emulador apunta a `10.0.2.2`. Para un teléfono en la misma red:

```bash
export JAVA_HOME=/ruta/al/jdk17
./scripts/build-dev-wifi.sh
```

El script detecta la IP de la máquina, compila Firma y Token con
`http://IP:3101/api/` y las deja en `apk/desarrollo/wifi/`. Comprueba desde el
navegador del teléfono que `http://IP:3101/api/health` responde.

Instalación por depuración inalámbrica:

```bash
adb pair <ip-del-telefono>:<puerto-de-vinculacion>
adb connect <ip-del-telefono>:<puerto-de-adb>
adb install -r apk/desarrollo/wifi/SirpefOffice-Firma-0.3.1-dev-wifi.apk
```

O sirve las APK en el puerto 8091:

```bash
python3 -m http.server 8091 --bind 0.0.0.0 --directory apk/desarrollo/wifi
```

y abre `http://IP:8091/` en el teléfono. Si vas a usar la web desde el
teléfono, agrega `http://IP:5173` a `CORS_ORIGIN` en `backend/.env` y reinicia
el backend.

## Estructura

```text
app/src/main/java/ve/gob/mppef/sirpefoffice/firma/
  data/        API, modelos, Keystore, sesión cifrada, PDF, utilidades
  ui/          ViewModel, navegación, tema y pantallas Compose
    components/  lienzo de firma, QR, diálogo de firma
    screens/     login, inicio, documento, certificado, identidad, escáner QR
```

Documentación completa: [`../docs/MOVIL.md`](../docs/MOVIL.md).
Token de autorización: [`../docs/TOKEN.md`](../docs/TOKEN.md).

## Desbloqueo de exportación

El botón central **+** abre la cámara para escanear el QR que muestra la web
al exportar un documento firmado. Al leerlo, la app canjea el código
automáticamente con `POST /api/mobile/export-unlock` y deja la sesión web
lista para **una sola descarga**. No pide biometría adicional: el login diario
con huella y Token ya autenticó el teléfono. Requiere el permiso `CAMERA`; si
el usuario lo deniega, la pantalla explica cómo activarlo en Ajustes.

## Probar sin SVA

El APK **debug** incluye un acceso local visible solo en desarrollo. Con el
backend en `AUTH_MODE=local`, pulsa **«Probar con cuenta local (debug)»** y usa
`admin@sirpefoffice.local` / `sirpefoffice` (o tu `SEED_ADMIN_*`). Luego crea un
pendiente con `cd ../backend && npm run demo:review`.

La firma exige biometría fuerte; enrola una huella en el dispositivo o
emulador antes de probar. Detalle completo en [`../docs/MOVIL.md`](../docs/MOVIL.md).

## Identidad visual

La app sigue la paleta de SirpefOffice (`#02152E`, `#041E42`, `#3C6FB0`,
`#06E3BD`, `#F7F9FC`) y usa **Source Sans 3** para la interfaz y **Caveat**
para la firma tipográfica. Licencias en [`FUENTES.md`](FUENTES.md).

## Notas

- La app no guarda la contraseña de SVA.
- La clave de firma es EC P-256 en el Android Keystore, ligada a biometría.
- El sellado exige el código de 6 dígitos de **SirpefOffice Token**.
- El APK debug es otra app (`...firma.dev`): no reemplaza a producción, pero
  tampoco comparte su sesión. Para desarrollar usa el backend local o un
  usuario de pruebas; vincularlo con el mismo usuario revoca el teléfono de
  producción.
- El acceso HTTP solo está permitido en debug. En producción la app exige
  HTTPS y `usesCleartextTraffic=false`.
- Esta versión no sube PDFs externos, no usa OTP por correo y no tiene push.
