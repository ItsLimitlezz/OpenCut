# OpenChatCut web editor in a container. See "Run with Docker" in README.md.
#
#   docker compose up -d --build
#   open http://localhost:5199
#
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS dependencies

ENV DEBIAN_FRONTEND=noninteractive

# socat: loopback bridge (see docker/entrypoint.sh)
# tini:  PID 1 that forwards signals and reaps child processes
# lib*:  runtime libraries for Remotion's headless Chromium (video export)
# fonts: CJK, emoji, and Latin coverage for captions and rendered titles
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates socat tini \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 \
    libgbm1 libgomp1 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 \
    libxkbcommon0 libxrandr2 \
    fonts-liberation fonts-noto-cjk fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# All state (projects, media, settings, MCP token, custom skills) lives under the
# app's default root, ~/.openchatcut, which docker-compose.yml mounts as one volume.
RUN chown node:node /app \
  && mkdir -p /home/node/.openchatcut && chown node:node /home/node/.openchatcut
USER node

# Dependencies first so source edits reuse this layer.
# ONNXRUNTIME_NODE_INSTALL=skip avoids the multi-hundred-MB CUDA provider download;
# the container runs ONNX models on the CPU.
# NPM_REGISTRY picks the registry for every lockfile entry (some entries pin a mirror);
# e.g. --build-arg NPM_REGISTRY=https://registry.npmmirror.com/ in mainland China.
ARG NPM_REGISTRY=https://registry.npmjs.org/
COPY --chown=node:node package.json package-lock.json ./
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 ONNXRUNTIME_NODE_INSTALL=skip npm ci --no-audit --no-fund \
    --registry="$NPM_REGISTRY" --replace-registry-host=always \
  && npm cache clean --force

# The speech model of the server. A stage of its own, so that only a change of the model
# downloads it again. Other tiers: see "Transcription" in docker/HEADLESS.md.
FROM ${NODE_IMAGE} AS speech-model
ARG ASR_MODEL=small
WORKDIR /sync
COPY shared/asr-models.ts shared/asr-ggml-cache.ts shared/
COPY scripts/sync-asr-model.mjs scripts/sync-whisper-cli.mjs scripts/whisper-darwin.mjs scripts/
RUN node scripts/sync-asr-model.mjs "$ASR_MODEL" /asr-models

# The Google fonts of the built-in caption styles and templates, which the server cannot fetch.
FROM ${NODE_IMAGE} AS google-fonts
WORKDIR /sync
COPY scripts/sync-google-fonts.mjs scripts/google-fonts.sha256 scripts/sync-whisper-cli.mjs scripts/whisper-darwin.mjs scripts/
RUN node scripts/sync-google-fonts.mjs /google-fonts

# The server image has no web editor or desktop process. Prepare every
# renderer dependency while the builder still has network access.
FROM dependencies AS headless
RUN node --input-type=module -e "import {ensureBrowser} from '@remotion/renderer'; await ensureBrowser({logLevel:'error'})"
COPY --chown=node:node scripts/ scripts/
RUN npm run sync:whisper-cli && npm run sync:mediapipe
# Outside the library, whose volume would hide it.
COPY --from=speech-model --chown=node:node /asr-models/ asr-models/
COPY --chown=node:node assets/ assets/
COPY --chown=node:node public/ public/
COPY --chown=node:node remotion/ remotion/
COPY --chown=node:node shared/ shared/
COPY --chown=node:node src/ src/
COPY --chown=node:node desktop/ desktop/
COPY --chown=node:node server/ server/
COPY --chown=node:node tsconfig*.json ./
RUN npm run verify:server-tool-catalog && npm run desktop:prebundle
COPY --from=google-fonts --chown=node:node /google-fonts/ desktop-dist/remotion-bundle/fonts/google/
COPY --chown=node:node cli/ cli/
RUN npm run build:cli
ARG ASR_MODEL=small
ENV PATH="/app/cli-dist:${PATH}" \
    OPENCHATCUT_ASR_MODEL=$ASR_MODEL \
    OPENCHATCUT_ASR_MODEL_DIR=/app/asr-models \
    OPENCHATCUT_DATA_DIR=/home/node/.openchatcut \
    OPENCHATCUT_SETTINGS_FILE=/home/node/.openchatcut/settings.env \
    AGENT_IMPORT_ROOTS=/import \
    CC_REMOTION_BUNDLE=/app/desktop-dist/remotion-bundle \
    CC_RENDER_GL=swangle \
    OPENCHATCUT_MCP_NO_LAUNCH=1
RUN ln -s occ.mjs cli-dist/occ && chmod +x cli-dist/occ.mjs && occ doctor
COPY --chown=node:node docker/headless-smoke.mjs docker/remote-smoke.mjs docker/speech-smoke.mjs docker/
# A new named volume takes the owner of the folder it is mounted on.
USER root
RUN install -d -o node -g node -m 700 /backup /home/node/.claude-code /home/node/.codex-cli && install -d -o node -g node /run/occ
USER node
ENTRYPOINT ["/usr/bin/tini", "--", "occ"]
CMD ["serve"]

# The same server with the web editor for people who log in: docker-compose.web.yml.
FROM headless AS editor
COPY --chown=node:node index.html ./
COPY --chown=node:node config/ config/
RUN npx vite build --config config/vite.config.ts

FROM headless AS headless-web
# A person can install Claude Code and Codex here from the settings: server/server-programs/install.ts. They are not part
# of the image. Copilot is, as a package of the app, and keeps its sign-in with the library.
ENV OPENCHATCUT_CLAUDE_CODE_DIR=/home/node/.claude-code \
    CLAUDE_CONFIG_DIR=/home/node/.claude-code/config \
    OPENCHATCUT_CODEX_DIR=/home/node/.codex-cli \
    CODEX_HOME=/home/node/.codex-cli/config \
    OPENCHATCUT_COPILOT_DIR=/home/node/.openchatcut/copilot \
    COPILOT_HOME=/home/node/.openchatcut/copilot \
    PATH="/home/node/.claude-code/bin:/home/node/.codex-cli/bin:${PATH}"
COPY --from=editor --chown=node:node /app/dist/ dist/
# The editor listens on loopback only, and the proxy in the other container cannot reach that.
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "-c", "socat TCP-LISTEN:5201,fork,reuseaddr TCP:127.0.0.1:5200 & exec occ \"$@\"", "occ"]
CMD ["serve"]

FROM dependencies AS web
COPY --chown=node:node . .

# Provision the pinned runtime assets that `npm run dev` would fetch on first start
# (MediaPipe models, whisper.cpp CLI), check the generated tool catalog, and pre-fetch
# Remotion's headless Chromium so the first export does not wait for a download
# (if that download fails here, Remotion retries it on the first export).
RUN npm run sync:mediapipe \
  && npm run sync:whisper-cli \
  && npm run verify:server-tool-catalog \
  && (node --input-type=module -e "const { ensureBrowser } = await import('@remotion/renderer'); await ensureBrowser({ chromeMode: 'headless-shell', logLevel: 'info' });" \
    || echo "warning: Remotion headless Chromium was not pre-fetched; it downloads on first export")

ENV BROWSER=none \
    OPENCHATCUT_DATA_DIR=/home/node/.openchatcut \
    OPENCHATCUT_SETTINGS_FILE=/home/node/.openchatcut/settings.env \
    OPENCHATCUT_PORT=5199 \
    OPENCHATCUT_INTERNAL_PORT=5198

VOLUME ["/home/node/.openchatcut"]
EXPOSE 5199

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.OPENCHATCUT_INTERNAL_PORT + '/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "/app/docker/entrypoint.sh"]
