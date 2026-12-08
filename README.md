# CaraCrop

Interfaz web para analizar una carpeta de fotos, detectar rostros automáticamente y aplicar el recorte **`client-photo-crop`** 100% en cliente sin librerías externas, generando imágenes ligeras de **700×600 px (JPEG)**.

- **Demo online (GitHub Pages):** https://giodurane.github.io/caracrop/ *(100% privado en tu navegador con detección facial en WebAssembly, guardado en carpeta o descarga `.zip`)*
- **Modo servidor local:** ejecuta `python server.py` para usar OpenCV YuNet (`FaceDetectorYN`) y rutas directas del sistema.

## Características

- **Detección automática de rostros**: analiza todas las fotos válidas de una carpeta y calcula automáticamente el zoom y encuadre enfocado en los rostros detectados (uno o varios).
- **Skill `client-photo-crop` 100% en cliente (sin librerías externas)**:
  - Validación de formato (`JPG`, `PNG`, `WebP`, rechazando `SVG`) y tamaño máximo (15 MB).
  - Modal `<dialog>` nativo con visor `7:6` (700×600 px) — y presets opcionales `5:6` (300×360 px) y `1:1` (avatar).
  - Guía visual opcional (regla de tercios + óvalo de retrato) y visualización de rostros detectados.
  - Slider de zoom (`1×–3×`) y arrastre suave con Pointer Events (`touch-action: none` + `setPointerCapture`).
  - `clampCropOffsets` con escala `cover` para impedir bordes vacíos al arrastrar o hacer zoom.
  - Exportación en `<canvas>` oculto a JPEG ligero (`data:image/jpeg;base64,...`) y guardado por lotes en `<carpeta>/recortadas_700x600/`.
- **Tests unitarios**: cubren `clampCropOffsets`, `computeSourceCropRect`, `computeFaceCropState` y `validateImageFile`.

## Uso

1. Inicia el servidor local:
   ```powershell
   python server.py
   ```
2. Abre [http://127.0.0.1:8765](http://127.0.0.1:8765) en tu navegador.
3. Pulsa **Elegir carpeta…** (o pega la ruta) y haz clic en **Analizar y recortar**.
4. Revisa las vistas previas, ajusta manualmente cualquiera con **Ajustar recorte** si lo deseas, y pulsa **Guardar todas en carpeta (700×600)**.

## Tests unitarios

```powershell
node --test tests/crop-math.test.mjs
```
