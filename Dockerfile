# OpenChatCut web editor in a container. See "Run with Docker" in README.md.
#
#   docker compose up -d --build
#   open http://localhost:5199
#
# How the server image is put together, so that an update only downloads what is new: every part comes from a
# stage of its own, and `COPY --link` makes a layer of it that depends on nothing but its content. The final
# stages run no commands, because those would depend on everything before them. What changes with every commit
# comes last and is small. The parts are folders called image/, with one date for all files: if GitHub has to
# make a part again, it gets the same layer again.
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS system

ENV DEBIAN_FRONTEND=noninteractive

# socat: loopback bridge (see docker/entrypoint.sh)
# tini:  PID 1 that forwards signals and reaps child processes
# lib*:  runtime libraries for Remotion's headless Chromium (video export)
# fonts: CJK, emoji, and Latin coverage for captions and rendered titles
# curl:  downloads the models that a person chooses in the settings (hf-download-transport.ts)
# git:   fetches a skill when GitHub's API answers no more requests (skill-install.ts)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl git socat tini \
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

# Only what decides which packages there are. See docker/npm-packages.mjs.
FROM ${NODE_IMAGE} AS package-list
COPY docker/npm-packages.mjs package.json package-lock.json /list/
RUN node /list/npm-packages.mjs /list /packages

# Dependencies first so source edits reuse this layer.
# ONNXRUNTIME_NODE_INSTALL=skip avoids the multi-hundred-MB CUDA provider download;
# the container runs ONNX models on the CPU.
# NPM_REGISTRY picks the registry for every lockfile entry (some entries pin a mirror);
# e.g. --build-arg NPM_REGISTRY=https://registry.npmmirror.com/ in mainland China.
FROM system AS dependencies
ARG NPM_REGISTRY=https://registry.npmjs.org/
COPY --from=package-list --chown=node:node /packages/ ./
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 ONNXRUNTIME_NODE_INSTALL=skip npm ci --no-audit --no-fund \
    --registry="$NPM_REGISTRY" --replace-registry-host=always \
  && rm -rf ~/.npm ~/.cache

# The packages that the server needs when it runs: not those that only build and test, and no programs for
# Windows and macOS.
FROM system AS server-packages
ARG NPM_REGISTRY=https://registry.npmjs.org/
COPY --from=package-list --chown=node:node /packages/ image/app/
RUN cd image/app \
  && ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev --no-audit --no-fund \
    --registry="$NPM_REGISTRY" --replace-registry-host=always \
  && rm package.json package-lock.json \
  && find node_modules -path '*/onnxruntime-node/bin/*' -type d \( -name darwin -o -name win32 \) -prune -exec rm -r {} + \
  && find /app/image -exec touch --no-dereference --date=2020-01-01 {} +

# The speech model of the server. A stage of its own, so that only a change of the model
# downloads it again. Other tiers: see "Transcription" in docker/HEADLESS.md.
FROM ${NODE_IMAGE} AS speech-model
ARG ASR_MODEL=small
WORKDIR /sync
COPY shared/asr-models.ts shared/asr-ggml-cache.ts shared/
COPY scripts/sync-asr-model.mjs scripts/sync-whisper-cli.mjs scripts/whisper-darwin.mjs scripts/
RUN node scripts/sync-asr-model.mjs "$ASR_MODEL" /image/app/asr-models \
  && find /image -exec touch --no-dereference --date=2020-01-01 {} +

# The Google fonts of the built-in caption styles and templates, which the server cannot fetch.
FROM ${NODE_IMAGE} AS google-fonts
WORKDIR /sync
COPY scripts/sync-google-fonts.mjs scripts/google-fonts.sha256 scripts/sync-whisper-cli.mjs scripts/whisper-darwin.mjs scripts/
RUN node scripts/sync-google-fonts.mjs /image/app/desktop-dist/remotion-bundle/fonts/google \
  && find /image -exec touch --no-dereference --date=2020-01-01 {} +

