# Mollama's picture and 3D specialists for RunPod Serverless (Stage 8A). The versions are the ones the desktop app
# installs (MEDIA_PACKAGES in mollama/desktop/electron/main.js), measured on an 8 GB card. Built and pushed to
# ghcr.io/mkrspc-one/mollama-specialists by .github/workflows/specialists.yml when a specialists-* tag is pushed.
FROM pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime
WORKDIR /app
ENV PYTHONUNBUFFERED=1 HF_HOME=/app/hf U2NET_HOME=/app/u2net
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir runpod diffusers==0.23.1 transformers==4.35.0 accelerate==0.31.0 huggingface-hub==0.17.3 \
    omegaconf==2.3.0 einops==0.7.0 trimesh==5.2.2 rembg==2.0.90 onnxruntime-gpu==1.32.0 PyMCubes==0.1.6 xatlas==0.0.9 fast-simplification==0.1.11 scipy Pillow
# TripoSR at the commit the desktop app pins, with its marching cubes swapped for PyMCubes.
RUN curl -sL https://github.com/VAST-AI-Research/TripoSR/archive/107cefdc244c39106fa830359024f6a2f1c78871.tar.gz -o /tmp/t.tgz \
    && echo "bcb414550dcfcb9f5ea6a7b9c12f2bbff889f5b4a564a493178393360d9034ec  /tmp/t.tgz" | sha256sum -c - \
    && mkdir -p /app/triposr && tar -xzf /tmp/t.tgz -C /tmp && cp -r /tmp/TripoSR-*/tsr /app/triposr/ && rm -rf /tmp/t.tgz /tmp/TripoSR-*
COPY isosurface.py /app/triposr/tsr/models/isosurface.py
COPY worker.py handler.py /app/
# TripoSR's and rembg's weights (MIT, Apache) are fetched once at build. SD-Turbo's are left out of this public image
# until its licence is settled (legal/REVIEW.md, Q10): a worker fetches them on its first picture job.
RUN python -c "from huggingface_hub import snapshot_download as s; s('stabilityai/TripoSR')" \
    && python -c "import rembg; rembg.new_session()"
CMD ["python", "-u", "/app/handler.py"]
