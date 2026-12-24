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
      # A lost registry key must not prevent repairing an intact installation.
      # Neither a generic Electron runtime nor win-unpacked has all four markers.
      ${IfNot} ${FileExists} "$mgRoot\${APP_EXECUTABLE_FILENAME}"
      ${OrIfNot} ${FileExists} "$mgRoot\${UNINSTALL_FILENAME}"
      ${OrIfNot} ${FileExists} "$mgRoot\resources\app.asar"
      ${OrIfNot} ${FileExists} "$mgRoot\resources\app-core\server.mjs"
        !insertmacro mgPayload mgCheckCollision
      ${EndIf}
    ${EndIf}
!macroend

!macro mgCheckCollision name
  IfFileExists "$mgRoot\${name}" mgAbort
!macroend

# A folder named like a DLL is not a DLL. Never move a junction or a
# mismatched entry into a stage that is going to be recursively removed.
!macro mgCheckEntry name
  StrCpy $2 "$mgRoot\${name}"
  System::Call 'kernel32::GetFileAttributesW(w r2)i.r3 ?e'
  Pop $4
  ${If} $3 == -1
    # Only ERROR_FILE_NOT_FOUND is an acceptable missing entry.
    StrCmp $4 2 0 mgAbort
  ${Else}
    IntOp $3 $3 & 0x410 ; FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY
    !if "${name}" == "locales"
      StrCmp $3 16 0 mgAbort
    !else if "${name}" == "resources"
      StrCmp $3 16 0 mgAbort
    !else
      StrCmp $3 0 0 mgAbort
    !endif
  ${EndIf}
!macroend

# Do not discard data from older or manually relocated workspaces inside the
# program tree. Require the user to move these folders out before proceeding.
!macro mgProtectData name
  IfFileExists "$mgRoot\resources\${name}" mgDataConflict
  IfFileExists "$mgRoot\resources\app-core\${name}" mgDataConflict
  IfFileExists "$mgRoot\locales\${name}" mgDataConflict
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

# Retry transient scanner/file locks on both commit and discard. Never sweep
# other stages: an interrupted rollback may hold the only copy of a file.
!macro mgCleanStage label
  StrCpy $1 5
  ${label}:
    ClearErrors
    RMDir /r "$mgStage"
    IfFileExists "$mgStage" 0 ${label}Done
    IntOp $1 $1 - 1
    ${If} $1 > 0
      Sleep 400
      Goto ${label}
    ${EndIf}
    DetailPrint "Program files still in use: $mgStage"
    MessageBox MB_OK|MB_ICONEXCLAMATION "Program files are busy. Remove this temporary folder after closing MorphoGem: $mgStage" /SD IDOK
  ${label}Done:
!macroend

!macro mgTransaction
  StrCpy $mgRoot $INSTDIR
  SetOutPath "$TEMP"
  !ifdef BUILD_UNINSTALLER
    # initMultiUser accepts /D even during uninstall. Never let it redirect
    # customRemoveFiles to an unrelated Electron installation.
    ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    StrCmp $0 "" mgAbort
    StrCmp $0 $mgRoot 0 mgAbort
  !else
    !insertmacro mgCheckLocation
    # installSection normally creates this via SetOutPath. Ensure it exists
    # before checking children so first install cannot hit ERROR_PATH_NOT_FOUND.
    ClearErrors
    CreateDirectory "$mgRoot"
    IfErrors mgAbort
  !endif
  !insertmacro mgPayload mgCheckEntry
  !insertmacro mgProtectData Projects
  !insertmacro mgProtectData Exports
  !insertmacro mgProtectData Mods
  !insertmacro mgProtectData userdata
  !insertmacro mgProtectData local
  !insertmacro mgProtectData Recovery
  # Exclusive creation on the same volume. Never reuse or clean a stale backup.
  System::Call 'kernel32::GetCurrentProcessId()i.r0'
  System::Call 'kernel32::GetTickCount()i.r1'
  StrCpy $mgStage "$mgRoot\.morphogem-stage-$0-$1"
  StrCpy $2 $mgStage
  System::Call 'kernel32::CreateDirectoryW(w r2, p 0)i.r0'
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
  # Extraction can take long enough for the user to reopen the old client.
  # Recheck before the first move; don't touch its files while it is running.
  mgCheckBeforeSwap:
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
    ${nsProcess::Unload}
    ${If} $0 == 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close MorphoGem completely, then retry." /SD IDCANCEL IDRETRY mgCheckBeforeSwap
      Goto mgDiscard
    ${EndIf}
  Push ""
  !insertmacro mgPayload mgBackup
  !ifndef BUILD_UNINSTALLER
    Push ""
    !insertmacro mgPayload mgPublish
    !insertmacro mgForget mgCommitNew
  !endif
  !insertmacro mgForget mgCommitOld
  !insertmacro mgCleanStage mgCleanCommitted
  !ifdef BUILD_UNINSTALLER
    # Non-recursive: any user file, even an empty workspace, keeps the root.
    RMDir "$mgRoot"
  !endif
  Goto mgDone

  !ifndef BUILD_UNINSTALLER
    !insertmacro mgUndo mgUnpublish "$mgRoot" "$mgStage\new"
  !endif
  !insertmacro mgUndo mgRollback "$mgStage\old" "$mgRoot"
  ${If} $mgFailed != 0
    MessageBox MB_OK|MB_ICONSTOP "Restore incomplete. Previous files are retained in $mgStage\old" /SD IDOK
    Goto mgAbort
  ${EndIf}
  Goto mgDiscard
  mgDataConflict:
    MessageBox MB_OK|MB_ICONSTOP "Move workspace data out of resources or locales before continuing. No files were changed." /SD IDOK
    SetErrorLevel 2
    Abort
  mgDiscard:
    SetOutPath "$TEMP"
    !insertmacro mgCleanStage mgCleanDiscarded
  mgAbort:
    StrCpy $INSTDIR $mgRoot
    MessageBox MB_OK|MB_ICONSTOP "Cannot replace program files. Check free space, permissions and open files, then retry." /SD IDOK
    SetErrorLevel 2
    Abort
  mgDone:
    ClearErrors
!macroend
