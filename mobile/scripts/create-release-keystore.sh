#!/usr/bin/env bash
# Crea el keystore de producción que firma las apps Android de SirpefOffice.
# Se ejecuta UNA SOLA VEZ. Guarda una copia de seguridad de los dos archivos:
#   - keystore/sirpefoffice-release.jks
#   - keystore.properties
# Si se pierden, no se podrán instalar actualizaciones encima de la app publicada.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KEYSTORE_DIR="$ROOT_DIR/keystore"
KEYSTORE_FILE="$KEYSTORE_DIR/sirpefoffice-release.jks"
PROPERTIES_FILE="$ROOT_DIR/keystore.properties"
ALIAS="sirpefoffice"

if [[ -e "$KEYSTORE_FILE" || -e "$PROPERTIES_FILE" ]]; then
  echo "Ya existe $KEYSTORE_FILE o $PROPERTIES_FILE."
  echo "No se sobrescribe nada. Si quieres crear otro, muévelos antes."
  exit 1
fi

KEYTOOL=""
if [[ -n "${JAVA_HOME:-}" && -x "$JAVA_HOME/bin/keytool" ]]; then
  KEYTOOL="$JAVA_HOME/bin/keytool"
elif command -v keytool >/dev/null 2>&1; then
  KEYTOOL="$(command -v keytool)"
fi

if [[ -z "$KEYTOOL" ]]; then
  echo "No se encontró keytool. Define JAVA_HOME con un JDK 17 y vuelve a intentarlo."
  exit 1
fi

echo "Keystore de producción de SirpefOffice"
echo "Guarda la contraseña en un lugar seguro: la necesitarás para cada release."
read -r -s -p "Contraseña del keystore: " STORE_PASSWORD
echo
read -r -s -p "Repite la contraseña: " STORE_PASSWORD_CONFIRM
echo

if [[ -z "$STORE_PASSWORD" ]]; then
  echo "La contraseña no puede estar vacía."
  exit 1
fi
if [[ "$STORE_PASSWORD" != "$STORE_PASSWORD_CONFIRM" ]]; then
  echo "Las contraseñas no coinciden."
  exit 1
fi

mkdir -p "$KEYSTORE_DIR"

"$KEYTOOL" -genkeypair -v \
  -keystore "$KEYSTORE_FILE" \
  -alias "$ALIAS" \
  -keyalg RSA \
  -keysize 4096 \
  -validity 10000 \
  -storepass "$STORE_PASSWORD" \
  -keypass "$STORE_PASSWORD" \
  -dname "CN=SirpefOffice, OU=Firma Electronica, O=MPPEF, L=Caracas, C=VE"

cat > "$PROPERTIES_FILE" <<EOF
storeFile=keystore/sirpefoffice-release.jks
storePassword=$STORE_PASSWORD
keyAlias=$ALIAS
keyPassword=$STORE_PASSWORD
EOF

chmod 600 "$KEYSTORE_FILE" "$PROPERTIES_FILE"

cat <<'EOF'

Listo. Se crearon:
  - keystore/sirpefoffice-release.jks
  - keystore.properties

Ambos están ignorados por git. Haz una copia de seguridad fuera del equipo.
Para compilar producción:
  cd mobile
  ./gradlew :app:assembleRelease
EOF
