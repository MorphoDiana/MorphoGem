# The stock installSection calls CHECK_APP_RUNNING after including installUtil
# and installer, before uninstallOldVersion. Do not run legacy uninstallers:
# they delete arbitrary root files by extension. Keep builder registry/link hooks.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !macroundef uninstallOldVersion
    !macroundef installApplicationFiles
    !include "builder-hooks.nsh"
  !endif
  # Wait for Electron's before-quit cleanup; never force-kill unsaved work.
  StrCpy $1 20
  mgWait:
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
    ${nsProcess::Unload}
    ${If} $0 == 0
      Sleep 250
      IntOp $1 $1 - 1
      IntCmp $1 0 0 mgWait mgWait
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close MorphoGem before continuing." /SD IDCANCEL IDRETRY mgRetry
      SetErrorLevel 2
      Quit
      mgRetry:
      StrCpy $1 20
      Goto mgWait
    ${EndIf}
!macroend

# Check the final directory (including silent /D and elevated inner instances).
!macro mgCheckLocation
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 != ""
    ${AndIf} $0 != $INSTDIR
      MessageBox MB_OK|MB_ICONSTOP "Upgrade in the original folder to keep your data accessible: $0" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
    ${If} $1 != ""
    ${AndIf} $1 != $INSTDIR
      MessageBox MB_OK|MB_ICONSTOP "Upgrade in the original folder to keep your data accessible: $1" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
    ${If} $0 == ""
    ${AndIf} $1 == ""
      !insertmacro mgPayload mgCheckCollision
    ${EndIf}
!macroend

!macro mgCheckCollision name
  IfFileExists "$mgRoot\${name}" mgAbort
!macroend

!macro mgRequire name
  IfFileExists "$mgStage\new\${name}" 0 mgDiscard
!macroend

Var mgRoot
Var mgStage
Var mgFailed

!macro mgBackup name
  ${If} ${FileExists} "$mgRoot\${name}"
    ClearErrors
    Rename "$mgRoot\${name}" "$mgStage\old\${name}"
    IfErrors mgRollback
    Push "${name}"
  ${EndIf}
!macroend

!macro mgPublish name
  ClearErrors
  Rename "$mgStage\new\${name}" "$mgRoot\${name}"
  IfErrors mgUnpublish
  Push "${name}"
!macroend

# Separate stack journals, delimited by empty strings. Never infer a successful
# move from a missing source (e.g. a missing file or an antivirus quarantine).
!macro mgUndo label from to
  ${label}:
    Pop $0
    StrCmp $0 "" ${label}Done
    ClearErrors
    Rename "${from}\$0" "${to}\$0"
    ${If} ${Errors}
      StrCpy $mgFailed 1
    ${EndIf}
    Goto ${label}
  ${label}Done:
!macroend

!macro mgForget label
  ${label}:
    Pop $0
    StrCmp $0 "" 0 ${label}
!macroend

!macro mgTransaction
  StrCpy $mgRoot $INSTDIR
  SetOutPath "$TEMP"
  !ifndef BUILD_UNINSTALLER
    !insertmacro mgCheckLocation
  !endif
  # Exclusive creation on the same volume. Never reuse or clean a stale backup.
  System::Call 'kernel32::GetCurrentProcessId()i.r0'
  System::Call 'kernel32::GetTickCount()i.r1'
  StrCpy $mgStage "$mgRoot\.morphogem-stage-$0-$1"
  System::Call 'kernel32::CreateDirectoryW(w "$mgStage", p 0)i.r0'
  StrCmp $0 0 mgAbort
  ClearErrors
  CreateDirectory "$mgStage\old"
  IfErrors mgDiscard
  StrCpy $mgFailed 0
  !ifndef BUILD_UNINSTALLER
    # Extraction/cancellation cannot damage the live installation.
    StrCpy $INSTDIR "$mgStage\new"
    SetOutPath "$INSTDIR"
    IfErrors mgDiscard
    !insertmacro extractEmbeddedAppPackage
    File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
    StrCpy $INSTDIR $mgRoot
    SetOutPath "$mgRoot"
    !insertmacro mgPayload mgRequire
    IfFileExists "$mgStage\new\resources\app.asar" 0 mgDiscard
    IfFileExists "$mgStage\new\resources\app-core\server.mjs" 0 mgDiscard
  !endif
  Push ""
  !insertmacro mgPayload mgBackup
  !ifndef BUILD_UNINSTALLER
    Push ""
    !insertmacro mgPayload mgPublish
    !insertmacro mgForget mgCommitNew
  !endif
  !insertmacro mgForget mgCommitOld
  ClearErrors
  RMDir /r "$mgStage"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Old program files are busy. Remove this backup after closing MorphoGem: $mgStage" /SD IDOK
  ${EndIf}
  Goto mgDone

  !ifndef BUILD_UNINSTALLER
    !insertmacro mgUndo mgUnpublish "$mgRoot" "$mgStage\new"
  !endif
  !insertmacro mgUndo mgRollback "$mgStage\old" "$mgRoot"
  ${If} $mgFailed != 0
    MessageBox MB_OK|MB_ICONSTOP "Restore incomplete. Previous files are retained in $mgStage\old" /SD IDOK
    Goto mgAbort
  ${EndIf}
  mgDiscard:
    SetOutPath "$TEMP"
    RMDir /r "$mgStage"
  mgAbort:
    StrCpy $INSTDIR $mgRoot
    MessageBox MB_OK|MB_ICONSTOP "Cannot replace program files. Check free space, permissions and open files, then retry." /SD IDOK
    SetErrorLevel 2
    Abort
  mgDone:
    ClearErrors
!macroend
