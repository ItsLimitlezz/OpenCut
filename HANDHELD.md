# OpenChatCut on a handheld

The handheld editor is part of the desktop app. It opens full screen in a layout
made for a 7 inch screen, a controller and touch. This guide covers how to start
it on a ROG Ally (Windows) and a Steam Deck (SteamOS).

[中文说明](#中文说明)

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

1. Run the OpenChatCut installer. It adds **OpenChatCut Handheld** to the Start
   menu next to the normal shortcut.
2. Open **OpenChatCut Handheld** from the Start menu once to check that it works.
3. Set the Ally's control mode to **Gamepad** while you edit. In Desktop mode the
   sticks and buttons act as a mouse and keyboard, so the app never sees a controller.

### Add it to Armoury Crate

1. In the Start menu, right-click **OpenChatCut Handheld** and choose
   **Open file location**.
2. In Armoury Crate SE, open the game library, choose **Manage Library** and add
   the shortcut from that folder.
3. Start it from the library and check that it opens full screen.

Menu names differ between Armoury Crate versions. If yours only accepts a program
file, it starts the normal editor, because it leaves out `--handheld`. In that case
add the app to Steam instead: choose **Add a Non-Steam Game**, select
`OpenChatCut.exe`, and enter `--handheld` under **Properties → Launch Options**.

An update restarts the app through the normal shortcut. Close it and open
**OpenChatCut Handheld** again.

## Steam Deck (SteamOS)

1. Hold the power button and choose **Switch to Desktop**.
2. Download the Linux AppImage and move it to a folder where it can stay, such as
   `~/Applications`.
3. Rename it to `OpenChatCut.AppImage`, without a version number. Updates keep a name
   without a version. With a version in the name, every update renames the file and
   the Steam entry stops working.
4. Right-click the file, open **Properties → Permissions** and allow it to run as a
   program.
5. In Steam, choose **Games → Add a Non-Steam Game to My Library → Browse**, show all
   files and select `OpenChatCut.AppImage`.
6. Open the new entry's **Properties**, name it `OpenChatCut` and enter this under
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
**OpenChatCut Handheld**.

## Not yet tested on hardware

The launch flag, full screen, the switch from a running editor and the 1280 pixel
layout width were checked with the app on a Linux desktop. These still need a real
device:

- the Windows installer and its shortcut, and adding it to Armoury Crate
- the AppImage in Gaming Mode, and the values Steam sets there
- full screen on both devices, sleep and resume

## 中文说明

- **启动方式**：使用 `--handheld` 参数启动，或在 Steam Deck 上由 Steam 启动，应用会全屏进入掌机界面。
- **ROG Ally**：安装后从开始菜单打开 **OpenChatCut Handheld**，并把控制模式设为「手柄」。要加入 Armoury Crate，
  请在开始菜单右键该快捷方式打开文件位置，再到游戏库的「管理游戏库」中添加这个快捷方式。如果只能选择程序文件，
  请改用 Steam 添加 `OpenChatCut.exe`，并把启动选项设为 `--handheld`。
- **Steam Deck**：在桌面模式下载 AppImage，改名为不带版本号的 `OpenChatCut.AppImage`（否则更新后 Steam 条目会失效），
  允许作为程序运行，再添加为非 Steam 游戏，启动选项填 `--handheld`，控制器布局选择「手柄」。
- **尚未在真机上验证**：Windows 安装包与快捷方式、Armoury Crate、Gaming Mode、两台设备上的全屏以及睡眠唤醒。
