# OpenCut roadmap

**Goal** — Start a project on a server with no display, open the same cut from a web login, then finish it with a controller or touchscreen on a ROG Ally or Steam Deck. Keep the existing local editor usable without a server.

[ChatCut inventory](chatcut-inventory.md) · [408 public listings](chatcut-catalog.csv) · [80 agent identifiers](chatcut-agent-tools.csv) · [127 local tools to check for headless operation](headless-coverage.csv)

Planning snapshot, 23 December 2026, against `bc6aaaf4`. The checkout calls the editor OpenChatCut and the CLI `occ`. Everything below is proposed unless identified as existing. Milestones indicate dependencies, without calendar estimates.

## What to build first

**Prove one project works through all three modes.** An operator installs on a clean Linux server via SSH. An automated job ingests footage, transcribes it, removes one take, adds captions and renders a review copy. An editor logs in on a different machine, adjusts the cut, then continues on a handheld. The server exports from the originals after the handheld goes to sleep. No project transfer, desktop session or open editor tab is needed on the server.

| Milestone | Outcome | Depends on |
| --- | --- | --- |
| 1. Unattended server | A repeatable install and first complete edit, controlled entirely from a terminal | Existing CLI, offline editing and render pipeline |
| 2. Hosted workspace | Users sign in, access only their projects and edit server media in a browser | Server jobs, durable projects and an authenticated service boundary |
| 3. Handheld editor | The same projects and tools work with touch or a controller on Windows and SteamOS | Shared actions. Prototype locally during milestone 1, connect to hosted projects after 2 |
| 4. Full coverage | Every supported workflow has a documented route in each mode and a regression test | Start the audit in 1 and close remaining gaps across 2–3 |
| 5. ChatCut gaps | Expand recording, audio, localization, interchange and finishing | Reuse the service and controls above for each addition |

Build one editing engine with three entry points. Keep a single versioned project format, timing model, undo history and validation path. Both visual clients should offer **Local** and **Connect to server**. A handheld can edit locally without a network or use a server for storage, AI and rendering. Local and hosted libraries are separate until the user explicitly transfers a project. During a remote outage preserve pending edits and reconcile on reconnect. Full offline replication of remote originals can wait.

## 1. Unattended server

**Starting point.** [Docker](../Dockerfile) packages dependencies and a persistent volume. Its [entrypoint](../docker/entrypoint.sh) serves Vite. [CLI rendering](../cli/commands/render.ts) and [offline MCP](../server/external-agent/offline-tools.ts) already exist. The offline draft flow specifies automatic approval and defers manual review to the editor. [The CLI](../cli/tool-catalog.ts) limits tools to a reviewed subset. The [server policy](../src/agent/external-tool-policy.ts) lists 36 of 127 edit catalog names, including restricted caption actions. The separate `export_video` and session controls are outside that denominator. A missing name can still have another working path.

| Ticket | Deliverable | Acceptance check |
| --- | --- | --- |
| H1 | Package a versioned production service and CLI. Provide a pinned container and non-interactive Linux installer, declarative config, secret files, persistent data roots, model/font setup and a dependency check. Default to private access. | On a clean CPU-only host with no display, install, initialize and start from a script. Repeat safely. Report missing dependencies before a job starts. No Electron, Vite dev server, first-run wizard or browser sign-in required. |
| H2 | Give local and remote CLI/API/MCP clients the same operations for projects, approved media roots, uploads, edits, versions, reviews, jobs and artifacts. Return stable IDs, JSON, progress and useful exit codes. Provide scoped machine credentials and terminal-only provisioning and revocation. | A second machine creates a project, imports a server file, reads its timeline and applies a revision-checked edit. A stale edit fails without overwriting the current cut. |
| H3 | Run transcription, script cleanup, captions, preview and export in workers. Bind each job to a project revision. Persist progress, retry state, cancellation, output and resource limits. | With no UI connected, edit a narrated fixture, verify the removed words and remaining caption times, then decode the final video and audio. Disconnect the caller and restart a worker mid-job. Recover or clearly report failure without duplicating the edit or paid request. |
| H4 | Run the agent loop and approvals without a tab. List pending actions, show cost and proposed changes, approve or reject by ID, and support limited non-interactive policies. Bind approval to the exact input and revision. | A disallowed upload or paid job waits or fails closed. Rejecting changes nothing. An approved retry cannot submit twice. Test with a fake provider. |
| H5 | Add service health, logs with sensitive values removed, job limits, storage checks, backup, restore, migrations, upgrades and rollback. | Restore to a clean host, relink media, resume or reconcile queued jobs and reproduce the cut. Exercise failed upgrade recovery from the terminal. |

