# What the Windows installer does beside electron-builder's own steps (it finds this file by its name).
#
# Version 1.1.0 cannot be updated without this. It carries the whole ElevenLabs library, whose files have paths longer
# than the 260 characters its uninstaller can move, so the installer of the next version stopped at "Failed to
# uninstall old application files", with the app open or closed. Once those folders are gone, the rest goes as usual.
# Later versions carry only a small part of the library (package.json build.files), and INST-02 looks at their paths.

!include "getProcessInfo.nsh"
Var pid # both for _CHECK_APP_RUNNING: electron-builder leaves them out when customCheckAppRunning is there

!macro removeLongPaths
  Push $R0
  ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R0 != ""
    StrCpy $R0 "$R0\resources\app\node_modules\@elevenlabs\elevenlabs-js"
    ${if} ${FileExists} "$R0\serialization\*.*"
      # \\?\ lifts the limit; NSIS's own RMDir has it too.
      nsExec::Exec `"$SYSDIR\cmd.exe" /D /C rd /s /q "\\?\$R0"`
      Pop $R0
    ${endIf}
  ${endIf}
  Pop $R0
!macroend

# Runs once the person has agreed to close the app, just before the old version is uninstalled.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro removeLongPaths
  !endif
!macroend

# Installed for all users, the installer starts itself again as administrator, and that one skips the check above.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Section "-long paths of 1.1.0"
      ${if} ${UAC_IsInnerInstance}
        !insertmacro removeLongPaths
      ${endIf}
    SectionEnd
  !endif
!macroend
