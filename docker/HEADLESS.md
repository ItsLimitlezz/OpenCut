# Headless OpenChatCut

The service runs the offline editing tools and the renderer on a CPU-only Linux server, without a desktop, web editor or user accounts. One trusted operator runs it. Other machines work on its projects over SSH with [keys that can be limited and revoked](REMOTE.md). The renderer uses a bundled headless Chromium process. The container has no network, so cloud providers and other outbound services are unavailable. Transcription does not run unattended yet, and an export that a restart interrupts has to be started again.

## Install and check

Use an x86-64 Linux host with Docker Engine, Compose v2.24 or newer and a checkout of the desired release. Run these commands from the repository root. The build needs internet access to fetch the base image, system packages, locked npm dependencies and runtime assets. The host needs no Node.js installation or display server.

```sh
./docker/install-headless.sh

occ_compose() {
  docker compose -f docker-compose.headless.yml "$@"
}
occ_server() {
  occ_compose exec -T server occ "$@" < /dev/null
}

occ_compose ps
occ_server doctor --json
occ_server tools ls --all --json > headless-tools.json
```

The installer waits for readiness and exits nonzero on failure. Run it again after you update the checkout: it rebuilds the image and reuses the volumes. To start an installed image again without building or pulling, for example after a change to `.env`, use `./docker/install-headless.sh --reuse-image`. This option fails if the image is missing. Do not use it after an update, because the old image may not know the new settings. Keep the same Compose project name across runs. To inspect a failure, use `occ_compose logs --tail 100 server`. If the service cannot start, run `occ_compose run --rm --no-deps server doctor --json`.

The preflight checks writable storage, FFmpeg, FFprobe, Chromium, the Remotion bundle, a bundled font, whisper.cpp, Silero VAD and MediaPipe assets. A missing dependency blocks startup. The speech recognition executable is included. Language model weights and an unattended transcription workflow are separate work.

## Make a cut

Use the functions above in the same shell. Supply a readable video named `source.mp4` at least three seconds long, and use a unique project name. The example uses `jq` on the host to extract IDs. The service itself does not need it.

```sh
set -eu
occ_compose cp ./source.mp4 server:/import/source.mp4
project=$(occ_server project new "First server cut" --size 640x360 --fps 24 --json | jq -er '.id')
asset=$(occ_server tools call import_assets --project "$project" --apply --json \
  --args '{"paths":["/import/source.mp4"]}' | jq -er '.ops[0].result.imported[0].id')
occ_server tools call edit_item --project "$project" --apply --json \
  --args "$(jq -cn --arg id "$asset" '{adds:[{type:"video",assetId:$id,sourceStartFrame:18,sourceDurationInFrames:36}]}')"
occ_server timeline items "$project"
occ_server render "$project" --out /home/node/.openchatcut/review.mp4 --quiet
occ_compose cp server:/home/node/.openchatcut/review.mp4 ./review.mp4
```

This writes a 36-frame clip at 24 fps. Choose fresh filenames for subsequent imports and exports. The existing export planner sets a minimum duration of one second. Run `occ_server tools ls` for the available offline commands. Some tools support only specific actions. Use `--apply` to commit timeline changes. These commands, the service and remote clients can edit the same library at the same time. A remote client's edit of an outdated project is refused. An edit from these commands is merged with newer changes if the two do not conflict, and refused otherwise. Only one service can run on a library. Do not start `occ render` while a remote export is running.

## Remote operation

To edit from another machine with the CLI, an MCP client or the HTTP API, follow the [remote client guide](REMOTE.md). Each client gets its own key.

### Operator access over SSH

The operator can also run every `occ` command on the server, without a key and with full access. Use an SSH account that already has permission to administer Docker on the host. Docker access grants broad host privileges. Keep it limited to trusted operators. For example, configure a stdio MCP client to run the following command, replacing the host and checkout path.

```sh
ssh -T operator@server 'cd /srv/OpenCut && docker compose -f docker-compose.headless.yml exec -T server occ mcp --no-launch'
```

For a regular CLI session, replace `occ mcp --no-launch` with a command such as `occ project list --json`. The bridge reads the operator token from the library. Keep TTY allocation disabled for MCP.

## Configuration and storage

[The Compose file](../docker-compose.headless.yml) selects the headless build target and pins the Node base by digest. It publishes no ports. Inside the container, `occ serve` listens on `127.0.0.1:5199` and on the Unix socket `/run/occ/occ.sock`. Both offer `GET /healthz`, the operator's MCP endpoint at `/api/external-mcp/mcp` and the API for remote clients under `/api/headless/v1/`. Browser origins are rejected.

- `server-data` holds the project store, media, uploads, exports, keys and the generated `mcp-token` under `/home/node/.openchatcut`. This token gives full access and is private to the operator.
- `server-import` holds source files under `/import`. Keep originals available. To use existing server storage, replace that mount with a read-only bind such as `/srv/footage:/import:ro` and skip the copy step. Grant the container's `node` user read access. The image sets `AGENT_IMPORT_ROOTS=/import`. For a native `occ serve` process the default is the library's `import` directory.
- `server-socket` holds the Unix socket. To let SSH clients reach it, set `OCC_SOCKET_DIR` to a host folder instead: see [Connect](REMOTE.md#3-connect).
- For a managed secret, mount a file from **outside the checkout** read-only at `/run/secrets/occ-token` and set `OPENCHATCUT_MCP_TOKEN_FILE=/run/secrets/occ-token` in the service environment. Use a single random token readable by the container's `node` user. Leave `OPENCHATCUT_MCP_TOKEN` unset. An unreadable or invalid file stops startup. Recreate the service and reconnect clients after changing the credential.

Use `occ_compose down` to remove the service while preserving the volumes. Avoid `down -v`, which deletes the library and imported files. Back up `server-data` and `server-import` before upgrading.

## Verify a build

Run the bundled smoke tests in disposable containers, separate from the live library.

```sh
docker run --rm --network none --shm-size=1g --entrypoint node \
  openchatcut-headless:0.2.18 docker/headless-smoke.mjs
docker run --rm --network none --shm-size=1g --entrypoint node \
  openchatcut-headless:0.2.18 docker/remote-smoke.mjs
```

The first creates a temporary video and token, checks access controls, imports and trims through MCP, restarts the service, renders through the CLI and decodes the video and audio. The second acts as a remote client through the Unix socket: it imports, uploads, edits, checks that a stale edit is refused, exports, downloads and revokes its key. Neither touches the installed library.
