# Mollama's picture and 3D specialists for RunPod Serverless (Stage 8A). Built and pushed to
# ghcr.io/mkrspc-one/mollama-specialists by .github/workflows/specialists.yml when a specialists-* tag is pushed.
# Two environments (2026-12-09): TRELLIS in the system Python its own setup script was written for (torch 2.4, CUDA 12.1),
# and pictures (any diffusers model) with TripoSR in /app/media, which shares that torch. Every step was run first on a
# rented card started from this same base image.
FROM pytorch/pytorch:2.4.1-cuda12.1-cudnn9-devel
WORKDIR /app
ENV PYTHONUNBUFFERED=1 HF_HOME=/app/hf U2NET_HOME=/app/u2net TORCH_HOME=/app/torch DEBIAN_FRONTEND=noninteractive TORCH_CUDA_ARCH_LIST="8.0;8.6;8.9;9.0" \
    TRIPOSR=/app/triposr TRELLIS_PYTHON=/opt/conda/bin/python TRELLIS_RUN=/app/trellis_run.py TRELLIS_HOME=/app/TRELLIS \
    SPCONV_ALGO=native ATTN_BACKEND=xformers
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates git build-essential libgl1 libglib2.0-0 libegl1 libusb-1.0-0 \
    && rm -rf /var/lib/apt/lists/*
# TRELLIS (MIT) at a fixed commit, set up by its own script, told the platform is CUDA (the script asks the card, and a
# builder has none, so it would skip every compiled part); xformers moved BlockDiagonalMask, so its three uses follow it.
RUN git clone --recurse-submodules https://github.com/microsoft/TRELLIS /app/TRELLIS && cd /app/TRELLIS \
    && git checkout 193e0502b5cb3eb5997ec457d5340e95d09b158e && git submodule update --init --recursive \
    && sed -i 's/^PLATFORM=.*/PLATFORM=cuda/' setup.sh \
    && bash -c ". ./setup.sh --basic --xformers --diffoctreerast --spconv --mipgaussian --kaolin --nvdiffrast" \
    && sed -i 's/xops.fmha.BlockDiagonalMask/xops.fmha.attn_bias.BlockDiagonalMask/' trellis/modules/sparse/attention/*.py \
    && rm -rf /tmp/extensions /root/.cache
# What its script left out on this base image (each found on the test card): the xformers built for torch 2.4.1, kaolin
# from NVIDIA's own wheels and nvdiffrast at a fixed commit; then everything TRELLIS needs must import.
RUN pip install --no-cache-dir --no-deps xformers==0.0.28.post1 --index-url https://download.pytorch.org/whl/cu121 \
    && pip install --no-cache-dir kaolin==0.17.0 -f https://nvidia-kaolin.s3.us-east-2.amazonaws.com/torch-2.4.0_cu121.html \
    && pip install --no-cache-dir git+https://github.com/NVlabs/nvdiffrast.git@729261dc64c4241ea36efda84fbf532cc8b425b8 \
    && python -c "import sys; sys.path.insert(0, '/app/TRELLIS'); import nvdiffrast.torch, diffoctreerast, diff_gaussian_rasterization, kaolin, spconv, xformers; from trellis.pipelines import TrellisImageTo3DPipeline"
# Pictures and TripoSR, at the versions that worked together on the test card. The environment's own torch is removed
# so it uses the system's (a second copy breaks torchvision).
RUN python -m venv --system-site-packages /app/media && /app/media/bin/pip install --no-cache-dir runpod==2.4.1 diffusers==0.33.1 \
    transformers==4.49.0 huggingface-hub==0.30.2 accelerate==1.6.0 omegaconf==2.3.0 einops==0.8.2 trimesh==5.2.3 rembg==2.0.91 \
    onnxruntime-gpu==1.32.0 PyMCubes==0.1.6 xatlas==0.0.11 fast-simplification==0.2.0 scipy==1.17.1 Pillow sentencepiece==0.2.3 protobuf peft==0.22.0 pymeshfix==0.18.1 \
    && (/app/media/bin/pip uninstall -y torch torchvision torchaudio triton || true) \
    && /app/media/bin/python -c "import torch, torchvision, diffusers, transformers; print(torch.__version__)"
# TripoSR at the commit the desktop app pins, with its marching cubes swapped for PyMCubes.
RUN curl -sL https://github.com/VAST-AI-Research/TripoSR/archive/107cefdc244c39106fa830359024f6a2f1c78871.tar.gz -o /tmp/t.tgz \
    && echo "bcb414550dcfcb9f5ea6a7b9c12f2bbff889f5b4a564a493178393360d9034ec  /tmp/t.tgz" | sha256sum -c - \
    && mkdir -p /app/triposr && tar -xzf /tmp/t.tgz -C /tmp && cp -r /tmp/TripoSR-*/tsr /app/triposr/ && rm -rf /tmp/t.tgz /tmp/TripoSR-*
COPY isosurface.py /app/triposr/tsr/models/isosurface.py
COPY worker.py handler.py trellis_run.py /app/
# TripoSR's, TRELLIS's (with the DINOv2 it reads pictures with) and rembg's weights (MIT, Apache) are fetched once at
# build. Picture models' weights are fetched by a worker on its first job with each (SD-Turbo's licence is still being
# settled: legal/REVIEW.md, Q10).
RUN /app/media/bin/python -c "from huggingface_hub import snapshot_download as s; s('stabilityai/TripoSR'); s('microsoft/TRELLIS-image-large')" \
    && python -c "import torch; torch.hub.load('facebookresearch/dinov2', 'dinov2_vitl14_reg', pretrained=True)" \
    && /app/media/bin/python -c "import rembg; rembg.new_session()"
CMD ["/app/media/bin/python", "-u", "/app/handler.py"]
