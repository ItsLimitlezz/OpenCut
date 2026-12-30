<p align="center">
  <img src="public/openchatcut-icon.png" width="112" alt="" />
</p>

<h1 align="center">CTD Edit Studio</h1>

<p align="center">
  <strong>A real timeline. Your own server. An agent that edits with you.</strong>
</p>

<p align="center">
  By <a href="https://cinetech.digital">CineTech Digital</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#use-your-own-claude-code-or-codex">Agents</a> ·
  <a href="#guides">Guides</a> ·
  <a href="#license">License</a>
</p>

<p align="center">
  <img src="assets/readme-pic/ctd/editor.png" alt="CTD Edit Studio with the agent, the media, the preview and a timeline with four clips" />
</p>

CTD Edit Studio is an open-source video editor. You cut by hand on a multitrack timeline, or you say what you want and an AI agent does it on the same timeline. Everything it changes stays editable, and you can undo it.

Your projects and footage stay on your own computer or server. AI features are optional: they use your keys, and editing works without them.

## Three ways to use it

| | What it is | Guide |
| --- | --- | --- |
| **Desktop** | An app for Windows, macOS and Linux. | [Get started](#on-your-desktop) |
| **Your own server** | One computer runs it. You and the people you invite log in from any browser. | [Web editor](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/WEB.md) |
| **Handheld** | The whole editor with a controller or touch, for the ROG Ally and Steam Deck. It works alone or with your server. | [Handheld](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/HANDHELD.md) |

There is also a server without any screen, which you control with commands or an agent: see [Headless](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/HEADLESS.md).

<table>
  <tr>
    <td width="50%"><img src="assets/readme-pic/ctd/handheld.png" alt="The handheld layout with large buttons and controller hints" /><br /><sub><b>Handheld.</b> Large controls, and what each controller button does.</sub></td>
    <td width="50%"><img src="assets/readme-pic/ctd/editor-paper.png" alt="The editor in the light theme" /><br /><sub><b>CTD Paper.</b> The same editor on a light ground.</sub></td>
  </tr>
</table>

## What it does

- **Timeline.** Video and audio tracks, trim, split, ripple, snapping, keyframes, markers, versions, undo.
- **Import from a link.** Paste the page of a video, such as one on YouTube, choose the quality, and it lands in your media. Only for videos that you own or may use.
- **Cut by words.** It transcribes your footage. Delete a sentence, and the cut follows. Remove pauses, and search what was said.
- **Captions.** Automatic, styled, translated, and exported as SRT.
- **Picture.** Effects, transitions, LUTs, chroma key, zooms, motion graphics and reframing.
- **Sound.** Voice-over, loudness, auto-ducking, voice isolation, music and sound effects.
- **Agent.** The built-in agent, Claude Code, Codex or another MCP client edits the real project. You can review changes before they apply.
- **Generation.** Images, video, voices, music and sound effects from the providers you set up.
- **Export.** MP4, audio, SRT, FCPXML and whole projects.

## Get started

### On your desktop

There are no published installers yet. When there are, you find them under [Releases](https://github.com/ItsLimitlezz/ctd-edit-studio/releases). Until then, run it from its source. You need [Node.js 24](https://nodejs.org) and Git:

```bash
git clone -b feat/ctd-brand https://github.com/ItsLimitlezz/ctd-edit-studio.git
cd ctd-edit-studio
npm install
npm run dev
```

Then open `http://localhost:5199`. For the desktop window, run `npm run desktop:dev` instead.

### On your own server

You need a Linux computer with a processor from Intel or AMD. On Ubuntu and Debian this also installs Docker; elsewhere it says how you do that. It installs the server in your own network and gives you a link to your first login:

```bash
curl -fsSL https://raw.githubusercontent.com/ItsLimitlezz/ctd-edit-studio/feat/ctd-brand/docker/get-server.sh | sh
```

[The guide](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/WEB.md) explains every step, and also how to do it over Tailscale or on your own domain. After that you update it with a button in the editor.

### On a ROG Ally or Steam Deck

Follow [the handheld guide](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/HANDHELD.md). The handheld layout has been tested with a simulated controller and touch, not yet on the devices themselves.

## Use your own Claude Code or Codex

With the editor open on your computer, connect your agent to it:

```bash
claude mcp add --transport http openchatcut http://localhost:5199/api/external-mcp/mcp
```

Open a project and tell it what to do: "Cut the pauses, add captions, and let me check it before you apply it." [The reference guide](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/REFERENCE.md#using-ctd-edit-studio-with-codex--claude-code) covers Codex and other clients, and [this one](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/REMOTE.md) how to connect to a server.

The built-in agent needs an API key of a model provider. Add it in the settings.

## Guides

| To | Read |
| --- | --- |
| host the editor for yourself and others | [Web editor on your own server](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/WEB.md) |
| edit with a controller or touch | [Handheld](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/HANDHELD.md) |
| run it without a screen, back it up, upgrade it | [Headless server](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/HEADLESS.md) |
| edit on a server from another machine | [Remote clients](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/docker/REMOTE.md) |
| connect models and agents, run it with Docker, or see how it is built | [Reference](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/REFERENCE.md) |
| review an edit plan, and move projects | [Studio tools](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/STUDIO-TOOLS.md) |
| see what changed | [Changelog](https://github.com/ItsLimitlezz/ctd-edit-studio/blob/feat/ctd-brand/CHANGELOG.md) |

## Contribute

1. Make a branch from `feat/ctd-brand`, where the newest version is.
2. Add a check for anything that is not trivial.
3. Run `npm test`, `npm run lint` and `npm run build`.
4. Open a pull request. For anything visible, add a picture.

## Built on OpenChatCut

CTD Edit Studio is a fork of [OpenChatCut](https://github.com/0xsline/OpenChatCut) by 0xsline and its contributors, who made the editor that this one starts from. CineTech Digital added the server, the web editor with accounts and the handheld version. Commands, folders and the MCP server keep the name `openchatcut`, so existing projects and agents go on working.

CTD Edit Studio is not affiliated with OpenChatCut or with the commercial ChatCut.

## License

CTD Edit Studio is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE), like OpenChatCut. If you change it and let other people use your version, over a network too, you have to offer them its source code.

Rendering uses [Remotion](https://www.remotion.dev/), which has [its own license](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md): free for individuals, non-profits and companies with up to 3 employees, while larger companies need to buy one. Other components and [fonts](assets/fonts/LICENSES.md) keep their licenses too. The CTD and CineTech Digital names and logos belong to CineTech Digital.
