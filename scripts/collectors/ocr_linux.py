"""Linux image OCR worker using RapidOCR (ONNX Runtime), matching ocr.swift JSON output."""
import json
import sys


def _recognize_one(engine, image_mod, path):
    try:
        with image_mod.open(path) as img:
            width, height = img.size
        result, _ = engine(path)
        lines = []
        for item in result or []:
            if not isinstance(item, (list, tuple)) or len(item) < 3:
                continue
            polygon, text, confidence = item[0], item[1], item[2]
            xs = [float(pt[0]) for pt in polygon]
            ys = [float(pt[1]) for pt in polygon]
            min_x = min(xs) / width if width else 0.0
            max_x = max(xs) / width if width else 0.0
            min_y = min(ys) / height if height else 0.0
            max_y = max(ys) / height if height else 0.0
            lines.append({
                'text': str(text),
                'confidence': float(confidence),
                'box': [
                    round(min_x, 6),
                    round(max(0.0, 1.0 - max_y), 6),
                    round(max(0.0, max_x - min_x), 6),
                    round(max(0.0, max_y - min_y), 6),
                ],
            })
        return {'path': path, 'ok': True, 'method': 'RapidOCR', 'lines': lines}
    except Exception:
        return {'path': path, 'ok': False, 'error': '图片文字识别失败'}


def _emit(payload):
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True), flush=True)


def _load_runtime():
    from PIL import Image
    from rapidocr_onnxruntime import RapidOCR
    return RapidOCR(), Image


def recognize_all(paths):
    try:
        engine, image_mod = _load_runtime()
    except Exception:
        for path in paths:
            _emit({'path': path, 'ok': False, 'error': '图片文字识别不可用'})
        return
    for path in paths:
        _emit(_recognize_one(engine, image_mod, path))


def recognize_stdin():
    try:
        engine, image_mod = _load_runtime()
    except Exception:
        for raw in sys.stdin:
            path = raw.strip()
            if path:
                _emit({'path': path, 'ok': False, 'error': '图片文字识别不可用'})
        return
    for raw in sys.stdin:
        path = raw.strip()
        if not path:
            continue
        _emit(_recognize_one(engine, image_mod, path))


if __name__ == '__main__':
    args = sys.argv[1:]
    if args == ['--stdin']:
        recognize_stdin()
    else:
        recognize_all(args)
