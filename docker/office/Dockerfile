# Document preview: pptx / docx / xlsx -> PDF (LibreOffice, headless) -> one PNG per page (pdftoppm).
# Build: bash docker/office/build.sh   (the console falls back to download when this image is missing)
FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends libreoffice-writer libreoffice-impress libreoffice-calc poppler-utils fonts-noto-cjk fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /tmp/lo && chmod 1777 /tmp/lo
