"""
CaraCrop local server.
- Scans a local folder for JPG/PNG/WebP images (rejecting SVG & oversized files).
- Automatically detects faces using OpenCV FaceDetectorYN (YuNet).
- Serves EXIF-normalized images so the 100% client-side canvas crop matches face coordinates 1:1.
- Saves client-exported 600x700 JPEG data URLs into an output subfolder without overwriting originals.
"""

from __future__ import annotations

import base64
import io
import json
import mimetypes
import os
import re
import secrets
import sys
import threading
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np
from PIL import Image, ImageOps

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
MODEL_PATH = BASE_DIR / "models" / "face_detection_yunet_2023mar.onnx"

ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MIME_BY_EXT = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}

DEFAULT_OUTPUT_SUBFOLDER = "recortadas_600x700"
DEFAULT_MAX_FILE_MB = 15

# Thread-safe token registry for scanned files (prevents arbitrary path traversal)
_REGISTRY_LOCK = threading.Lock()
_FILE_REGISTRY: dict[str, Path] = {}
_DETECTOR_LOCK = threading.Lock()


def create_face_detector(width: int, height: int, score_threshold: float = 0.62) -> cv2.FaceDetectorYN:
    if not MODEL_PATH.exists():
        raise FileNotFoundError(
            f"No se encontró el modelo YuNet en {MODEL_PATH}. "
            "Descarga face_detection_yunet_2023mar.onnx antes de iniciar."
        )
    return cv2.FaceDetectorYN.create(
        str(MODEL_PATH),
        "",
        (max(1, width), max(1, height)),
        score_threshold,
        0.3,
        5000,
    )


def load_exif_rgb(path_or_bytes: Path | bytes) -> Image.Image:
    if isinstance(path_or_bytes, Path):
        with Image.open(path_or_bytes) as raw:
            img = ImageOps.exif_transpose(raw)
            return img.convert("RGB")
    with Image.open(io.BytesIO(path_or_bytes)) as raw:
        img = ImageOps.exif_transpose(raw)
        return img.convert("RGB")


def detect_faces_pil(pil_rgb: Image.Image) -> list[dict]:
    orig_w, orig_h = pil_rgb.size
    if orig_w < 20 or orig_h < 20:
        return []

    # Resize large images for fast & reliable YuNet inference (max side 1024px)
    max_side = 1024
    scale = 1.0
    if max(orig_w, orig_h) > max_side:
        scale = max_side / float(max(orig_w, orig_h))
        det_w = max(32, int(round(orig_w * scale)))
        det_h = max(32, int(round(orig_h * scale)))
        resized = pil_rgb.resize((det_w, det_h), Image.Resampling.LANCZOS)
    else:
        det_w, det_h = orig_w, orig_h
        resized = pil_rgb

    bgr = cv2.cvtColor(np.asarray(resized), cv2.COLOR_RGB2BGR)

    with _DETECTOR_LOCK:
        detector = create_face_detector(det_w, det_h, score_threshold=0.6)
        _, raw_faces = detector.detect(bgr)

    if raw_faces is None or len(raw_faces) == 0:
        # Second pass with slightly lower threshold for small/angled faces
        with _DETECTOR_LOCK:
            detector = create_face_detector(det_w, det_h, score_threshold=0.45)
            _, raw_faces = detector.detect(bgr)

    if raw_faces is None or len(raw_faces) == 0:
        return []

    inv_scale = 1.0 / scale
    faces = []
    for row in raw_faces:
        x, y, w, h = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        score = float(row[-1])
        # Ignore tiny noise detections (< 2% of image smallest side)
        orig_box_w = w * inv_scale
        orig_box_h = h * inv_scale
        if orig_box_w < min(orig_w, orig_h) * 0.02 or orig_box_h < min(orig_w, orig_h) * 0.02:
            continue
        faces.append(
            {
                "x": round(max(0.0, x * inv_scale), 2),
                "y": round(max(0.0, y * inv_scale), 2),
                "width": round(min(orig_w, orig_box_w), 2),
                "height": round(min(orig_h, orig_box_h), 2),
                "score": round(score, 4),
            }
        )

    # Sort by area * score descending (most prominent face first)
    faces.sort(key=lambda f: f["width"] * f["height"] * f["score"], reverse=True)
    return faces


