# The agent's computer (DESIGN.md §6): a Linux box of its own, with the usual tools and nothing of yours in it.
# The assistant reaches it only through runner.mjs. No secrets go in here: not the model key, not the chat tokens.
FROM node:26-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl wget git jq ripgrep less file procps unzip zip tzdata \
    python3 python3-pip python3-venv \
    ffmpeg poppler-utils fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

# Speech to text, on this machine (bin/transcribe). The model is baked in so the first voice message doesn't wait
# for a download; build with --build-arg WHISPER_MODEL=large-v3-turbo for better hearing at more CPU.
ARG WHISPER_MODEL=small
ENV WHISPER_MODEL=${WHISPER_MODEL} WHISPER_DIR=/opt/whisper
RUN pip install --no-cache-dir --break-system-packages faster-whisper \
  && python3 -c "import os; from faster_whisper import WhisperModel; WhisperModel(os.environ['WHISPER_MODEL'], device='cpu', compute_type='int8', download_root=os.environ['WHISPER_DIR'])" \
  && chmod -R a+rX /opt/whisper

# Making documents with pictures (a guide, a report): Chinese, Japanese and Korean fonts, emoji, and HTML to PDF
# (`weasyprint page.html out.pdf`). Without these the agent spends minutes of every such job finding a font it can
# embed. A layer of its own, after the speech model, so changing it doesn't download the model again.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    fonts-noto-cjk fonts-noto-color-emoji libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir --break-system-packages weasyprint pillow \
  && fc-cache -f

# an ordinary user: no sudo, so it can't change the system, only its own home
RUN useradd --create-home --shell /bin/bash --uid 1001 agent
COPY runner.mjs /opt/computer/runner.mjs
# on the default PATH: a login shell (how every command runs) resets PATH to the system's
COPY --chmod=755 bin/ /usr/local/bin/

USER agent
WORKDIR /home/agent
ENV PORT=7410 \
    PIP_USER=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    NPM_CONFIG_PREFIX=/home/agent/.local \
    PATH=/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EXPOSE 7410
CMD ["node", "/opt/computer/runner.mjs"]