# The program that reads the pages of videos, for "Import from a link". Its version and checksums are in
# shared/yt-dlp-release.ts. It runs the scripts of YouTube with the Node of this image.
FROM ${NODE_IMAGE} AS yt-dlp
WORKDIR /sync
COPY shared/yt-dlp-release.ts shared/
COPY scripts/sync-yt-dlp.mjs scripts/sync-whisper-cli.mjs scripts/whisper-darwin.mjs scripts/
RUN node scripts/sync-yt-dlp.mjs /image/app/bin/yt-dlp \
  && find /image -exec touch --no-dereference --date=2020-01-01 {} +

# The browser that renders, while the build still has network access.
FROM dependencies AS chromium
RUN node --input-type=module -e "import {ensureBrowser} from '@remotion/renderer'; await ensureBrowser({logLevel:'error'})" \
  && mkdir -p image/app/node_modules && mv node_modules/.remotion image/app/node_modules/ \
  && find image -exec touch --no-dereference --date=2020-01-01 {} +

# The program that recognizes speech, and the models that find people in a picture.
FROM dependencies AS recognition
COPY --chown=node:node scripts/sync-whisper-cli.mjs scripts/whisper-darwin.mjs scripts/sync-mediapipe.mjs scripts/
RUN node scripts/sync-whisper-cli.mjs && node scripts/sync-mediapipe.mjs \
  && mkdir -p image/app && mv public image/app/ \
  && find image -exec touch --no-dereference --date=2020-01-01 {} +

# From here on, everything runs again for every commit. The three stages below work at the same time.
FROM dependencies AS source
COPY --chown=node:node assets/ assets/
COPY --chown=node:node public/ public/
COPY --chown=node:node scripts/ scripts/
COPY --chown=node:node remotion/ remotion/
COPY --chown=node:node shared/ shared/
COPY --chown=node:node src/ src/
COPY --chown=node:node desktop/ desktop/
COPY --chown=node:node server/ server/
COPY --chown=node:node cli/ cli/
COPY --chown=node:node package.json tsconfig*.json ./

FROM source AS commands
RUN npm run verify:server-tool-catalog && npm run build:cli \
  && ln -s occ.mjs cli-dist/occ && chmod +x cli-dist/occ.mjs

# What the exports draw with. Its scripts are the files directly in the folder. The folders in it are fonts,
# pictures and sounds, which rarely change, so they become a part of their own. webpack leaves a cache of
# 380 MB behind, which nobody uses again.
FROM source AS renderer
RUN npm run desktop:prebundle && rm -rf node_modules/.cache \
  && mkdir -p image/app/desktop-dist/remotion-bundle \
  && find desktop-dist/remotion-bundle -mindepth 1 -maxdepth 1 -type d -exec mv -t image/app/desktop-dist/remotion-bundle {} + \
  && find image -exec touch --no-dereference --date=2020-01-01 {} +

# The web editor, divided in the same way: its scripts are in assets/, beside large WebAssembly files.
FROM source AS editor
COPY --from=recognition --chown=node:node /app/image/app/public/mediapipe/ public/mediapipe/
COPY --chown=node:node index.html ./
COPY --chown=node:node config/ config/
RUN npx vite build --config config/vite.config.ts \
  && mkdir -p image/app/dist/assets \
  && find dist -mindepth 1 -maxdepth 1 -type d ! -name assets -exec mv -t image/app/dist {} + \
  && find dist/assets -name '*.wasm' -exec mv -t image/app/dist/assets {} + \
  && find image -exec touch --no-dereference --date=2020-01-01 {} +

