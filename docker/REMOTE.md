# Edit from another machine

This guide is for someone who has the service running (see [Headless CTD Edit Studio](HEADLESS.md)) and wants to work on its projects from another machine. Projects, media and rendering stay on the server. The other machine needs one file, Node.js 24, SSH access to the server and, for the examples, `jq`.

Run the commands in order, in one shell on your own machine. Replace `operator@server` with your SSH login and `/srv/ctd-edit-studio` with the checkout on the server.

## 1. Reach the server

Define `occ_server`, which runs `occ` on the server over SSH. It does not keep quotes, so give it arguments without spaces.

If the service runs in the container:

```sh
occ_server() {
  ssh -n operator@server "cd /srv/ctd-edit-studio && docker compose -f docker-compose.headless.yml exec -T server occ $*"
}
```

If `occ serve` runs directly on the server, log in as the account that runs it:

```sh
occ_server() {
  ssh -n operator@server "cd /srv/ctd-edit-studio && node cli-dist/occ.mjs $*"
}
```

If that service uses a library of its own, put the same `OPENCHATCUT_DATA_DIR=...` before `node`.

## 2. Get the client and a key

The client is one file and needs nothing else from the repository. Make a folder for it and a command that runs it:

```sh
mkdir -p -m 700 ~/.config/occ
occ() { node ~/.config/occ/occ.mjs "$@"; }
```

Copy the file from the container:

```sh
ssh operator@server 'cd /srv/ctd-edit-studio && docker compose -f docker-compose.headless.yml exec -T server cat cli-dist/occ.mjs' > ~/.config/occ/occ.mjs
```

Or, if `occ serve` runs directly on the server:

```sh
scp operator@server:/srv/ctd-edit-studio/cli-dist/occ.mjs ~/.config/occ/
```

Create a key. The token goes into a file on your machine and is never shown again. The rest, including the key id, appears on the terminal.

```sh
(umask 077; occ_server key create laptop --scopes all --expires-in 30d > ~/.config/occ/token)
```

