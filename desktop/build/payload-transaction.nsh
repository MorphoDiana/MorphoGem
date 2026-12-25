# The stock installSection calls CHECK_APP_RUNNING after including installUtil
# and installer, before uninstallOldVersion. Do not run legacy uninstallers:
# they delete arbitrary root files by extension. Keep builder registry/link hooks.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !macroundef uninstallOldVersion
    !macroundef installApplicationFiles
    !include "builder-hooks.nsh"
  !endif
  StrCpy $mgRoot $INSTDIR
  !insertmacro mgTrimPath $mgRoot
  !insertmacro mgCheckProcesses mgWait mgCancel
  Goto mgReady
  mgCancel:
    SetErrorLevel 2
    Quit
  mgReady:
!macroend

!macro mgTrimPath value
  ${Do}
    StrLen $2 ${value}
    ${If} $2 <= 3
      ${ExitDo}
    ${EndIf}
    StrCpy $2 ${value} 1 -1
    ${If} $2 != "\"
      ${ExitDo}
    ${EndIf}
    StrCpy ${value} ${value} -1
  ${Loop}
!macroend

# Keep paths out of the command. Match only the packaged stdio invocation.
# Classify the entire snapshot before stopping workers. Pin each process handle
# and reject PIDs created after the snapshot started (possible PID reuse).
!macro mgCheckProcesses label cancel
  ${label}:
    StrCpy $2 $mgRoot
    System::Call 'kernel32::SetEnvironmentVariableW(w "MG_INSTALL_ROOT", w r2)i.r3'
    StrCmp $3 0 ${label}Fallback
    System::Call 'kernel32::GetCurrentProcessId()i.r4'
    System::Call 'kernel32::SetEnvironmentVariableW(w "MG_INSTALLER_PID", w r4)i.r3'
    StrCpy $0 1
    StrCmp $3 0 ${label}Cleanup
    nsExec::ExecToStack /TIMEOUT=15000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -Command " \
      $$ProgressPreference = 'SilentlyContinue'; \
      $$ErrorActionPreference = 'Stop'; \
      $$selfPid = [int]$$env:MG_INSTALLER_PID; \
      $$root = [IO.Path]::GetFullPath($$env:MG_INSTALL_ROOT).TrimEnd('\') + '\'; \
      $$exe = $$root + 'MorphoGem.exe'; \
      $$uninst = $$root + 'Uninstall MorphoGem.exe'; \
      $$cmd = '^\s*\x22?' + [regex]::Escape($$exe) + '\x22?\s+\x22?' + [regex]::Escape($$root + 'resources\app-core\') + 'tripo_mcp[\\/]server\.mjs\x22?\s*$$'; \
      $$clock = [Diagnostics.Stopwatch]::StartNew(); \
      $$tries = 32; \
      $$release = $$null; \
      $$killed = [Collections.Generic.HashSet[int]]::new(); \
      while ($$true) { \
        $$before = [DateTime]::UtcNow; \
        $$rows = @(Get-CimInstance Win32_Process -Property Name,ExecutablePath,CommandLine,ProcessId); \
        if (!$$rows.Count) { throw 'No process information' }; \
        $$gui = $$false; \
        $$workers = @(); \
        foreach ($$row in $$rows) { \
          if ($$row.ProcessId -eq $$PID -or $$row.ProcessId -eq $$selfPid) { continue }; \
          $$path = $$row.ExecutablePath; \
          if (!$$path) { \
            if ($$row.Name -eq 'MorphoGem.exe') { $$gui = $$true; break }; \
            continue \
          }; \
          if ($$path -ne $$exe -and $$path -ne $$uninst -and \
              !$$path.StartsWith($$root + 'resources\', [StringComparison]::OrdinalIgnoreCase) -and \
              !$$path.StartsWith($$root + 'locales\', [StringComparison]::OrdinalIgnoreCase)) { continue }; \
          $$line = $$row.CommandLine; \
          if ($$path -ne $$exe -or !$$line -or $$line -match '--type=' -or $$line -notmatch $$cmd) { \
            $$gui = $$true; break \
          }; \
          $$workers += $$row.ProcessId \
        }; \
        if ($$gui) { \
          if ($$tries-- -le 0 -or $$clock.ElapsedMilliseconds -ge 8000) { [Console]::Write('GUI_RUNNING'); break }; \
          Start-Sleep -Milliseconds 250; continue \
        }; \
        if (!$$workers.Count) { [Console]::Write('OK'); break }; \
        if (!$$release) { $$release = [Diagnostics.Stopwatch]::StartNew() }; \
        foreach ($$id in $$workers) { \
          if ($$release.ElapsedMilliseconds -ge 2500) { break }; \
          if ($$killed.Contains($$id)) { continue }; \
          $$proc = $$null; \
          try { \
            $$proc = [Diagnostics.Process]::GetProcessById($$id); \
            $$null = $$proc.Handle; \
            if ($$proc.StartTime.ToUniversalTime() -le $$before -and $$release.ElapsedMilliseconds -lt 2500) { \
              $$proc.Kill(); $$null = $$killed.Add($$id) \
            } \
          } catch { } finally { if ($$proc) { $$proc.Dispose() } } \
        }; \
        if ($$release.ElapsedMilliseconds -ge 2500) { [Console]::Write('MCP_LOCKED'); break }; \
        Start-Sleep -Milliseconds 100 \
      }"`
    Pop $0
    Pop $1
  ${label}Cleanup:
    System::Call 'kernel32::SetEnvironmentVariableW(w "MG_INSTALLER_PID", p 0)'
    System::Call 'kernel32::SetEnvironmentVariableW(w "MG_INSTALL_ROOT", p 0)'
    StrCmp $0 0 0 ${label}Fallback
    StrCmp $1 "OK" ${label}Ready
    StrCmp $1 "GUI_RUNNING" ${label}Gui
    StrCmp $1 "MCP_LOCKED" 0 ${label}Fallback
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "A background tripo_mcp server is still using MorphoGem. Close or reconnect your MCP client, then retry." /SD IDCANCEL IDRETRY ${label}
    Goto ${cancel}
  ${label}Fallback:
    StrCpy $1 32
    ${label}Poll:
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
      ${nsProcess::Unload}
      # 603 = process not found. Treat lookup errors as busy.
      StrCmp $0 603 ${label}Ready
      IntCmp $1 0 ${label}Gui
      Sleep 250
      IntOp $1 $1 - 1
      Goto ${label}Poll
  ${label}Gui:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close MorphoGem before continuing." /SD IDCANCEL IDRETRY ${label}
    Goto ${cancel}
  ${label}Ready:
!macroend

# Check the final directory (including silent /D and elevated inner instances).
!macro mgCheckLocation
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    !insertmacro mgTrimPath $0
    !insertmacro mgTrimPath $1
    ${If} $0 != ""
    ${AndIf} $0 != $mgRoot
      MessageBox MB_OK|MB_ICONSTOP "Upgrade in the original folder to keep your data accessible: $0" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
    ${If} $1 != ""
    ${AndIf} $1 != $mgRoot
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
Var mgFailItem

!macro mgRename name from to
  StrCpy $1 12
  ${Do}
    StrCpy $mgFailItem "${name}"
    ClearErrors
    Rename "${from}\${name}" "${to}\${name}"
    ${IfNot} ${Errors}
      ${ExitDo}
    ${EndIf}
    ${If} $1 == 0
      # Testing the error flag clears it. Restore it for the journal guard.
      SetErrors
      ${ExitDo}
    ${EndIf}
    IntOp $1 $1 - 1
    Sleep 250
  ${Loop}
!macroend

!macro mgBackup name
  ${If} ${FileExists} "$mgRoot\${name}"
    !insertmacro mgRename "${name}" "$mgRoot" "$mgStage\old"
    IfErrors mgRollback
    Push "${name}"
  ${EndIf}
!macroend

!macro mgPublish name
  !insertmacro mgRename "${name}" "$mgStage\new" "$mgRoot"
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
  StrCpy $1 8
  ${label}:
    ClearErrors
    RMDir /r "$mgStage"
    IfFileExists "$mgStage" 0 ${label}Done
    IntOp $1 $1 - 1
    ${If} $1 > 0
      Sleep 300
      Goto ${label}
    ${EndIf}
    DetailPrint "Program files still in use: $mgStage"
    MessageBox MB_OK|MB_ICONEXCLAMATION "Program files are busy. Remove this temporary folder after closing MorphoGem: $mgStage" /SD IDOK
  ${label}Done:
!macroend

!macro mgTransaction
  StrCpy $mgRoot $INSTDIR
  !insertmacro mgTrimPath $mgRoot
  StrCpy $mgFailItem ""
  SetOutPath "$TEMP"
  !ifdef BUILD_UNINSTALLER
    # initMultiUser accepts /D even during uninstall. Never let it redirect
    # customRemoveFiles to an unrelated Electron installation.
    ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    !insertmacro mgTrimPath $0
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
    SetOutPath "$TEMP"
    !insertmacro mgPayload mgRequire
    IfFileExists "$mgStage\new\resources\app.asar" 0 mgDiscard
    IfFileExists "$mgStage\new\resources\app-core\server.mjs" 0 mgDiscard
  !endif
  # Extraction can take long enough for the user to reopen the old client.
  # Recheck before the first move; don't touch its files while it is running.
  !insertmacro mgCheckProcesses mgCheckBeforeSwap mgDiscard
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
    ${If} $mgFailItem != ""
      StrCpy $mgFailItem " Failed item: $mgFailItem."
    ${EndIf}
    MessageBox MB_OK|MB_ICONSTOP "Cannot replace program files.$mgFailItem Check free space, permissions and open files, then retry." /SD IDOK
    SetErrorLevel 2
    Abort
  mgDone:
    !ifndef BUILD_UNINSTALLER
      SetOutPath "$mgRoot"
    !endif
    ClearErrors
!macroend
