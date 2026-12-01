#!/usr/bin/env bash
# Compila las apps de desarrollo para un teléfono físico en la misma red Wi-Fi.
# Genera APK que apuntan a http://<IP-de-esta-máquina>:3101/api/ y las deja en
# apk/desarrollo/wifi/.
#
# Uso:
#   ./scripts/build-dev-wifi.sh
#   ./scripts/build-dev-wifi.sh 192.168.1.50
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

IP="${1:-}"
if [[ -z "$IP" ]]; then
  IP="$(ip route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit } }')"
fi

if [[ -z "$IP" ]]; then
  echo "No se pudo detectar la IP de la máquina."
  echo "Ejecuta: ./scripts/build-dev-wifi.sh <IP-de-tu-PC>"
  exit 1
fi

if [[ -z "${JAVA_HOME:-}" ]]; then
  echo "Aviso: JAVA_HOME no está definido."
  echo "Si el build falla por jlink, exporta un JDK 17 antes de ejecutar el script."
  echo
fi

FIRMA_VERSION="$(grep '^VERSION_NAME=' mobile/version.properties | cut -d= -f2)"
TOKEN_VERSION="$(grep '^VERSION_NAME=' sirpefoffice-token/version.properties | cut -d= -f2)"
API_URL="http://${IP}:3101/api/"

echo "Compilando apps de desarrollo para Wi-Fi"
echo "  API: $API_URL"
echo

(
  cd mobile
  ./gradlew :app:assembleDebug -PsirpefBaseUrl="$API_URL" --console=plain
)

(
  cd sirpefoffice-token
  ./gradlew :app:assembleDebug -PsirpefBaseUrl="$API_URL" --console=plain
)

mkdir -p apk/desarrollo/wifi
cp mobile/app/build/outputs/apk/debug/app-debug.apk \
  "apk/desarrollo/wifi/SirpefOffice-Firma-${FIRMA_VERSION}-dev-wifi.apk"
cp sirpefoffice-token/app/build/outputs/apk/debug/app-debug.apk \
  "apk/desarrollo/wifi/SirpefOffice-Token-${TOKEN_VERSION}-dev-wifi.apk"

echo
echo "APK generadas:"
echo "  apk/desarrollo/wifi/SirpefOffice-Firma-${FIRMA_VERSION}-dev-wifi.apk"
echo "  apk/desarrollo/wifi/SirpefOffice-Token-${TOKEN_VERSION}-dev-wifi.apk"
echo

if curl -fsS --max-time 3 "http://${IP}:3101/api/health" >/dev/null 2>&1; then
  echo "API accesible en la red: http://${IP}:3101/api/health"
else
  echo "Aviso: no se pudo comprobar http://${IP}:3101/api/health"
  echo "Revisa que el backend esté levantado y que el firewall permita el puerto 3101."
fi

echo
echo "Web local:  http://${IP}:5173"
echo "APK:        http://${IP}:8091/  (sirve la carpeta con el comando de abajo)"
echo
echo "Instalar por depuración inalámbrica:"
echo "  adb pair <ip-del-telefono>:<puerto-de-vinculacion>"
echo "  adb connect <ip-del-telefono>:<puerto-de-adb>"
echo "  adb install -r apk/desarrollo/wifi/SirpefOffice-Firma-${FIRMA_VERSION}-dev-wifi.apk"
echo "  adb install -r apk/desarrollo/wifi/SirpefOffice-Token-${TOKEN_VERSION}-dev-wifi.apk"
echo
echo "O servir las APK para descargarlas desde el teléfono:"
echo "  python3 -m http.server 8091 --bind 0.0.0.0 --directory apk/desarrollo/wifi"
echo
echo "Si abres la web desde el teléfono, agrega http://${IP}:5173 a CORS_ORIGIN"
echo "en backend/.env y reinicia el backend."
