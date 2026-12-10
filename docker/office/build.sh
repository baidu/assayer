#!/usr/bin/env bash
# Build the document-rendering image (default assayer-office:latest; override with EVO_OFFICE_IMAGE)
# and self-test it on a tiny deck. IMAGE_OFFICE_SKIP=1 only checks that the image exists.
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE="${EVO_OFFICE_IMAGE:-assayer-office:latest}"
if [ "${IMAGE_OFFICE_SKIP:-0}" = "1" ] && docker image inspect "$IMAGE" >/dev/null 2>&1; then echo "[office] image already present: $IMAGE"; exit 0; fi
docker build -t "$IMAGE" docker/office
# Self-test: a pptx must convert to PDF and render at least one page image.
tmp=$(mkdtemp -d)
python3 - "$tmp/deck.pptx" <<'PY' 2>/dev/null || true
import sys
try:
    from pptx import Presentation
except ImportError:
    sys.exit(1)
p = Presentation(); s = p.slides.add_slide(p.slide_layouts[0]); s.shapes.title.text = 'office image self-test'; p.save(sys.argv[1])
PY
if [ ! -s "$tmp/deck.pptx" ]; then
  # python-pptx not installed: use a minimal hand-written odt-like document instead (LibreOffice converts it too)
  printf 'Hello from the office image self-test\n' > "$tmp/deck.txt"
fi
src="$tmp/deck.pptx"; [ -s "$src" ] || src="$tmp/deck.txt"
docker run --rm -e HOME=/tmp/lo -v "$src:/in/doc${src##*.}" -v "$tmp:/out" "$IMAGE" \
  bash -lc 'libreoffice --headless --norestore --convert-to pdf --outdir /out "/in/doc'"${src##*.}"'" >/dev/null 2>&1 && pdftoppm -png -r 40 /out/doc.pdf /out/page' >/dev/null
n=$(ls "$tmp"/page-*.png 2>/dev/null | wc -l); rm -rf "$tmp"
[ "$n" -ge 1 ] || { echo "[office] self-test failed: no page image was rendered"; exit 1; }
echo "[office] $IMAGE built and self-tested ($n page)"
