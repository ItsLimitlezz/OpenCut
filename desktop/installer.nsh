# Start menu entry that opens the handheld editor. electron-builder owns the normal
# shortcuts and calls these two hooks from its install and uninstall sections.
!define HANDHELD_LINK "$SMPROGRAMS\CTD Edit Studio Handheld.lnk"

!macro customInstall
  # The name before this one. An update does not remove it, because it keeps shortcuts.
  Delete "$SMPROGRAMS\OpenChatCut Handheld.lnk"
  # Written on updates too: an install made before this entry existed has none to keep.
  CreateShortCut "${HANDHELD_LINK}" "$appExe" "--handheld" "$appExe" 0 "" "" "CTD Edit Studio for controller and touch"
  ClearErrors
!macroend

!macro customUnInstall
  # An update runs the old uninstaller first and asks it to keep shortcuts.
  ${ifNot} ${isKeepShortcuts}
    Delete "${HANDHELD_LINK}"
  ${endIf}
!macroend