# The server itself, without a web editor or desktop process. 1000 is the user node: a layer that depends on
# nothing does not know names.
FROM system AS server
# A new named volume takes the owner of the folder it is mounted on.
USER root
RUN install -d -o node -g node -m 700 /backup /home/node/.claude-code /home/node/.codex-cli && install -d -o node -g node /run/occ
USER node
ARG ASR_MODEL=small
ENV PATH="/app/cli-dist:${PATH}" \
    OPENCHATCUT_ASR_MODEL=$ASR_MODEL \
    OPENCHATCUT_ASR_MODEL_DIR=/app/asr-models \
    OPENCHATCUT_YTDLP_BUILTIN=/app/bin/yt-dlp \
    OPENCHATCUT_DEFAULT_DATA_DIR=/home/node/.openchatcut \
    OPENCHATCUT_SETTINGS_FILE=/home/node/.openchatcut/settings.env \
    AGENT_IMPORT_ROOTS=/import \
    CC_REMOTION_BUNDLE=/app/desktop-dist/remotion-bundle \
    CC_RENDER_GL=swangle \
    OPENCHATCUT_MCP_NO_LAUNCH=1
COPY --link --from=server-packages --chown=1000:1000 /app/image/ /
COPY --link --from=chromium --chown=1000:1000 /app/image/ /
# Outside the library, whose volume would hide it.
COPY --link --from=speech-model --chown=1000:1000 /image/ /
COPY --link --from=recognition --chown=1000:1000 /app/image/ /
COPY --link --from=yt-dlp --chown=1000:1000 /image/ /
COPY --link --from=renderer --chown=1000:1000 /app/image/ /
COPY --link --from=google-fonts --chown=1000:1000 /image/ /
COPY --link --chown=1000:1000 assets/ assets/
COPY --link --chown=1000:1000 public/ public/
COPY --link --chown=1000:1000 scripts/ scripts/
COPY --link --chown=1000:1000 remotion/ remotion/
COPY --link --chown=1000:1000 shared/ shared/
COPY --link --chown=1000:1000 desktop/ desktop/
COPY --link --chown=1000:1000 docker/headless-smoke.mjs docker/remote-smoke.mjs docker/speech-smoke.mjs docker/
COPY --link --chown=1000:1000 cli/ cli/
COPY --link --chown=1000:1000 server/ server/
COPY --link --chown=1000:1000 src/ src/
COPY --link --chown=1000:1000 package.json package-lock.json tsconfig*.json ./
COPY --link --from=renderer --chown=1000:1000 /app/desktop-dist/ desktop-dist/
COPY --link --from=commands --chown=1000:1000 /app/cli-dist/ cli-dist/

# Starts the browser, ffmpeg and the speech recognition out of the finished parts. The images below take the
# report from here, so there is no image if anything is missing.
FROM server AS checked
RUN occ doctor > /tmp/doctor.txt || { cat /tmp/doctor.txt; exit 1; }

FROM server AS headless
COPY --link --from=checked --chown=1000:1000 /tmp/doctor.txt docker/doctor.txt
ENTRYPOINT ["/usr/bin/tini", "--", "occ"]
CMD ["serve"]

# The same server with the web editor for people who log in: docker-compose.web.yml.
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
COPY --link --from=editor --chown=1000:1000 /app/image/ /
COPY --link --from=editor --chown=1000:1000 /app/dist/ dist/
# The editor listens on loopback only, and the proxy in the other container cannot reach that.
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "-c", "socat TCP-LISTEN:5201,fork,reuseaddr TCP:127.0.0.1:5200 & exec occ \"$@\"", "occ"]
CMD ["serve"]

FROM dependencies AS web
COPY --chown=node:node . .
COPY --from=yt-dlp --chown=node:node /image/app/bin/yt-dlp bin/yt-dlp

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
    OPENCHATCUT_YTDLP_BUILTIN=/app/bin/yt-dlp \
    OPENCHATCUT_DATA_DIR=/home/node/.openchatcut \
    OPENCHATCUT_SETTINGS_FILE=/home/node/.openchatcut/settings.env \
    OPENCHATCUT_PORT=5199 \
    OPENCHATCUT_INTERNAL_PORT=5198

VOLUME ["/home/node/.openchatcut"]
EXPOSE 5199

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.OPENCHATCUT_INTERNAL_PORT + '/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "/app/docker/entrypoint.sh"]