def pick_folder_native() -> str:
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        selected = filedialog.askdirectory(title="Selecciona la carpeta con fotos")
        root.destroy()
        return selected or ""
    except Exception:
        return ""


def sanitize_filename(name: str) -> str:
    stem = Path(name).stem
    safe = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", stem).strip(" .")
    return safe or "foto"


class CaraCropHandler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def end_headers(self) -> None:
        self.send_header("Connection", "close")
        super().end_headers()

    def log_message(self, format: str, *args) -> None:
        sys.stdout.write(f"[caracrop] {self.address_string()} - {format % args}\n")
        sys.stdout.flush()

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/favicon.ico":
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if parsed.path == "/api/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "modelReady": MODEL_PATH.exists(),
                    "opencvVersion": cv2.__version__,
                },
            )
            return

        if parsed.path == "/api/image":
            params = parse_qs(parsed.query)
            token = (params.get("token") or [""])[0]
            with _REGISTRY_LOCK:
                file_path = _FILE_REGISTRY.get(token)
            if not file_path or not file_path.exists():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Imagen no encontrada."})
                return
            try:
                # Serve EXIF-normalized JPEG/PNG so client canvas coordinates match YuNet detections 1:1
                pil_rgb = load_exif_rgb(file_path)
                buf = io.BytesIO()
                ext = file_path.suffix.lower()
                if ext == ".png":
                    pil_rgb.save(buf, format="PNG")
                    ctype = "image/png"
                else:
                    pil_rgb.save(buf, format="JPEG", quality=92, optimize=True)
                    ctype = "image/jpeg"
                data = buf.getvalue()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "private, max-age=300")
                self.end_headers()
                self.wfile.write(data)
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return

        if parsed.path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/browse-folder":
                folder = pick_folder_native()
                self._send_json(HTTPStatus.OK, {"folder": folder})
                return

            if parsed.path == "/api/scan-folder":
                self._handle_scan_folder()
                return

            if parsed.path == "/api/detect-image":
                self._handle_detect_image()
                return

            if parsed.path == "/api/save-cropped":
                self._handle_save_cropped()
                return

            if parsed.path == "/api/open-folder":
                self._handle_open_folder()
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint no encontrado."})
        except json.JSONDecodeError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON inválido."})
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def _handle_scan_folder(self) -> None:
        payload = self._read_json_body()
        folder_raw = str(payload.get("folder") or "").strip().strip('"')
        recursive = bool(payload.get("recursive", False))
        max_file_mb = float(payload.get("maxFileMb") or DEFAULT_MAX_FILE_MB)
        max_bytes = int(max_file_mb * 1024 * 1024)
        output_subfolder = str(payload.get("outputSubfolder") or DEFAULT_OUTPUT_SUBFOLDER).strip()

        if not folder_raw:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Indica una ruta de carpeta."})
            return

        folder_path = Path(folder_raw).expanduser().resolve()
        if not folder_path.exists() or not folder_path.is_dir():
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": f"La carpeta no existe o no es accesible: {folder_path}"},
            )
            return

        iterator = folder_path.rglob("*") if recursive else folder_path.iterdir()
        items = []
        skipped = []

        for entry in sorted(iterator, key=lambda p: str(p).lower()):
            if not entry.is_file():
                continue
            # Ignore previously exported output subfolder
            rel_parts = entry.relative_to(folder_path).parts
            if output_subfolder and output_subfolder in rel_parts[:-1]:
                continue

            ext = entry.suffix.lower()
            if ext == ".svg":
                skipped.append({"filename": entry.name, "reason": "Formato SVG no permitido."})
                continue
            if ext not in ALLOWED_EXTENSIONS:
                # Ignore non-image files silently unless they look like another image format
                if ext in {".gif", ".bmp", ".tiff", ".tif", ".heic", ".ico", ".avif"}:
                    skipped.append(
                        {
                            "filename": entry.name,
                            "reason": f"Formato no soportado ({ext}). Solo JPG, PNG o WebP.",
                        }
                    )
                continue

            size = entry.stat().st_size
            if size <= 0:
                skipped.append({"filename": entry.name, "reason": "Archivo vacío."})
                continue
            if size > max_bytes:
                skipped.append(
                    {
                        "filename": entry.name,
                        "reason": f"Supera el límite de {max_file_mb:g} MB.",
                    }
                )
                continue

            try:
                pil_rgb = load_exif_rgb(entry)
                width, height = pil_rgb.size
                faces = detect_faces_pil(pil_rgb)
                token = secrets.token_urlsafe(12)
                with _REGISTRY_LOCK:
                    _FILE_REGISTRY[token] = entry

                items.append(
                    {
                        "id": token,
                        "filename": entry.name,
                        "relPath": str(entry.relative_to(folder_path)),
                        "size": size,
                        "mime": MIME_BY_EXT.get(ext, mimetypes.guess_type(entry.name)[0] or "image/jpeg"),
                        "width": width,
                        "height": height,
                        "faces": faces,
                        "imageUrl": f"/api/image?token={token}",
                    }
                )
            except Exception as exc:
                skipped.append({"filename": entry.name, "reason": f"No se pudo analizar: {exc}"})

        self._send_json(
            HTTPStatus.OK,
            {
                "folder": str(folder_path),
                "outputFolder": str(folder_path / output_subfolder),
                "items": items,
                "skipped": skipped,
            },
        )

    def _handle_detect_image(self) -> None:
        payload = self._read_json_body()
        data_url = str(payload.get("dataUrl") or "")
        if not data_url.startswith("data:image/"):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Se esperaba un dataUrl de imagen válido."})
            return
        if data_url.startswith("data:image/svg"):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Formato SVG no permitido."})
            return

        header, _, b64_data = data_url.partition(",")
        raw_bytes = base64.b64decode(b64_data)
        pil_rgb = load_exif_rgb(raw_bytes)
        width, height = pil_rgb.size
        faces = detect_faces_pil(pil_rgb)
        self._send_json(HTTPStatus.OK, {"width": width, "height": height, "faces": faces})

    def _handle_save_cropped(self) -> None:
        payload = self._read_json_body()
        folder_raw = str(payload.get("folder") or "").strip().strip('"')
        output_subfolder = str(payload.get("outputSubfolder") or DEFAULT_OUTPUT_SUBFOLDER).strip()
        items = payload.get("items") or []

        if not folder_raw:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Falta la carpeta destino."})
            return
        if not items:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "No hay imágenes para guardar."})
            return

        base_folder = Path(folder_raw).expanduser().resolve()
        if not base_folder.exists() or not base_folder.is_dir():
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Carpeta no válida: {base_folder}"})
            return

        safe_sub = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", output_subfolder).strip(" .") or DEFAULT_OUTPUT_SUBFOLDER
        out_dir = base_folder / safe_sub
        out_dir.mkdir(parents=True, exist_ok=True)

        saved = []
        used_names: set[str] = set()

        for item in items:
            filename = str(item.get("filename") or "foto.jpg")
            data_url = str(item.get("dataUrl") or "")
            if not data_url.startswith("data:image/jpeg;base64,"):
                continue

            raw_bytes = base64.b64decode(data_url.split(",", 1)[1])
            stem = sanitize_filename(filename)
            candidate = f"{stem}_600x700.jpg"
            counter = 2
            while candidate.lower() in used_names:
                candidate = f"{stem}_{counter}_600x700.jpg"
                counter += 1
            used_names.add(candidate.lower())

            dest = out_dir / candidate
            dest.write_bytes(raw_bytes)
            saved.append({"filename": candidate, "path": str(dest), "bytes": len(raw_bytes)})

        self._send_json(
            HTTPStatus.OK,
            {
                "outputFolder": str(out_dir),
                "savedCount": len(saved),
                "saved": saved,
            },
        )

    def _handle_open_folder(self) -> None:
        payload = self._read_json_body()
        folder_raw = str(payload.get("folder") or "").strip().strip('"')
        if not folder_raw:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Falta la ruta de carpeta."})
            return
        folder_path = Path(folder_raw).expanduser().resolve()
        if not folder_path.exists() or not folder_path.is_dir():
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "La carpeta no existe."})
            return
        try:
            if hasattr(os, "startfile"):
                os.startfile(str(folder_path))
            self._send_json(HTTPStatus.OK, {"opened": True, "folder": str(folder_path)})
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})


def run_server(host: str = "127.0.0.1", port: int = 8765) -> None:
    server = ThreadingHTTPServer((host, port), CaraCropHandler)
    print(f"CaraCrop activo en http://{host}:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nDeteniendo CaraCrop...")
    finally:
        server.server_close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8765"))
    run_server(port=port)