`all` is right for yourself. Give anyone else, and every agent, only what they need: see [Scopes](#scopes). These keys can only be made and revoked on the server, not through the API.

## 3. Connect

The service accepts no connections from the network. SSH forwards a port on your machine to it. Run this in a second terminal. It prints nothing and stays open while you work.

If `occ serve` runs directly on the server:

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:15199:127.0.0.1:5199 operator@server
```

The container has no network, so SSH reaches it through a Unix socket in a folder on the server. Set that up once, on the server, in the checkout. The service in the container has user id 1000. The folder's group, here your own, decides who may connect.

```sh
sudo install -d -o 1000 -g "$(id -gn)" -m 2750 /srv/occ-socket
echo OCC_SOCKET_DIR=/srv/occ-socket >> .env
./docker/install-headless.sh --reuse-image
```

Then, on your machine:

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:15199:/srv/occ-socket/occ.sock operator@server
```

Back in the first terminal, tell the client where to go and check the connection:

```sh
export OCC_URL=http://127.0.0.1:15199
export OCC_TOKEN_FILE="$HOME/.config/occ/token"
occ remote ops
```

`occ remote ops` lists the operations your key may use. Add `--json` to see their arguments. Every other `occ remote` command prints its result as JSON on stdout. Progress and errors go to stderr.

## 4. Make a first cut

Create a project and find a video on the server. The client can only see the approved media roots. In the container that is `/import`. Elsewhere it is the folders in `AGENT_IMPORT_ROOTS`, or `import` in the library's folder if that is not set. The [folders approved for the web editor](WEB.md#approve-folders-of-the-server) are added to them. The service does not start if one of them contains the library. The example expects `source.mp4`, at least three seconds long, in the first of them.

```sh
project=$(occ remote create_project --args '{"name":"Remote cut","width":1280,"height":720,"fps":24}' | jq -er .projectId)
folder=$(occ remote list_media | jq -er '.entries[0].path')
occ remote list_media --args "$(jq -n --arg path "$folder" '{path: $path}')"
```

Every edit names the revision it was made against. This function reads the current one:

```sh
revision() { occ remote read_timeline --project "$project" | jq -er .revision; }
```

Import the video. The project uses the file where it is, so do not move or delete it afterwards.

```sh
occ remote import_assets --project "$project" --args "$(
  jq -n --arg revision "$(revision)" --arg file "$folder/source.mp4" '{expectedRevision: $revision, paths: [$file]}'
)"
```

With several files, the command fails only if none of them can be imported. If some can, it ends with exit code 0, and `errors` and `unsupportedFiles` in the answer name the others. `duplicates` names files whose content the project already had.

If the service has internet, a link works too: to a media file, or to the page of one video. That is a job, whose `output` names the new asset. Only import what you own or are allowed to use. More in [Import from a link](WEB.md#import-from-a-link).

```sh
occ remote import_assets --project "$project" --args '{"url":"https://www.youtube.com/watch?v=...","quality":"720p"}'
```

Put 36 frames of it on the timeline, starting at frame 18 of the source:

```sh
asset=$(occ remote list_assets --project "$project" | jq -er '.assets[0].id')
jq -n --arg revision "$(revision)" --arg asset "$asset" '{
  expectedRevision: $revision,
  edits: [{tool: "edit_item", args: {adds: [
    {type: "video", assetId: $asset, sourceStartFrame: 18, sourceDurationInFrames: 36}
  ]}}]
}' > cut.json
occ remote apply_edit --project "$project" --args @cut.json
occ remote read_timeline --project "$project"
```

`edits` holds up to 100 steps. They are applied together or not at all. `occ remote describe_tools` lists the tools, and one tool's arguments are in `occ remote describe_tools --args '{"tool":"edit_item"}'`.

The steps change the active timeline, and the answer names it for each of them. To edit another timeline, make `manage_timelines` with `"action": "switch"` the first step.

The API does not translate, isolate people or voices, or generate media.

### Look at the result

`render_frames` draws pictures of a timeline, the way an export would. The client saves them in a folder and prints their paths:

```sh
mkdir -p frames
occ remote render_frames --project "$project" --out frames
occ remote render_frames --project "$project" --out frames --force --args '{"seconds":[0,1],"longEdge":1024}'
occ remote render_frames --project "$project" --out frames --force --args "{\"assetId\":\"$asset\",\"frames\":[18,53]}"
```

The files are named after their frame, such as `frame-000018.jpg`. `--force` replaces files that are already there.

- **What.** The active timeline, another one with `timelineId`, or one file of the project with `assetId`. The frames of a file are the ones that `sourceStartFrame` counts. With `expectedRevision`, the call fails with `stale_revision` if the project is no longer the one you read. The answer names the revision that was drawn.
- **Which frames.** Up to 12, as `frames` or `seconds`. Without either you get 4 spread over the whole length, or 1 of a picture.
- **Size.** JPEG with a long side of 640 pixels. `longEdge` takes 160 to 1024. An image is never larger than the original.
- **Time.** Usually some seconds. The service draws for one call at a time, in the order they came, and next to a running export. A call may draw for 5 minutes. A key can have 8 calls open. If you stop the command, the service stops drawing.

A call fails with `export_rejected`, and says why, if there is nothing to see, for example on a timeline with only sound, if a media file is missing, if a motion graphic has an error, or if a font cannot be loaded. A timeline with sound and captions does work. Where nothing covers the picture you see a dark checkerboard, which the export also has. Of an animated GIF on a timeline you see the first picture. The export plays it.

### Fonts without internet

The container cannot reach Google Fonts, but it holds the fonts of every built-in caption style and template. Titles, captions and graphics can also use them by name, in every weight:

> Anton, Archivo Black, Bangers, Barlow Condensed, Bowlby One, Caveat, Cormorant Garamond, DM Sans, Dancing Script, Fraunces, Fredoka, Inter, Inter Tight, Libre Baskerville, Montserrat, Mulish, Newsreader, Nunito, Oswald, Pinyon Script, Playfair Display, Roboto, Sora, Space Mono, Special Elite, Unbounded, VT323

For Chinese there are Noto Sans SC and the display fonts that come with the app, such as Smiley Sans. Some templates name a font that CTD Edit Studio has nowhere, such as Lora, or name it where CTD Edit Studio does not look, such as in a constant. Here and in the editor, their text is in a substitute font, unless something else on the timeline loads the right one. The four large Chinese fonts LXGW WenKai TC, Noto Serif SC, Noto Serif TC and ZCOOL QingKe HuangYou still come from Google. In the container, frames and exports with one of them fail with `export_rejected` or a failed job that names the font.

Two templates, Speaker Intro Card and Company Introduction — Split Layout, show a photo from the internet. In the container, frames and exports with them fail because of missing media until you set their `photoUrl` to a picture of your project.

A service that runs directly on the server loads fonts from Google when it can. If that server has no internet, run this in the checkout while it has, and restart the service:

```sh
node scripts/sync-google-fonts.mjs assets/fonts/google
```

### Cut a recording by its words

This example turns a video of somebody talking into a cut without long pauses and with captions. It expects `talk.mp4` in the same folder as before. Import it into a project of its own and start the recognition, which runs on the server:

```sh
talk=$(occ remote create_project --args '{"name":"Talk","width":1280,"height":720,"fps":30}' | jq -er .projectId)
talk_revision() { occ remote read_timeline --project "$talk" | jq -er .revision; }
talk_edit() {
  occ remote apply_edit --project "$talk" --args "$(
    jq -n --arg revision "$(talk_revision)" --argjson edits "$1" '{expectedRevision: $revision, edits: $edits}'
  )"
}
clip=$(occ remote import_assets --project "$talk" --args "$(
  jq -n --arg revision "$(talk_revision)" --arg file "$folder/talk.mp4" '{expectedRevision: $revision, paths: [$file]}'
)" | jq -er '(.imported + .duplicates)[0].id')
job=$(occ remote start_transcription --project "$talk" --args "{\"assetId\":\"$clip\"}" | jq -er .job.id)
talk_edit "[{\"tool\":\"edit_item\",\"args\":{\"adds\":[{\"type\":\"video\",\"assetId\":\"$clip\"}]}}]"
occ remote wait "$job" --project "$talk"
```

Placing the clip did not disturb the recognition. The words are stored with the asset, and that gives the project a new revision. The step `transcribe_track` gives them to the clips on a track. Then look at what cleaning would do. This also works with a key that can only read:

```sh
talk_edit '[{"tool":"transcribe_track","args":{"track":"V1"}}]'
occ remote inspect --project "$talk" --args '{"tool":"read_transcript"}'
occ remote inspect --project "$talk" --args '{"tool":"clean_script","args":{"track":"V1","only":"fillers,silence","silence":"compress:400","dryRun":true}}'
```

`retakes` in the answer lists sentences that are started again. They stay until you pass their `removeWords` on. Clean first and then do the captions, look at one frame, and export:

```sh
talk_edit '[
  {"tool":"clean_script","args":{"track":"V1","only":"fillers,silence","silence":"compress:400"}},
  {"tool":"edit_captions","args":{"action":"enable","track":"V1","preset":"black-bar"}},
  {"tool":"edit_captions","args":{"action":"source_set","json":"{\"mode\":\"timeline\"}"}}
]'
mkdir -p talk-frames
occ remote render_frames --project "$talk" --out talk-frames --args '{"seconds":[1]}'
job=$(occ remote start_export --project "$talk" --args '{"name":"talk"}' | jq -er .job.id)
artifact=$(occ remote wait "$job" --project "$talk" | jq -er .artifactId)
occ remote download "$artifact" --project "$talk" --out talk-cut.mp4
```

- **Recognition.** The language is detected. Name it with `"language":"pt"` if the recording is short. An asset is recognized once: `start_transcription` refuses one that has a transcript unless you add `"replace":true`, and `transcribed` in `list_assets` shows which have one. If the service restarts, the job goes on by itself.
- **Words.** `read_transcript` returns them with their numbers. Whisper usually leaves out "um" and "uh" and sometimes repeats or drops a word, so listen to the result. A sound that it did not write down can only be cut by time, with `edit_item`.
- **Cleaning.** `clean_script` removes filler words, long pauses and the words you name in `removeWords`. It really cuts videos, moves later clips on the track up, and lists every word and pause it changed. A video that plays beside its own separate sound is refused, because cutting one alone would put them out of step.
- **Sounds.** An audio clip plays from its first word to its last. Place it before or while its speech is recognized and then use `transcribe_track`, which keeps every word where it is on the timeline.
- **Captions.** `"action": "enable"` captions one clip, so after a cut `source_set` as above captions all of them. `"action": "bilingual"` shows a second language, one line that you wrote for each entry of `secondLanguage.lines` in `read_captions`, and those lines keep their times. `save_caption_preset` keeps the look of the captions for later use in the same project, and `"action": "preset_apply"` brings it back.

## 5. When the project has changed

Send the same edit again. Its revision is now old, so it fails with exit code 3 and changes nothing:

```sh
occ remote apply_edit --project "$project" --args @cut.json
```

The API calls this `stale_revision`. Someone, here you, changed the project after you read it. Read the timeline again, decide whether the edit still makes sense, and send it with the new revision. Do not just swap the revision: clips may have moved.

`project_busy` means that somebody is changing it right now. If it is a person in the web editor, the message names them. They have the project until about a minute after their last change. Wait for that, or send `"takeover": true` with `apply_edit`: their window then shows that the project changed, and they can keep what they had not saved as a copy.

A change is sent only once. If the connection breaks before the answer arrives, the exit code is 6, and the message says whether the change may have been made and which operation shows it.

## 6. Upload a file

To use a file from your own machine, here `broll.mp4`, upload it and then import it:

```sh
upload=$(occ remote upload ./broll.mp4 --project "$project" | jq -er .id)
occ remote import_upload --project "$project" --args "$(
  jq -n --arg revision "$(revision)" --arg upload "$upload" '{expectedRevision: $revision, uploadId: $upload}'
)"
```

If an upload is interrupted, the client prints the command that continues it. An upload is removed 7 days after its last change, so import it before then. After the import the file belongs to the project.

## 7. Propose and approve

A proposal is an edit that waits for a decision. The project does not change until someone approves it.

```sh
proposal=$(occ remote propose_edit --project "$project" --args "$(
  jq -n --arg revision "$(revision)" '{
    expectedRevision: $revision,
    summary: "Make it vertical",
    edits: [{tool: "set_aspect_ratio", args: {ratio: "9:16"}}]
  }'
)" | jq -er .proposal.id)
occ remote read_proposal --project "$project" --args "{\"proposalId\":\"$proposal\"}"
occ remote approve_proposal --project "$project" --args "{\"proposalId\":\"$proposal\"}"
```

`read_proposal` shows the timeline as it would become. `reject_proposal` turns it down and takes a `reason`. If the project changes first, approval fails with `stale_revision`, and the edit has to be proposed again.

### Give the built-in agent a task

The service has an agent that edits by itself, if its operator has set up a [model provider](HEADLESS.md#the-built-in-agent). It costs what its model costs. Start it with a request ID of your own. That becomes the ID of the run, and sending the same request again never starts a second one:

```sh
run=$(node -p 'crypto.randomUUID()')
occ remote start_agent_run --project "$project" --args "$(
  jq -n --arg id "$run" '{
    requestId: $id,
    prompt: "Put a title with the text Hello over the first second.",
    budget: {maxRequests: 30}
  }'
)"
follow() { occ remote get_agent_run --project "$project" --args "{\"runId\":\"$run\",\"waitSeconds\":55}"; }
follow | jq '.run | {status, waitingFor, answer, error, usage}'
```

`follow` answers when the run needs you or is over, and after 55 seconds at the latest. Run it again while `status` is `running`. You can also disconnect and come back later:

| Status | Meaning |
| --- | --- |
| `running` | It works. `steps` shows what it did |
| `waiting` | It needs you. `waitingFor` has the ID of an approval or of a question |
| `paused` | It stopped before the end, for example because its budget is used up, the provider did not answer or the disk is full. `error` says why |
| `completed` | It is done, and `answer` is what it says about it |
| `failed`, `cancelled` | It is over. What it had changed until then stays |

Here it waits with an edit. Look at the exact change, and approve it:

```sh
approval=$(follow | jq -er '.run.waitingFor[0].approvalId')
occ remote list_approvals --project "$project" --args "{\"runId\":\"$run\",\"status\":\"pending\"}"
occ remote approve_action --project "$project" --args "{\"approvalId\":\"$approval\"}"
follow | jq '.run | {status, answer}'
```

If it waits again, decide again. `reject_action` changes nothing in the project, and the agent hears your `reason`. If the project has changed since the agent asked, the approval fails with `stale_revision`. Then reject it with that reason, and the agent looks at the project again.

Let a paused run go on, here with room for more requests. It still knows everything from before:

```sh
occ remote continue_agent_run --project "$project" --args "$(
  jq -n --arg id "$(node -p 'crypto.randomUUID()')" --arg run "$run" \
    '{runId: $run, requestId: $id, message: "Go on.", budget: {maxRequests: 60}}'
)"
```

This fails with `conflict` if the run is not paused. A run that is `completed` is over: give the next task to a new one. `cancel_agent_run` stops a run for good, and `list_agent_runs` lists them.

`policy` in `start_agent_run` says what the agent may do. Your key needs the scope, too:

| Policy | Values | Scope |
| --- | --- | --- |
| `edits` | `ask` (default): each edit waits for you. `apply`: at once. `deny`: only look | `propose` for `ask`, `edit` for `apply` |
| `export` | `deny` (default) or `allow` | `export` |
| `paid`, `upload` | `deny` (default) or `ask`: each action waits for you | `upload` for `paid`, unless `edits` is `deny`: the run adds the approved video to the media pool. Approving needs `review` |

`budget` limits the whole run: `maxRequests`, `maxTokens` and, if the operator has set prices, `maxCostUsd`. `usage` shows what it has used, with `costUsd` as `null` and a note if the price is not known.

To let somebody give tasks without being able to approve what comes of them, make them a key with `read,propose,agent`, and keep `review` for yourself.

### What an agent asks for

The built-in agent proposes its edits in the same way. It can also ask for actions outside the project, which cost money or send something away, and ask you questions. It waits for you, also across a restart of the service.

`list_approvals` shows both kinds together: `"kind": "edit"` is a proposal with its `changes`, and `"kind": "action"` an external action with its `input` and an `estimate`. In the estimate, `costUsd` is `null` if the price is not known, and `note` says why.

```sh
occ remote list_approvals --project "$project" --args '{"status":"pending"}'
occ remote approve_action --project "$project" --args '{"approvalId":"ID"}'
occ remote reject_action --project "$project" --args '{"approvalId":"ID","reason":"Too expensive"}'
```

**`approve_action` on an external action sends it and can cost money.** The approval is for exactly the input and estimate that the list shows, and for the project as the agent saw it. If the project has changed, it fails with `stale_revision`, nothing is sent, and the agent has to ask again. On an edit it does the same as `approve_proposal`.

The answer comes when the provider has replied, or after 30 seconds. Look at its `status`, because the exit code is 0 for all of these:

| Status | Meaning |
| --- | --- |
| `submitted` | The provider accepted it. `jobId` names the work |
| `submitting` | It is still being sent. Run `approve_action` again to wait on |
| `failed` | It surely did not go through, and `message` says why |
| `outcome_unknown` | It may have gone through, for example because the service was killed at that moment. It was not sent again. Look at the account of the provider before the agent asks again |

You can repeat `approve_action` at any time, also after a restart or a lost answer. It never sends an action twice. After `outcome_unknown` it asks the provider again whether the request arrived, if that provider can tell. In the list, `stale` is an action whose project had changed, and `withdrawn` one whose run ended before anyone decided, or that [came back with a backup](HEADLESS.md#agents-after-a-restore).

`list_questions` shows the questions, and `answer_question` answers them by the id of each field:

```sh
occ remote list_questions --project "$project" --args '{"status":"pending"}'
occ remote answer_question --project "$project" --args '{"questionId":"ID","answers":{"tone":"calm","places":["tiktok","youtube"]}}'
occ remote answer_question --project "$project" --args '{"questionId":"ID","message":"None of these. Keep it as it is."}'
```

A field of the type `single` takes the `value` of one option, `multi` a list of them and `text` any text. Use `message` if no option fits. The first answer counts. Another one fails with `conflict`.

`runId` limits both lists to one run.

## 8. Go back to a version

Before each change the service keeps the current cut as an automatic version. The newest 30 of those stay. `save_version` keeps one under a name until someone deletes it with `delete_version`. A project can have 100 of these. A large project has room for fewer versions of both kinds.

```sh
occ remote save_version --project "$project" --args '{"name":"Vertical"}'
occ remote list_versions --project "$project"
```

Restore the cut from before the proposal, which is the newest automatic version:

```sh
version=$(occ remote list_versions --project "$project" | jq -er 'first(.versions[] | select(.automatic)).id')
occ remote restore_version --project "$project" --args "$(
  jq -n --arg revision "$(revision)" --arg version "$version" '{expectedRevision: $revision, versionId: $version}'
)"
```

## 9. Export and download

```sh
job=$(occ remote start_export --project "$project" --args '{"name":"cut"}' | jq -er .job.id)
artifact=$(occ remote wait "$job" --project "$project" | jq -er .artifactId)
occ remote download "$artifact" --project "$project" --out cut.mp4
```

The export shows the project as it was when it started. You can keep editing, and you can stop `wait` and run it again. `download` continues an interrupted download and checks the checksum. The file stays on the server until you remove it:

```sh
occ remote delete_artifact --project "$project" --args "{\"artifactId\":\"$artifact\"}"
```

If the service restarts during an export, the next service starts it again from its first frame, as the same job. `wait` keeps trying for half a minute and then follows it to its end. If it gave up before that, run it again. In the job, `attempt` counts how often the work was started and `interruptions` how often a crash made that necessary. A failed job has an `error` with a `code`, and `retryable` says whether starting it again can help. A service that runs directly on the server builds the renderer during its first export, so that one takes longer.

## MCP clients

An agent gets the same operations as tools at `http://127.0.0.1:15199/api/headless/v1/mcp`, through the same SSH connection. Give it a key of its own. This one can look at one project and propose edits, but not make them:

```sh
(umask 077; occ_server key create agent --scopes read,propose --project "$project" > ~/.config/occ/agent-token)
export OCC_AGENT_TOKEN="$(cat ~/.config/occ/agent-token)"
```

Start the agent from this shell, so that it finds the token. It gets the images of `render_frames` as pictures that it can look at.

For Claude Code, save this as `.mcp.json` in the folder where you start it:

```json
{
  "mcpServers": {
    "openchatcut": {
      "type": "http",
      "url": "http://127.0.0.1:15199/api/headless/v1/mcp",
      "headers": { "Authorization": "Bearer ${OCC_AGENT_TOKEN}" }
    }
  }
}
```

For Codex, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.openchatcut]
url = "http://127.0.0.1:15199/api/headless/v1/mcp"
bearer_token_env_var = "OCC_AGENT_TOKEN"
```

Other clients need the same three things: streamable HTTP, that URL and the `Authorization` header. The older endpoint `/api/external-mcp/mcp` does not accept these keys.

If the server has the web editor, agents can also work without SSH, each with the rights of a person: see [Use your own Claude Code with this server](WEB.md#use-your-own-claude-code-with-this-server). The keys for that are made in the editor and work only at its address. The ones that you make here work only through SSH.

## HTTP API

`occ remote` is a thin client for this API. `POST /api/headless/v1/<operation>` with JSON arguments runs an operation. `GET /api/headless/v1/operations` lists them with their schemas.

```sh
printf 'Authorization: Bearer %s' "$(cat "$OCC_TOKEN_FILE")" |
  curl -sS -H @- -H 'Content-Type: application/json' \
    --data "{\"projectId\":\"$project\"}" "$OCC_URL/api/headless/v1/read_timeline"
```

A success is `{"ok":true,"result":{...}}`. A failure has an HTTP error status and `{"ok":false,"error":{"code":"...","message":"..."}}`. The images of `render_frames` are in the answer, as base64 in `images[].data`. File bytes use two other routes:

| Request | Meaning |
| --- | --- |
| `PUT /api/headless/v1/uploads/<project>/<upload>?offset=N` | One chunk of an upload, at most 8 MiB, as `application/octet-stream`. Answers like `get_upload` |
| `GET /api/headless/v1/artifacts/<project>/<artifact>` | An exported file. Supports `Range`; a range outside the file gets status 416 and an empty body |

## Watch the service

A key with the scope `operate` can see how the service is doing, without access to any project:

```sh
(umask 077; occ_server key create monitor --scopes operate > ~/.config/occ/monitor-token)
occ remote get_service_status --token-file ~/.config/occ/monitor-token
occ remote read_service_log --token-file ~/.config/occ/monitor-token --args '{"level":"error","limit":20}'
```

`get_service_status` returns `ok`, the `checks` behind it, free disk space, the unfinished jobs of all projects, the model providers of the built-in agent and the limits for jobs. `read_service_log` returns the newest entries, the oldest of them first. `limit` takes 1 to 500. `level` is `info` for everything, `warn` or `error`. Credentials and the folders of the server are left out. If a call fails with an `errorId`, the entry with that id says why.

`GET /healthz` and `GET /readyz` need no key: see [Health, status and log](HEADLESS.md#health-status-and-log). A project can have 20 unfinished jobs and the whole service 50. Beyond that, starting one fails with `conflict`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Any other failure |
| 2 | Wrong command or arguments |
| 3 | The project has changed, is busy, or is not in a state that allows this |
| 4 | The key is missing, not valid or not allowed to do this |
| 5 | The job failed or was cancelled |
| 6 | No valid answer from the service, or `--timeout` was reached |

With `--json`, errors are JSON too, one object per line on stderr, with the error code of the API.

## Scopes

`--scopes` takes a comma-separated list. `--project <id>` limits a key to one project. Such a key cannot have `create` or `operate`. `all` means every scope except `operate`, which you have to name. Almost every key needs `read`: without it, a client cannot read a timeline or follow a job.

| Scope | Allows |
| --- | --- |
| `read` | Read projects, timelines, versions, proposals, approvals, questions, jobs and agent runs, look at frames, and download exports |
| `create` | Create projects |
| `import` | List the approved media roots, import files from them, and import from links if the service has internet |
| `upload` | Upload files and import them |
| `edit` | Change projects, start and cancel transcriptions, save, rename and delete caption looks, save and restore versions, delete the versions that this key saved |
| `propose` | Propose edits |
| `review` | Approve and reject proposals and the external actions that agents ask for, which can cost money, and answer their questions |
| `export` | Start and cancel exports, delete exported files |
| `agent` | [Give tasks to the built-in agent](#give-the-built-in-agent-a-task), which costs what its model costs, and continue and cancel its runs |
| `operate` | Read the [state and the log of the service](#watch-the-service) |

What a key does not protect against:

- **SSH access.** Anyone who can open a shell on the server as the service's account, or use Docker there, has the whole library without a key. A key limits what goes through the API and nothing else. For anyone else, use a [separate account](#an-account-for-the-api-only).
- **Files in the media roots.** `import` shows everything in the approved roots and in the folders approved for the web editor, also with a key for one project. Keep other files out of them.
- **Bad edits.** `edit` can empty a timeline, and enough edits push out the automatic versions. A revision is a short checksum: it catches every normal change, but a client with `edit` could build a cut on purpose that has the same revision as an older one. Use `propose` for anyone you want to check, and `save_version` before large changes.
- **Load.** `upload`, `import` and `export` can fill the disk and keep the processor busy. `edit` can keep it busy for hours, with `start_transcription`. `read` can keep it busy too, with `render_frames`.
- **The log.** `operate` shows ids of all projects, names of media files and the errors of every client. Give it only to whoever looks after the service.
- **Money for models.** `agent` can start runs that use up to the budget that they name. Set a limit in the account of the provider too.
- **A copied token.** It works for whoever has it until it expires or is revoked.

No key can delete a project, make other keys or reach files outside the media roots.

### An account for the API only

Create an account on the server that is not the service's and may not use Docker. Hand its user `occ.mjs` and a token yourself. In the account's `authorized_keys`, put this in front of the user's SSH key. It allows the tunnel of step 3, but no commands and no file transfer.

If `occ serve` runs directly on the server:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:1",permitopen="127.0.0.1:5199",command="/bin/false"
```

With the container, add the account to the group of the socket folder and use:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:1",command="/bin/false"
```

SSH cannot limit this second form to one socket. The user can also open tunnels to every other address and port that the server reaches.

`permitlisten` keeps the user from opening a port on the server. On the port of a stopped service, they could otherwise collect the tokens of others.

## Revoke a key

```sh
occ_server key list
occ_server key revoke KEY_ID
```

The list also has the keys that people made for their agents in the web editor, with `web` in the column `FOR`, and you revoke them in the same way. After you go back to a version that does not know such keys, it calls their records damaged and refuses them. They work again after the next update.

The next request with a revoked key is refused with exit code 4. The service needs no restart. A job that the key already started continues. A run of the built-in agent that it started ends before its next request to the model, and nothing that it asked for can be approved any more.
