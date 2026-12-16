# Sistema de actualizaciones

La app usa `electron-updater` con un servidor estático (proveedor `generic`).
No requiere firma digital.

- Comprueba si hay una versión nueva **15 segundos después de arrancar** y luego **cada 6 horas**.
- Si hay una versión nueva, la **descarga en segundo plano**.
- El usuario puede instalarla desde **Menú → Actualizaciones → Reiniciar e instalar**.
- Si no la instala manualmente, se instala **al cerrar la app** (y se aplica al volver a abrirla).

## Configuración

La URL se define en `package.json` → `build.publish.url`. Al compilar, electron-builder
la escribe en `app-update.yml` (dentro de la app) y en `latest.yml`.

Valor actual:

```
https://malagarp.orphixhosting.com/updates/radio/
```

También se puede sobrescribir en tiempo de ejecución con la variable de entorno
`RADIO_UPDATE_URL` (útil para pruebas o para cambiar de servidor sin recompilar):

```powershell
$env:RADIO_UPDATE_URL = "https://otro-dominio.com/updates/radio/"
```

El feed debe ser **HTTPS**, público (sin login) y devolver los archivos tal cual.

## Publicar una versión nueva

1. Sube el número de versión en `package.json` (por ejemplo `1.1.1`). No reutilices una versión ya publicada.
2. Compila:

   ```powershell
   npm run dist        # Windows (NSIS)
   npm run dist:linux  # Linux (AppImage)
   ```

3. En la carpeta `dist/` se generan los archivos. Súbelos **todos** a `/updates/radio/` en el servidor:

   **Windows**
   - `latest.yml`
   - `malaga-radio-<version>-win-x64.exe`
   - `malaga-radio-<version>-win-x64.exe.blockmap`

   **Linux**
   - `latest-linux.yml`
   - `malaga-radio-<version>-linux-<arch>.AppImage`
   - `malaga-radio-<version>-linux-<arch>.AppImage.blockmap`

   Usa los nombres exactos que aparezcan dentro de `latest.yml` / `latest-linux.yml`.

4. No renombres los archivos: `latest.yml` contiene el nombre exacto y el `sha512` del instalador.
5. Comprueba que `https://malagarp.orphixhosting.com/updates/radio/latest.yml` se sirve como YAML/texto y no como una página HTML de error.

La primera versión que incluye el updater (**1.1.0**) hay que instalarla a mano.
A partir de ahí, las siguientes se actualizan solas.

## Servidor (ejemplo con nginx)

```nginx
location /updates/radio/ {
    alias /var/www/malaga-radio/;
    autoindex off;
    add_header Cache-Control "no-store";
    types { text/yaml yml; }
}
```

`latest.yml` no debe cachearse. Los instaladores sí pueden cachearse.

Si usas otro servidor, asegúrate de que:
- `latest.yml` responde con `Content-Type: text/yaml` (o similar) y `Cache-Control: no-store`.
- Los `.exe` / `.AppImage` y `.blockmap` son accesibles por URL directa.

## Sin firma digital

- `app-update.yml` se genera **sin `publisherName`**, así que `electron-updater` no exige firma.
- Además, en `main.js` se anula explícitamente el verificador con
  `autoUpdater.verifyUpdateCodeSignature = async () => null;` para que siga funcionando
  aunque en el futuro se añada un `publisherName` por error.
- **Windows SmartScreen** puede avisar la primera vez que se instala el `.exe` descargado
  con el navegador. Es normal en apps sin firma: *Más información → Ejecutar de todas formas*.
- Las actualizaciones que descarga la propia app no llevan Mark-of-the-Web, así que no
  deberían pasar por SmartScreen.
- La integridad se apoya en **HTTPS + SHA512** de `latest.yml`. Si alguien controla el
  servidor o el DNS, puede distribuir código. Si en el futuro se firma la app, quita la
  línea que anula `verifyUpdateCodeSignature` y configura el certificado.

## Probar en desarrollo

`electron-updater` no se activa en desarrollo salvo que se fuerce. Usa:

```powershell
$env:RADIO_DEV_UPDATE = "1"
$env:RADIO_UPDATE_URL = "http://127.0.0.1:8765/"
npm start
```

Sirve un `latest.yml` de prueba en esa URL. La app solo considerará que hay actualización
si la versión del YAML es **mayor** que la de `package.json`.

## Solución de problemas

- **"No disponible"**: estás en desarrollo sin `RADIO_DEV_UPDATE=1`, o la app no está empaquetada.
- **"Error"**: revisa que `latest.yml` exista, sea accesible y que `sha512` y `size` coincidan
  con el instalador.
- **Se descarga pero no se instala**: ejecuta la app instalada (no `npm start`). En Windows debe
  ser el instalador NSIS; una versión portable no se actualiza sola.
- **La versión no cambia**: comprueba que subiste un `latest.yml` con una versión mayor y que
  el servidor no está devolviendo una copia antigua en caché.
- **Ver el detalle**: la app escribe un log en `updates.log` dentro de su carpeta de datos
  (`%APPDATA%\Malaga Radio\updates.log` en Windows).
