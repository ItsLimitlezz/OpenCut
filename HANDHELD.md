# CTD Edit Studio on a handheld

The handheld editor is the same editor in a layout made for a 7 inch screen. You can
do everything in it with a controller alone or with touch alone, and it opens the same
projects as the desktop layout.

- Start it: [Handheld mode](#when-the-app-opens-in-handheld-mode) ·
  [ROG Ally](#rog-ally-windows) · [Steam Deck](#steam-deck-steamos) ·
  [Browser](#in-a-browser) · [Your own server](#connect-to-a-server)
- Use it: [Your first video](#your-first-video) · [Controller](#controller) ·
  [Touch](#touch) · [Panels](#panels) · [Agent](#agent)
- Know before you start: [Limits](#limits) ·
  [This device or a server](#this-device-or-a-server) ·
  [Not yet tested on hardware](#not-yet-tested-on-hardware)
- [中文说明](#中文说明)

## When the app opens in handheld mode

- It was started with `--handheld`. The Windows shortcut and the Linux menu
  action below do this for you.
- It was started by Steam on a Steam Deck, or from Steam's controller interface.

If the desktop editor is already open, starting it again in one of these ways
switches that window over and reloads the open project. The switch is skipped while the
project is still saving, so try again after a moment.

The layout is always 1280 pixels wide, at any Windows scaling (100%, 125% or 150%)
and on the Deck. A size set under Settings → Interface scale still applies on top. Set it
to 100% if the handheld layout looks too large.

## ROG Ally (Windows)

1. Run the CTD Edit Studio installer. It adds **CTD Edit Studio Handheld** to the Start
   menu next to the normal shortcut.
2. Open **CTD Edit Studio Handheld** from the Start menu once to check that it works.
3. Set the Ally's control mode to **Gamepad** while you edit. In Desktop mode the
   sticks and buttons act as a mouse and keyboard, so the app never sees a controller.

### Add it to Armoury Crate

1. In the Start menu, right-click **CTD Edit Studio Handheld** and choose
   **Open file location**.
2. In Armoury Crate SE, open the game library, choose **Manage Library** and add
   the shortcut from that folder.
3. Start it from the library and check that it opens full screen.

Menu names differ between Armoury Crate versions. If yours only accepts a program
file, it starts the normal editor, because it leaves out `--handheld`. In that case
add the app to Steam instead: choose **Add a Non-Steam Game**, select
`CTD Edit Studio.exe`, and enter `--handheld` under **Properties → Launch Options**.

An update restarts the app through the normal shortcut. Close it and open
**CTD Edit Studio Handheld** again.

## Steam Deck (SteamOS)

1. Hold the power button and choose **Switch to Desktop**.
2. Download the Linux AppImage and move it to a folder where it can stay, such as
   `~/Applications`.
3. Rename it to `CTD Edit Studio.AppImage`, without a version number. Updates keep a name
   without a version. With a version in the name, every update renames the file and
   the Steam entry stops working.
4. Right-click the file, open **Properties → Permissions** and allow it to run as a
   program.
5. In Steam, choose **Games → Add a Non-Steam Game to My Library → Browse**, show all
   files and select `CTD Edit Studio.AppImage`.
6. Open the new entry's **Properties**, name it `CTD Edit Studio` and enter this under
   **Launch Options**:

   ```
   --handheld
   ```

7. Return to Gaming Mode and start it from **Library → Non-Steam**.
8. In the entry's controller settings, choose a **Gamepad** layout. A mouse and
   keyboard layout hides the controller from the app.

To open the normal editor from Steam on a Deck, for example with a monitor
attached, use these launch options instead:

```
env -u SteamDeck -u SteamGamepadUI %command%
```

If your desktop has a menu entry for the AppImage, right-click it to find
**CTD Edit Studio Handheld**.

## In a browser

Add `?ui=handheld` to the editor's address, for example
`http://localhost:5199/?ui=handheld`. A touch device whose screen is at most 864 pixels
high opens in this layout by itself. That includes phones: hold them sideways, an upright
one shows only the project list and asks you to turn it.

To change layout later, use the gamepad button in the desktop editor's top bar. It
appears once the page has seen a touch screen or a controller. **Menu → Switch to
desktop layout** goes back. The page reloads and the choice is remembered on this device.

A browser reports a controller only after you press one of its buttons.

## Connect to a server

The app can also edit the projects on [your own server](docker/WEB.md), in full screen and
without a browser. This is the easiest way to it from a handheld: there is no certificate to
install, and a controller is enough. Set up the server first, and open the link for your
password on a computer, where you can copy it.

1. Choose **Connect to a server** above the project list. In an open project, choose the
   house in the top bar first.
2. Enter the address of the server, such as `192.168.1.20` or `nas.tail1234.ts.net`. The app
   remembers it.
3. If the server made its own certificate, the app shows a fingerprint. Compare it with
   [what the server prints](docker/WEB.md#in-the-desktop-app) and choose
   **Trust this server** only if both are the same. The app asks this once.
4. Log in. With a controller, press **A** on a field to get a keyboard. **Menu** goes on to the
   next field, and logs you in after the last one. You stay logged in on this device.

**Back to the app** returns to the projects on the device. It is in the menu of the editor,
in the account menu of the project list and on the login page. If the server stops
answering while a page loads, the app comes back by itself and offers **Retry**.

Exports and other downloads go to the **Downloads** folder of the device. Projects on the
server and projects on the device stay apart.

## Your first video

1. On the project list, choose **New Project**.
2. Open **Media**, choose **Browse files**, open a folder and select your videos. Then
   choose **Import and add to timeline**. For a video from a web page, press **Link** instead
   and paste its address.
3. Move the playhead to where you want to cut: with the left stick or, on touch, by
   dragging the timeline. **LB** and **RB**, or the frame buttons, move it by one frame.
4. Press **Y** or tap **Split**.
5. Select a clip, then **Trim start** or **Trim end**. Move the edge one frame at a time.
   The preview shows the new first or last frame of the clip. Apply it.
6. Open **Captions** to correct a line. Selecting its text opens the on-screen keyboard.
7. A mistake is undone with **Undo** in the top bar or in the quick menu (**View**).
8. Choose **Export**, pick a resolution and start. The finished file is listed there.

## Controller

The hint bar at the bottom shows what the buttons do right now. It stays when you use touch, so that nothing moves under your finger.

| Button | Editor | Open panel or menu |
| --- | --- | --- |
| D-pad | Move the highlight | Move the highlight |
| A | Select | Select |
| B | Back | Close |
| X | Play or pause | Play or pause |
| Y | Split at the playhead | |
| LB / RB | Back / forward one frame (hold to repeat) | Previous / next panel |
| LT / RT | Shuttle backward / forward; press further to go faster | Same |
| Left stick ↔ | Scrub the playhead | Same |
| Right stick ↔ | Zoom the timeline | |
| Right stick ↕ | Scroll the tracks | Scroll the panel |
| R3 (press the right stick) | Clip menu or context menu of the highlighted item | Context menu |
| View | Quick menu: undo, copy, duplicate, ripple delete and more | Same |
| Menu | All actions, with search | Same |

On a slider, left and right on the D-pad change the value. **A** moves on to what is beside it:
the exact value, then the keyframe buttons. In **Transcript**, choose **Edit** and press **A** on a
word to cut it out of the video, or to bring it back.

While you trim, and while the on-screen keyboard is open, the buttons change:

| Button | Trimming | On-screen keyboard |
| --- | --- | --- |
| D-pad | | Move between keys |
| A | Apply | Type the key |
| B | Cancel | Close the keyboard |
| X | Play or pause | Backspace |
| Y | | Space |
| LB / RB | Edge one frame left / right | Text cursor left / right |
| L3 | | Upper case |
| View | | Letters, symbols and other layouts |
| Menu | | Enter |
| Right stick | Zoom and scroll the timeline | |

Playback pauses if the controller disconnects or another window comes to the front.

### Change the buttons

1. Open **Menu → Controller buttons**.
2. Choose an action. The row shows **Press a button…**.
3. Press the button you want. The action that used it gets the old button in exchange.

**Left-handed layout** swaps the two sticks. **Reset to default buttons** undoes every
change. The choices are saved on this device, not in the project.

## Touch

| Gesture | What it does |
| --- | --- |
| Drag the timeline | Scrub. Let go while moving and it rolls on |
| Pinch the timeline | Zoom |
| Drag with two fingers up or down | Scroll the tracks |
| Tap a clip | Select it |
| Tap an edge of the selected clip | Trim in steps: **−1**, **+1**, **Ripple**, cancel, done |
| Drag an edge of the selected clip | Trim directly |
| Tap a text field | Open the on-screen keyboard |

The bar below the preview has buttons for everything else: play, step, split, trim,
delete, the clip menu and zoom.

## Panels

The top bar opens Media, Transcript, Captions, Library, Properties, Mix, Agent and Export.
The timeline stays usable under most of them. **Full timeline** shows all tracks at once.
**Menu** lists every action of the editor, including the ones that have no button here:
rename the project, save a version, settings, language, and quit in the desktop app.

## Record

Open **Media** and choose **Record**. Pick any of **Screen**, **Camera** and **Microphone**, then
**Start recording**. A small bar at the top pauses, finishes or discards. The recording goes to
where the playhead was.

- To record a game, choose the whole screen, then switch to the game. Come back to the editor to
  finish. The game and the recording share the processor, so close what you don't need.
- In the desktop app, a window shows your screens and windows, and the controller moves in it.
  The Steam Deck and other Linux systems with Wayland show their own.
- In a browser on a phone or tablet, only the camera and the microphone can be recorded.

## Agent

Write what you want in **Agent** and send it. By default the agent applies its changes
directly, and undo takes them back. To review each change first, open **Agent → More
tools → Settings** and choose **Ask Mode**. The agent then waits with a card you can
apply or reject. The setting belongs to the project.

An agent needs an API key or a connected agent, as on the desktop.

## Limits

- **Some files still need the system picker.** Subtitle files, project packages
  (`.ccproj`), JSON files and whole folders open the picker of Windows or SteamOS. It
  does not listen to the controller, so use touch or the trackpad there. In a project on
  your own server this is also how videos get in.
- **Large files outside the media panel.** Importing has no size limit. A file chosen in
  another place, such as a reference for a generation, can be at most 512 MB. Import a
  larger one in **Media** first.
- **Typing Chinese, Korean and Thai.** The on-screen keyboard cannot write these. When
  the app runs in one of these languages, a tap on a text field opens the keyboard of
  the system instead. With a controller alone you can only type what the built-in
  layouts offer.
- **Transcripts.** Files from the in-app browser are not transcribed on import. Start it
  in **Transcript**.
- **Stepping backward** is slower than forward in video with few key frames, such as
  phone and screen recordings, because the decoder starts at the previous key frame.
- **Long or 4K projects.** If the picture stutters, set **Preview quality** to
  **Smooth**. It plays a lightweight copy. The export always uses the original.

## This device or a server

**On the device.** Use the desktop app. Projects and media stay on the device, the file
browser opens your folders without any setup, and it works offline except for online
AI services. This is the setup the handheld layout is made for.

**From your own server.** CTD Edit Studio can also run on another computer that you and the
people you invite log in to. [The web editor on your own server](docker/WEB.md) explains
how to set it up. Then [connect to it](#connect-to-a-server) in the app. Without the app, open
`https://192.168.1.20/?ui=handheld` in a browser, with the address of your server. In both:

- **Media → Upload media** opens the file picker of the system. While a file uploads you see
  its progress and can cancel it, and you can go on editing. After a lost connection it
  goes on by itself.
- Without a connection you can keep editing. A note says so, and your changes are saved
  when the server is back.
- One window edits a project at a time. In a window that only watches, a note above the
  timeline offers **Take over**.
- Exports are made on the server, also when the browser is closed. They wait under
  **Menu → Export History**, where you download them. **Export** offers all that the
  desktop app has, also single motion graphics and a draft for JianYing or CapCut as a ZIP.
- The agent and the settings appear only for administrators. Somebody who may only view a
  project gets no editing buttons.
- **Menu → Log out** saves first and then logs you out.

**From an editor without a login.** An editor started with `npm run dev` or the
[Docker image](README.md#run-with-docker) answers only on its own machine. An SSH tunnel
reaches it. Run this on the handheld and open `http://localhost:5199/?ui=handheld`:

```
ssh -L 5199:127.0.0.1:5199 you@server
```

Do not publish the port to your network. Here the file browser shows the server's files, in
the folders listed in `AGENT_IMPORT_ROOTS`; videos on the handheld go in through **System
file picker**. An export stops if the connection drops. Choose **Retry** to start it again.

## Not yet tested on hardware

The whole path from import to export was tested in a browser, once with a simulated
controller and once with simulated touch, at the screen sizes of both devices, and the
same for a project on a server. The launch flag, full screen and the switch from a running
editor were checked with the app on a Linux desktop. These still need a real device:

- the built-in controllers, and how Armoury Crate and Steam Input present them
- smooth playback and battery use with the device's graphics chip
- the Windows installer and its shortcut, and adding it to Armoury Crate
- the AppImage in Gaming Mode, and the values Steam sets there
- full screen on both devices, sleep and resume
- in Gaming Mode, the second window that opens for a server, and the picker of the system

## 中文说明

掌机界面和桌面版是同一个编辑器、同一批工程，可以只用手柄或只用触屏完成全部操作。

### 启动

- **启动方式**：使用 `--handheld` 参数启动，或在 Steam Deck 上由 Steam 启动，应用会全屏进入掌机界面。
- **ROG Ally**：安装后从开始菜单打开 **CTD Edit Studio Handheld**，并把控制模式设为「手柄」。要加入 Armoury Crate，
  请在开始菜单右键该快捷方式打开文件位置，再到游戏库的「管理游戏库」中添加这个快捷方式。如果只能选择程序文件，
  请改用 Steam 添加 `CTD Edit Studio.exe`，并把启动选项设为 `--handheld`。
- **Steam Deck**：在桌面模式下载 AppImage，改名为不带版本号的 `CTD Edit Studio.AppImage`（否则更新后 Steam 条目会失效），
  允许作为程序运行，再添加为非 Steam 游戏，启动选项填 `--handheld`，控制器布局选择「手柄」。
- **浏览器**：在地址后加 `?ui=handheld`。高度不超过 864 像素的触屏设备会自动使用掌机界面。在「菜单 → 切换到桌面布局」
  可以切回，桌面版顶栏的手柄按钮可以再切过来。手机请横过来使用，竖屏时只显示工程列表。

### 连接到服务器

在工程列表上方选择「连接到服务器」，输入[自己的服务器](docker/WEB.md)的地址，即可全屏编辑服务器上的工程，无需浏览器。
这是在掌机上使用服务器最简单的方式：无需安装证书，只用手柄即可。请先在电脑上打开邀请链接并设置密码。
如果服务器使用自己的证书，应用会显示指纹：请在服务器上运行 `./docker/web-fingerprint.sh`，内容完全相同时才选择「信任此服务器」。
登录时，在输入框上按 A 会打开屏幕键盘，按 Menu 进入下一项，最后一项填完后即登录。
「返回应用」在编辑器菜单、工程列表的账户菜单和登录页中。下载的文件保存在设备的「下载」文件夹。

### 手柄

| 按键 | 编辑器 | 面板或菜单 | 修剪时 | 屏幕键盘 |
| --- | --- | --- | --- | --- |
| 方向键 | 移动焦点 | 移动焦点 | | 移动 |
| A / B | 选择 / 返回 | 选择 / 关闭 | 应用 / 取消 | 输入 / 关闭键盘 |
| X | 播放/暂停 | 播放/暂停 | 播放/暂停 | 退格 |
| Y | 切分 | | | 空格 |
| LB / RB | 后退 / 前进一帧 | 上一个 / 下一个面板 | 向左 / 向右修剪一帧 | 光标左移 / 右移 |
| LT / RT | 变速播放 | 变速播放 | | |
| 左摇杆 ↔ | 拖动播放头 | 拖动播放头 | | |
| 右摇杆 ↔ / ↕ | 缩放时间线 / 滚动轨道 | ↕ 滚动面板 | 缩放 / 滚动轨道 | |
| L3 / R3 | R3 右键菜单 | R3 右键菜单 | | L3 切换大小写 |
| View / Menu | 快捷菜单 / 所有操作 | 快捷菜单 / 所有操作 | | 切换布局 / 回车 |

在「菜单 → 手柄按键」中先选操作，再按新的按键即可改键；这里也有左手布局和恢复默认。

### 触屏

单指拖动时间线移动播放头，双指捏合缩放，双指上下拖动滚动轨道。点片段选中；点选中片段的边缘可逐帧修剪，
拖动边缘可直接修剪。中文、韩文和泰文界面下，点文本框会打开系统键盘；其他语言使用应用内的屏幕键盘。

### 录制

打开「素材」并选择「录制」，可任意组合屏幕、摄像头与麦克风。录制内容会放到播放头所在的位置。录制游戏时请选择整个屏幕，切换到游戏，结束时再回到编辑器。

### 限制

- 字幕文件、工程包（`.ccproj`）、JSON 和文件夹仍使用系统文件选择器，它不支持手柄，请用触屏或触控板。
- 素材导入不限大小；其他位置选择的文件最大 512 MB，更大的请先导入素材库。
- 内置键盘不能输入中文、韩文和泰文。从应用内文件浏览器导入的素材不会自动转写，请在文字稿面板中开始。
- 关键帧稀疏的视频逐帧后退较慢。播放卡顿时把「预览画质」改为「流畅」，导出仍使用原始素材。

### 本机还是服务器

推荐在掌机上使用桌面应用：素材留在本机，文件浏览器无需设置。

**自己的服务器**：也可以在另一台电脑上运行需要登录的网页编辑器，设置方法见 [docker/WEB.md](docker/WEB.md)。
设置好后在应用中[连接](#连接到服务器)。没有应用时，在浏览器中打开服务器地址并在末尾加上 `?ui=handheld`。

- 「素材 → 上传素材」打开系统文件选择器；上传时可以看到进度、取消上传，也可以继续剪辑，断网后会自动续传。
- 断网时可以继续剪辑，恢复连接后自动保存。同一时间只有一个窗口可以编辑，其他窗口可点提示中的「接手编辑」。
- 导出在服务器上进行，关闭浏览器也会继续；完成后在「菜单 → 导出历史」中下载。
- Agent 和设置只对管理员显示；只能查看工程的人看不到编辑按钮。「菜单 → 退出登录」会先保存再退出。

**没有登录的编辑器**（`npm run dev` 或 Docker 镜像）只接受本机请求，请用 SSH 隧道（命令见上文），不要把端口开放到局域网。
此时文件浏览器显示的是服务器上的文件，需要设置 `AGENT_IMPORT_ROOTS`；导出的文件会下载到掌机浏览器。

### 尚未在真机上验证

实体手柄、Armoury Crate 与 Steam Input、播放流畅度、Windows 安装包与快捷方式、Gaming Mode、全屏以及睡眠唤醒。