Headless means the entire lifecycle works without a person operating a graphical session. The existing renderer may run headless Chromium internally. Hardware capture needs an explicitly connected source, such as a client recording or a configured capture device. Automation should accept that stream or file without popping up a chooser on the server.

**How to verify H1.** Use the existing [tool catalog command](../cli/commands/tools.ts) with `occ tools ls --all` on the installed build. Capture the capability list as a test artifact. Compare the result with [the static checklist](headless-coverage.csv) and investigate differences at the action level. Check that the production installation includes the CLI, renderer, required fonts and model assets without relying on interactive downloads.

## 2. Hosted workspace

**Deployment boundary.** The current [Compose configuration](../docker-compose.yml) binds to loopback. [Project storage](../server/project-store-http-auth.ts) and [editor bootstrap](../server/editor-auth.ts) assume local trust. Keep those defaults. Do not publish the current development port to other users. A hosted service needs its own authorization for every request, including media, jobs and agent calls. See [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) and [session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

| Ticket | Deliverable | Acceptance check |
| --- | --- | --- |
| W1 | Serve the built editor over HTTPS. Bootstrap the first owner from the terminal. Add login, invitations, logout, session expiry, revocation, and owner/editor/viewer roles per workspace or project. Keep service credentials separate. | Two accounts with separate projects cannot read each other's filenames, clips, byte ranges, previews, exports, conversations, job events or API responses. Revocation closes live access. A viewer cannot edit, spend or publish. |
| W2 | Store originals, proxies, waveforms, versions, comments, transcripts, product/style libraries, agent history, settings and exports on the server. Support server folders, resumable uploads, authorized range reads and quotas. Use asset IDs in clients. | Clear browser data, sign in elsewhere and resume the same frame and edits. Seek in a long clip before downloading it all. Relinking an original invalidates stale previews. |
| W3 | Adapt [project transport](../src/persist/projectStoreTransport.ts) and [edit ownership](../server/external-agent/project-edit-ownership.ts) to hosted revisions. Begin with one writer and explicit takeover, read-only viewers, comments and recoverable drafts. | A browser, CLI and agent targeting the same revision cannot silently overwrite each other. Recover an interrupted save and show conflicts. Closing the last tab leaves jobs running. |
| W4 | Isolate worker files, credentials and provider budgets. Gate code execution, scripts, extensions, filesystem tools, provider calls and external connectors by workspace. Keep trusted local desktop integrations out of other users' sessions. | A project cannot invoke another user's local CLI, inspect server paths or spend another workspace's quota. Audit who approved each external action. |
| W5 | Add live co-editing after revision checks are reliable. Show presence, resolve simultaneous edits and let owners revoke invitations or members. | Two editors can change separate clips. A conflict on the same clip can be reviewed or undone without losing the other editor's change. |

## 3. Handheld editor

Use the [action registry](../src/shortcuts/actionRegistry.ts), [shortcut catalog](../src/shortcuts/catalog.ts) and [workspace](../src/editor/EditorWorkspaceView.tsx). Add controller and touch input adapters, focus navigation and a compact layout. Package the same client with a Windows launcher for ROG Ally and a Linux launcher for Steam Deck Gaming Mode. Keep browser access as another option.

**Layout.** Keep the viewer above a horizontally scrolling timeline with a fixed playhead. Open Media, Transcript, Inspector, Mixer, Agent and Export as full-height sheets, one at a time. Show the current button hints along the bottom. Provide a searchable all-actions menu, remapping, left-handed controls, an on-screen keyboard and optional dictation. Every advanced control stays reachable, including effects, keyframes, model selection, Claude and other configured agents, approval cards and cloud jobs.

| Task | Proposed controller default | Touch |
| --- | --- | --- |
| Move focus and choose | D-pad, A to accept, B to back out | Tap or dismiss sheet |
| Scrub and shuttle | Left stick jogs, triggers shuttle backward/forward with pressure | Drag the ruler |
| Step precisely | Bumpers move one frame, hold to repeat | Frame buttons or fine scrub |
| Play and split | X plays or pauses, Y splits at playhead | Large transport and split buttons |
| Trim | Focus a clip edge, A enters trim, bumpers nudge, A commits, B cancels | Drag enlarged edge handles with a magnified preview |
| Zoom and scroll tracks | Right stick horizontal zoom, vertical track scroll | Pinch around playhead, two-finger pan |
| Undo, redo, delete, agent and export | View opens a quick menu, Menu opens all actions | Bottom action bar and sheets |

- **P1 — Input.** Make focus visible and predictable, handle stick dead zones and repeat, avoid double input from Steam Input and native events, restore focus after dialogs, and pause input on disconnect or sleep. Verify both touch-only and controller-only operation, including typing, login and recovery. [Gamepad API reference](https://developer.mozilla.org/en-US/docs/Web/API/Gamepad_API/Using_the_Gamepad_API)
- **P2 — Performance.** Design for the 1920×1080 screen of the ROG Ally first, also with Windows display scaling at 125% and 150%. Give the 1280×800 screen of the Steam Deck a layout of its own. Target touch areas of at least 44 CSS pixels. Virtualize long timelines, cache nearby thumbnails, use adaptive proxies and defer inactive panels. Keep export tied to source media. Offer local power-saving and remote render options.
- **P3 — Hardware acceptance.** On each device, complete import → rough cut → exact trim → caption fix → agent review → undo → export with no physical keyboard or mouse. Repeat using touch alone. Suspend during remote export, resume, reconnect a controller and verify the same output. Test local mode with networking disabled for non-provider work.
- **Proposed performance targets.** On a ten-minute 1080p30 source with two picture layers, captions and stereo sound, sustain 30 fps with a warmed 720p proxy, p95 input-to-highlight under 50 ms and p95 cached seek-to-frame under 150 ms. Measure local and remote separately, recording network latency, device power profile, dropped frames and memory. These are targets awaiting hardware tests.

## 4. Close the coverage gaps

Use [the headless checklist](headless-coverage.csv) as the starting audit. For each tool, enumerate sub-actions and assign a tested CLI/API route, an equivalent operation, or an explicit hardware/provider dependency. Include non-tool tasks such as installation, account recovery, storage migration, model setup and approvals. Test the same inputs through local, hosted and handheld clients. A button hidden behind a hover interaction or a job waiting for an editor tab fails coverage.

First investigate `transcribe_track`, `clean_script`, bilingual and preset actions of `edit_captions`, `view_timeline_frames`, `ask_followup_questions`, `submit_render_job` and `track_export`. Reuse `export_video` or CLI rendering where equivalent. Preserve the policy checks when moving work into workers. Compare saved edits, source ranges, caption timing, selected frames and audio duration across paths. Run the existing CLI, MCP, project transport and server-run verification suites alongside new no-display, account-isolation and physical-device tests.

## 5. Ranked ChatCut backlog

Order reflects missing end-to-end workflows, how many other features they enable and available foundations. The [feature inventory](chatcut-inventory.md) links evidence and identifies existing pieces. The **Roadmap area** column in the [catalog](chatcut-catalog.csv) maps every public page to one primary row below. Existing workflows remain regression cases.

| Order | Area | First shippable result and test |
| --- | --- | --- |
| 1 | Capture | Record screen, camera and microphone as synchronized editable tracks. Trim a demo, add step titles and cursor zooms. Verify permission denial, stop, recovery, sync and cleanup. Add optional supervised automated demos later. |
| 2 | Audio | Build a track and bus mixer with metering, pan, EQ, compression, gate and limiter. Compare a dialogue/music mix in preview and export. Follow with stem separation, effects and multichannel mapping. |
| 3 | Localization | Turn a reviewed translation into a timed dub with speaker assignments, original ambience and dual captions. Keep the source intact. Add consent-bound voices, lip sync and avatars only after cost and rights review. |
| 4 | Delivery | Start with a visible import review, relink and loss report for existing formats. Add FCP7 XML, then test Premiere and Resolve native adapters independently in destination apps. Never label an XML file as a native project. |
| 5 | Timeline | Add speed curves, reverse, freeze and audio pitch controls using one source-time map. Verify frame selection, captions and sound through splits and export. Then add stacked timelines and source/record editing. |
| 6 | Finishing | Start with adjustable masks and track mattes for text behind a subject. Verify occlusion through motion. Follow with shot matching, selective grades, color management, interpolation and repair tools. |
| 7 | Publishing | Add a durable scheduler for private drafts, then storage and publishing connectors, account selection and analytics. Test cancellation, daylight-saving changes and duplicate prevention with fake destinations. Require approval for external posts. |
| 8 | Reference | Extract shot lengths, framing and graphic cues from a permitted reference. Apply an editable plan to new footage, preserve originals and show unmapped shots. |
| 9 | Recipes | Turn existing skills into reusable forms with previews, saved brand assets and editable output. Test a product brief and a long-to-shorts job across all clients. |
| 10 | Speech | Benchmark existing cleanup, retakes, speaker changes, caption styling and bilingual sync on long recordings. Address observed failures before adding presets. |
| 11 | Utilities | Expose common trim, convert, compress, GIF and subtitle operations as quick jobs using the same backend. Test one batch from both CLI and browser before adding more format shortcuts. |

**First development ticket.** Start H1 with a clean-host smoke test using a small licensed speech fixture, an empty data volume and no display. Record which steps require UI interaction today. Keep the same fixture through H2–H5, W1–W4 and P3 so each release demonstrates progress on the same real edit.
