# Release the desktop app

Download the newest version for Windows, Mac and Linux from the Releases page, without a warning that the developer is unknown, and with updates.

**Plan only. Nothing of it is built yet.** Number 23 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- GitHub builds all four installers ([desktop.yml](../../.github/workflows/desktop.yml)). The last ones are from before the recording.
- Nothing is published on the Releases page yet.
- Signing for the Mac is prepared, but there is no certificate. For Windows nothing is set up.

## First version

1. A new version number and installers with everything that is in `main`.
2. Recording tried in the apps for Windows and Mac.
3. A release with notes, which the app then offers as an update.
4. Signing for Mac and Windows.

## Later

- Packages for Linux stores and for Steam.

## Done when

- Somebody installs it on each system from the Releases page and updates it once from the app.

## To know before starting

- Signing costs money: an Apple developer account, and a certificate for Windows. Without them the warnings stay.
