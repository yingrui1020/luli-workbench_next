"""Linux image OCR worker using RapidOCR (ONNX Runtime), matching ocr.swift JSON output."""
import json
import sys


def recognize_all(paths):
    try:
        from PIL import Image
        from rapidocr_onnxruntime import RapidOCR
    except Exception:
        for path in paths:
            print(json.dumps({'path': path, 'ok': False, 'error': '图片文字识别不可用'}, ensure_ascii=False), flush=True)
        return

    engine = RapidOCR()
    for path in paths:
        try:
            with Image.open(path) as img:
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
            print(
                json.dumps(
                    {'path': path, 'ok': True, 'method': 'RapidOCR', 'lines': lines},
                    ensure_ascii=False,
                    sort_keys=True,
                ),
                flush=True,
            )
        except Exception:
            print(json.dumps({'path': path, 'ok': False, 'error': '图片文字识别失败'}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    recognize_all(sys.argv[1:])
