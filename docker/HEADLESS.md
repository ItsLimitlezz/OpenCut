# Headless CTD Edit Studio

The service runs the offline editing tools and the renderer on a CPU-only Linux server, without a desktop, web editor or user accounts. One trusted operator runs it. To edit in a browser, with a login for each person, add the [web editor](WEB.md). Other machines work on its projects over SSH with [keys that can be limited and revoked](REMOTE.md). The renderer uses a bundled headless Chromium process. The container has no network, so cloud providers and other outbound services are unavailable unless you [open it](#model-providers). Speech is recognized on the server itself. An export or a transcription that a restart interrupts goes on by itself: see [Jobs and restarts](#jobs-and-restarts).

## Install and check

Use an x86-64 Linux host with Docker Engine, Compose v2.24 or newer and a checkout of the desired release. Run these commands from the repository root. The build needs internet access to fetch the base image, system packages, locked npm dependencies, runtime assets and [fonts](REMOTE.md#fonts-without-internet). The host needs no Node.js installation or display server.

```sh
./docker/install-headless.sh

occ_compose() {
  docker compose -f docker-compose.headless.yml $([ ! -f docker-compose.folders.yml ] || echo -f docker-compose.folders.yml) "$@"
}
occ_server() {
  occ_compose exec -T server occ "$@" < /dev/null
}

occ_compose ps
occ_server doctor --json
occ_server tools ls --all --json > headless-tools.json
```

The file `docker-compose.folders.yml` is only there if [folders of this machine are approved](WEB.md#approve-folders-of-the-server), which `--web` does with some by itself. All scripts here use it by themselves.

The installer waits for readiness and exits nonzero on failure. To install a newer version later, use the [upgrade script](#upgrade-and-go-back). To start an installed image again without building or pulling, for example after a change to `.env`, use `./docker/install-headless.sh --reuse-image`. This option fails if the image is missing. Do not use it after an update, because the old image may not know the new settings. Keep the same Compose project name across runs. To inspect a failure, use `occ_compose logs --tail 100 server`, or see [Health, status and log](#health-status-and-log) for a service that runs. If the service cannot start, run `occ_compose run --rm --no-deps server doctor --json`.

The preflight checks writable storage, FFmpeg, FFprobe, Chromium, the Remotion bundle, a bundled font, whisper.cpp, Silero VAD and MediaPipe assets. A missing dependency blocks startup. It also checks the speech model, and yt-dlp for the [import from links](WEB.md#import-from-a-link). Without them the service starts, and only transcription or that import is off.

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
ssh -T operator@server 'cd /srv/ctd-edit-studio && docker compose -f docker-compose.headless.yml exec -T server occ mcp --no-launch'
```

For a regular CLI session, replace `occ mcp --no-launch` with a command such as `occ project list --json`. The bridge reads the operator token from the library. Keep TTY allocation disabled for MCP.

## Configuration and storage

[The Compose file](../docker-compose.headless.yml) selects the headless build target and pins the Node base by digest. It publishes no ports. Inside the container, `occ serve` listens on `127.0.0.1:5199` and on the Unix socket `/run/occ/occ.sock`. Both offer `GET /healthz` and `GET /readyz`, the operator's MCP endpoint at `/api/external-mcp/mcp` and the API for remote clients under `/api/headless/v1/`. Browser origins are rejected.

- `server-data` holds the project store, media, uploads, exports, keys, the log and the generated `mcp-token` under `/home/node/.openchatcut`. This token gives full access and is private to the operator. An administrator of the web editor can [move the library](WEB.md#choose-where-the-projects-are) to another disk: then the project store, the media, the exports and the log are there, and the token, the settings and the plugins stay in `server-data`. `occ_server where` shows which folder is used. To keep everything, the token too, in a folder of your choice, set `OCC_DATA_DIR`: see [Choose the folder for projects](WEB.md#choose-the-folder-for-projects).
- `server-import` holds source files under `/import`. Keep originals available. To use existing server storage, replace that mount with a read-only bind such as `/srv/footage:/import:ro` and skip the copy step. Grant the container's `node` user read access. The image sets `AGENT_IMPORT_ROOTS=/import`. For a native `occ serve` process the default is the library's `import` directory. Folders that you [approve for the web editor](WEB.md#approve-folders-of-the-server) count as well.
- `server-socket` holds the Unix socket. To let SSH clients reach it, set `OCC_SOCKET_DIR` to a host folder instead: see [Connect](REMOTE.md#3-connect).
- `server-backup` is the place for backups, under `/backup`. A backup on the same disk is lost with it, so set `OCC_BACKUP_DIR` to a folder on another one: see [Backup and restore](#backup-and-restore).
- The log of the container is kept in five files of 10 MB. `occ_compose logs server` shows it.
- For a managed secret, mount a file from **outside the checkout** read-only at `/run/secrets/occ-token` and set `OPENCHATCUT_MCP_TOKEN_FILE=/run/secrets/occ-token` in the service environment. Use a single random token readable by the container's `node` user. Leave `OPENCHATCUT_MCP_TOKEN` unset. An unreadable or invalid file stops startup. Recreate the service and reconnect clients after changing the credential.

Use `occ_compose down` to remove the service while preserving the volumes. Avoid `down -v`, which deletes the library, the imported files and the backups. A backup of the library does not include originals in `server-import`, so keep a copy of them.

## Upgrade and go back

Update the checkout to the release you want, then run the script with the options that you installed with, `--agent` or `--web`:

```sh
./docker/upgrade-headless.sh
```

If you installed with `--agent`, add it here and to `--rollback` as well. The script refuses to run without it, because the [agent](#the-built-in-agent) would be off afterwards.

The script builds the new image and makes a [backup](#backup-and-restore) while the service goes on. Then it stops the service, adds what is new to the backup, and starts the new version. Only these last steps take the service away, usually for less than half a minute. It says which version runs in the end, and exits nonzero unless that is the new one.

- **If the build or the backup fails,** the installed version stays as it was.
- **If the new version does not become ready,** the script shows its log and starts the previous image again. If the new version had changed the format of the library, it also restores the backup. If the previous version is not ready either, for example because the disk is full, the script says so and leaves it installed.
- **If it is interrupted,** for example by a lost connection or a restart of the server, run it again. It first settles what was left: it keeps a new version that is ready, and goes back otherwise. The service can be stopped until then. Over SSH, run it in `tmux` or `screen`.

To go back later, for example because the new version has a bug, run this from the same checkout, again with those options:

```sh
./docker/upgrade-headless.sh --rollback
```

This returns to the version before the last upgrade, once. Edits since the upgrade stay if both versions write the library in the same format. Otherwise the backup from before the upgrade comes back, without those edits. They stay in a folder `replaced-…` in the library, and only the newer version can read them. The script says which of the two happens. If the library was moved to another disk since, and the previous version cannot know that, the script refuses until you have moved it back.

The previous image keeps a tag with the name of the server, `openchatcut-headless:previous-openchatcut-headless` unless you chose another Compose project name, so `docker image prune` spares it and a second server on the computer does not take it away. After the next upgrade, that command frees the space of the one before. Each upgrade adds two backups. `occ_server backup prune --from /backup --keep 14` removes old ones. The script keeps its notes in `docker/.upgrade-state`. Do not delete this file between an upgrade and its rollback. To give images a tag of your own, set `OCC_IMAGE_TAG` in `.env`, and keep it the same across upgrades.

### The format of the library

The library has a format number, which `occ_server where` shows. A version that writes it differently raises the number the first time it opens the library, in one step that either works completely or changes nothing. Before that it copies the database to the folder `pre-upgrade` in the library, where the last three copies stay. This also happens without the script, for example when `occ` runs directly on the server. The copies have only the database, so restore a backup if there is one.

A version refuses a library with a higher number than it knows, and says so. Otherwise projects from the newer version would look deleted. Versions up to 0.2.18 do not check the number.

### Check the library

```sh
occ_server verify
```

This only reads, so it can run at any time. It exits nonzero if the database is damaged, a project cannot be opened, media or exports are missing, or the service cannot use a record of a job, a proposal or a request of an agent. It also lists files in the media folder that no project, saved version, proposal, job, agent request, chat or plugin uses. It never deletes them. A file that is being imported at that moment can be among them.

## Jobs and restarts

Work that takes long, an export or a transcription, runs as a job in a process of its own. The client that started it may disconnect. An export works on a frozen copy of the project, so later edits do not change it. A transcription works on one media file, so the project may be edited meanwhile.

- **After a stop, a crash or a restart** the next service goes on with every unfinished job, under the same job id. An interrupted export renders again from its first frame. It ends with one file, however often it was interrupted. An interrupted transcription keeps the parts that are done, of about five minutes each, and stores its words once.
- **After three crashes** of the job or of the service during it, the job fails with `interrupted_repeatedly`. A normal stop does not count. After the first crash an export renders one frame at a time, which needs less memory and takes longer.
- **Limits.** Exports run one at a time, unless `OPENCHATCUT_MAX_ACTIVE_EXPORTS` allows up to 4. Transcriptions run one at a time, next to the exports. A job is stopped and fails with `job_memory_limit` when it needs more than three quarters of the memory of the container, with `job_timeout` after 12 hours or when it no longer makes progress, and with `storage_full` when a disk has less than 1 GiB left. Each project can have 20 unfinished jobs, and all projects together 50. An export is refused with `storage_full` if the disk for temporary files has no room for its frames, or the disk of the library none for its file.
- **Edits.** A transcription stores its words with the asset, whatever else has changed in the project. While somebody else is editing the project, it waits. It fails with `source_changed` if the media file was changed or replaced meanwhile, and with `asset_removed` if the asset is gone.

An unfinished job keeps its frozen copy and its finished parts in the library under `headless/job-inputs`.

## Health, status and log

```sh
occ_server status
occ_server logs --lines 50
occ_server logs --level error
```

`occ status` asks the running service. It shows whether the service is ready, its version, free disk space, the unfinished jobs of all projects, how many approvals and questions of agents wait for you, and the model providers of the built-in agent. Projects in the trash do not count. The exit code is 1 if the service is not ready and 6 if it does not answer. With `--json` it also shows the limits for jobs. A service on another port needs `OPENCHATCUT_PORT`. If `OCC_URL` and `OCC_TOKEN_FILE` are set, it asks the service there, with a key that has the scope `operate`.

Monitoring can use two addresses, which need no key:

| Request | Meaning |
| --- | --- |
| `GET /healthz` | 200 as soon as the process runs, also while it still starts. |
| `GET /readyz` | 200 if the service can work, otherwise 503. `checks` in the answer names what is wrong. |

A service is ready if it has started, can read the project database, can write to the library, the media folder and the temporary folder, and has at least 1 GiB free on each of their disks. The container counts as healthy while the service is ready. A service that is not ready still answers, so you can free space by deleting exports. The log has the reason once, when a check begins to fail.

`occ logs` prints the newest entries of the log. It reads the files, so it also works after a crash: use `occ_compose run --rm --no-deps server logs` if the container is down. The log is in the library under `headless/logs`, in at most five files of 5 MB. It has the messages of the service and of the jobs. If a service stops during its start, the log says why. A client that gets an `errorId` finds the details there. What goes wrong before the service has its library is only in `occ_compose logs`.

Credentials are replaced by `[redacted]` before anything is written or printed: machine keys, the operator token, the API keys and proxy passwords in the settings and the environment, `Authorization` headers and the queries of URLs. The files do contain names of folders and media, so treat them as private.

## Backup and restore

`occ backup` copies the whole library to another folder while the service goes on working. It has the projects with their versions, the media in the library, exports, uploads, unfinished jobs, what agents asked for, machine keys, the accounts of the web editor, skills and plugins. Each backup has everything that a restore needs. A file that several backups share is stored once.

Not in a backup:

- **Originals under `/import` and in approved folders**, which the service never copies. The backup knows their size and checksum, so they can be found again. Keep a copy of them, or store them too with `--with-originals`.
- **Secrets**: the keys of providers, also those in the file that `OCC_PROVIDER_KEYS_FILE` names, the operator's `mcp-token` and the sign-in of xAI. The backup knows which ones the library had, and the restore lists those that are missing. Set them up again.
- **What the built-in agent needs to go on with an unfinished run**, in the web editor and in the service. The editor shows such runs as interrupted, and runs of the service fail.

A backup shows everything that is in the projects, so protect its folder like the library. Only its owner can read it. Do not use one folder for the backups of two libraries.

### Make backups every day

A volume on the same disk does not survive that disk. Choose a folder on another one, let the container's user write to it, and run the installer again to mount it:

```sh
sudo install -d -o 1000 -g 1000 -m 700 /mnt/second-disk/occ-backup
echo 'OCC_BACKUP_DIR=/mnt/second-disk/occ-backup' >> .env
./docker/install-headless.sh
```

Then add this line to the crontab of a user who may use Docker. It makes a backup every night and keeps the newest 14:

```
15 3 * * * cd /srv/ctd-edit-studio && docker compose -f docker-compose.headless.yml exec -T server sh -c 'occ backup create --to /backup && occ backup prune --from /backup --keep 14' >> $HOME/occ-backup.log 2>&1
```

The first backup reads all media. Later ones only read what is new or has changed. To protect against the loss of the whole server, copy the folder elsewhere with a tool such as `rsync` or `restic`, but not while a backup is being made.

Every backup is checked when it is restored. To find a damaged disk earlier, read all of them once a month:

```sh
occ_server backup list --from /backup
occ_server backup verify --from /backup
```

`verify` exits nonzero and names the damaged files. Delete those from the backup folder and make a new backup: it stores them again if the library still has them. Otherwise the new backup would go on using the damaged ones, because it does not read what is already stored.

### Restore

Stop the service, restore, and start it again. Without an ID this takes the newest backup.

```sh
occ_compose stop server
occ_compose run --rm --no-deps server backup restore --from /backup --replace
occ_compose run --rm --no-deps server media relink /import --apply   # Only if originals have moved.
./docker/install-headless.sh --reuse-image
```

- **Nothing is deleted.** `--replace` moves the current library to a folder `replaced-<time>` inside `server-data`. The command prints where. Delete that folder when you no longer need it. Media that only the current library has stays in place.
- **A damaged backup or a full disk changes nothing.** All files are prepared and checked first, so `server-data` needs room for a second copy of the database, the exports and the changed media. If the restore is interrupted after that, the service refuses to start until you run `occ_compose run --rm --no-deps server backup restore`, which finishes it.
- **Machine keys are revoked**, because a backup may still have a key that you revoked later. Create new ones, or add `--keep-keys` if you know that all keys of the backup may be used. A key that the current library knows as revoked stays revoked.
- **Accounts of the web editor** come back only if the library has none. What it knows about its people is newer than the backup.
- **Relink before you start the service.** An unfinished export whose original is missing fails. `relink` searches a folder for files with the size and checksum of the missing originals, whatever they are called now. Without `--apply` it only reports. Originals that were imported by an older version have no checksum. They are listed as `unsure`, and `--accept-unverified` takes them where only one file fits. A file of another size at the path of an original does not count as the original.

### Unfinished jobs after a restore

The original server may have gone on after the backup, or may still be running. The restored one therefore treats jobs that were waiting or running like this:

| Job | What happens at the next start |
| --- | --- |
| Costs nothing, such as an export | Starts again from its frozen copy of the project, under the same job ID. |
| Was about to be cancelled | Is cancelled. |
| Would send a paid request | Fails with `restored_before_payment`. Nothing is sent, because the original job may have sent it. |
| Was sending a paid request | Fails with `submission_unknown`. Nothing is sent again. |
| Has a paid request that the provider accepted | Only waits for its result. |
| Changes a project | Does so if the project is still at the revision that the job worked on. Otherwise it fails with `stale_revision`. |

Where nothing was sent, look at the account of the provider before you start the job again. To publish something again that was published after the backup, first check whether it is already online: the backup cannot know.

### Agents after a restore

The same holds for what [agents asked for](REMOTE.md#what-an-agent-asks-for). A restored server never sends an external action that came with the backup, whatever you approve. The restore says how many runs and requests this concerns.

| In the backup | After the restore |
| --- | --- |
| Agent run that had not finished, also a paused one | Ends when the service starts, and says why. The original may have gone on, and the same work would be paid twice. Start a new run. |
| Action that waited for approval | `withdrawn`, with a `message`. It may have been approved and sent since the backup. |
| Action that was being sent | The provider is asked whether it arrived, if it can tell. The action becomes `submitted`, or `outcome_unknown`. |
| Action with `outcome_unknown` | Stays so. Approving it again only asks the provider again. |
| Action that was submitted, failed, was rejected, is `stale` or `withdrawn` | Stays as it was. |
| Question without an answer | `withdrawn`, because its run ends. |
| Proposed edit | Still waits: it costs nothing and only changes this library. The restore revokes the keys unless you add `--keep-keys`, and what a run of a revoked key proposed can only be rejected. |

Before you have a withdrawn or unknown action requested again, look at the account of the provider.

### Move to a new server

1. On the old server, stop the service, so that nothing changes any more. Then make the last backup:

   ```sh
   occ_compose stop server
   occ_compose run --rm --no-deps server backup create --to /backup
   ```

2. Copy the backup folder and the originals to the new server. There, set `OCC_BACKUP_DIR`, mount the originals under `/import` and run the installer.
3. Restore. The keys go on working, because no other server uses them any more. `--replace` moves the empty library of the new server aside.

   ```sh
   occ_compose stop server
   occ_compose run --rm --no-deps server backup restore --from /backup --replace --keep-keys
   occ_compose run --rm --no-deps server media relink /import --apply
   ./docker/install-headless.sh --reuse-image
   ```

4. Set up the secrets again that the restore listed. Clients keep their key files and need only the new address.
5. Do not start the old service again. Two servers with the same jobs would do the work twice.

## Transcription

The image holds the Whisper model `small` (190 MB) and recognizes speech on the CPU, without a network. On an old server that is busy, 45 seconds of speech took about three minutes, and much longer while other programs kept its CPU busy. Keep 1 GB of memory free for it. Clients start it with the operation `start_transcription`: see [Cut a recording by its words](REMOTE.md#cut-a-recording-by-its-words). Whisper usually leaves out "um" and "uh": in a test with spontaneous English it wrote down none of 16. `clean_script` cannot remove what is not written down.

To use another model, set `ASR_MODEL` in `.env` to `tiny`, `base`, `medium` or `large-v3-turbo` and run the installer again. The first two are faster and mishear more. The last two are 540 and 570 MB, and slow without a GPU.

## Model providers

By default the service reaches no language model. To let it call one, make a file **outside the checkout** that user id 1000 can read, and write the keys into it, such as `LLM_ANTHROPIC_API_KEY=...`:

```sh
sudo install -o 1000 -m 600 /dev/null /srv/occ-provider-keys.env
sudoedit /srv/occ-provider-keys.env
```

Then name the file in `.env` and open the network:

```sh
echo OCC_PROVIDER_KEYS_FILE=/srv/occ-provider-keys.env >> .env
./docker/install-headless.sh --agent
```

Use this option every time you run the installer or the [upgrade script](#upgrade-and-go-back). After the installer ran without it, the container has no network again.

- **The file** has one `NAME=value` per line, with the names of the settings in `.env.example`, such as `LLM_OPENAI_API_KEY` or, for another address, `LLM_OPENAI_BASE_URL`. `PROXY_URL` sends the requests through a proxy. Settings that say where media is kept are ignored. The service does not start if it cannot read the file or finds none of these settings in it. After a change to the file, run `occ_compose restart server`. A native `occ serve` reads the file that `OPENCHATCUT_PROVIDER_KEYS_FILE` names.
- **The network.** The container still publishes no ports, and clients still connect [through the socket](REMOTE.md#3-connect). But everything in it can now reach the internet and your local network, also the pages that Chromium renders. Use a firewall on the host if it should reach only the provider.

## Paid actions

An agent that works on the server can ask for a video that a provider makes from a text. It never sends such a request itself: somebody has to [approve](REMOTE.md#what-an-agent-asks-for) it first, one by one.

The action `generate_video` exists if the [keys file](#model-providers) has the key of a video provider when the service starts: `SEEDANCE_API_KEY`, `BYTEPLUS_API_KEY`, `KLING_API_KEY`, `MINIMAX_API_KEY` (hailuo), `AGNES_VIDEO_API_KEY`, `GEMINI_API_KEY`, `FAL_KEY`, `LLM_XAI_API_KEY` or `LLM_OFOX_API_KEY`. The last two also serve language models. So far it takes only a text, no images or videos as a reference.

- **The price is not known.** The service has no price list, and the providers name no price beforehand. The approval shows the provider, its model, the length and the resolution. Look up the price there, and set a limit in your account. If the settings name another model since the request, the approval sends nothing, and the agent has to ask again.
- **After the approval** a job of the kind `generate_video` follows the request to its end, without a client and across restarts. It has the same ID as the approval: read it with `get_job`. If the provider cannot be reached for a while, the job goes on asking for up to two hours. If the disk is full, the video waits for space.
- **The result** waits as an upload. The `output` of the completed job has its `uploadId`: `import_upload` adds the video to the media pool. The built-in agent does that itself, without another approval, and then places it with an edit. That is why a run that may ask for paid actions needs a key with the scope `upload`, unless it may not edit. Unlike other uploads it does not expire. `cancel_upload` deletes it.
- **One approval sends at most one request.** If the service is stopped or killed between the request and its answer, the approval becomes `outcome_unknown` and the job fails with `submission_unknown`. Nothing is sent again. Then look at the account of the provider. Gemini answers only when the video is made, so do not restart the service while such a job is in the phase `sending`.
- **If there is no video,** the `error` of the job says why. `provider_refused` means that the provider turned the request down. After `video_failed`, the message names the task at the provider, whose account may still have the video. `cancel_job` ends only the job here. The provider may charge for it all the same.

## The built-in agent

With a model provider set up, the service can edit by itself: a client gives it a task with `start_agent_run`, and nobody needs to have the project open. [Give the built-in agent a task](REMOTE.md#give-the-built-in-agent-a-task) shows how. `occ_server status` has a last line such as `agent anthropic`, or says that the agent is off, and `occ doctor` has the check `agent`. Both name providers only, never a key.

These lines in the file with the provider keys decide what it uses:

- `LLM_PROVIDER` is the provider for tasks that name none. It is not needed if only one has a key. The model comes from its own line, such as `LLM_ANTHROPIC_MODEL`.
- `AGENT_MODEL_PRICES` says what models cost, in US dollars per million tokens. The service knows no prices by itself. Without this line it counts tokens only, shows the cost as `null`, and refuses tasks with a limit in dollars. Take the prices from your provider. The numbers here are only an example:

  ```sh
  AGENT_MODEL_PRICES='{"anthropic/MODEL":{"input":3,"output":15,"cacheRead":0.3,"cacheWrite":3.75}}'
  ```

  Without `cacheRead` and `cacheWrite`, those tokens count at the price of `input`. The service does not start if the line is not valid.
- `AGENT_MODEL_CAPABILITY_OVERRIDES` describes a model that CTD Edit Studio does not know. Without its context window, a task with it is refused: `[{"backend":"api","provider":"openai","modelId":"MODEL","contextWindowTokens":128000,"supportsImages":true}]`. The agent looks at frames only if its model takes images.

What it may do:

- **Its key decides.** A run has the scopes and the project of the key that started it, and less if its policy says so. Before each request to the model, each change, each export and each paid action the service looks whether that key still exists. After you revoke it, the run ends.
- **Its policy decides, not the model.** By default it proposes edits and waits for somebody to approve them, and it may not export, spend money or send anything away. Actions that cost money or send something away can never be allowed in advance: each one waits for an approval. See [Paid actions](#paid-actions).
- **Your project goes to the provider.** The model sees the timeline, the transcripts, names of files and, if it takes images, frames.

A run goes on after a stop, a crash or a restart, about half a minute later if the service was killed. A tool that was interrupted is repeated with the project as the agent knew it, so an edit is made once and nothing is paid twice. A run that waits for an approval keeps waiting under the same id. Runs stop before the next request to the model when their budget is used up, and can then be continued with a larger one. By default that is 60 requests and 2 million tokens. The service keeps the newest 200 finished runs of a project and deletes all of them with the project.

A backup has the runs, but not the talk with the model. After a restore, unfinished runs fail and say so. Start them again.

## Verify a build

Run the bundled smoke tests in disposable containers, separate from the live library.

```sh
docker run --rm --network none --shm-size=1g --entrypoint node \
  openchatcut-headless:0.2.18 docker/headless-smoke.mjs
docker run --rm --network none --shm-size=1g --entrypoint node \
  openchatcut-headless:0.2.18 docker/remote-smoke.mjs
docker run --rm --network none --shm-size=1g --entrypoint node \
  openchatcut-headless:0.2.18 docker/speech-smoke.mjs
```

The first creates a temporary video and token, checks access controls, imports and trims through MCP, restarts the service, renders through the CLI and decodes the video and audio. The second acts as a remote client through the Unix socket: it imports, uploads, edits, checks that a stale edit is refused, exports, downloads, draws a title in a Google font and revokes its key. The third transcribes a short recording and checks at which frames its words are found. None of them touches the installed library.
