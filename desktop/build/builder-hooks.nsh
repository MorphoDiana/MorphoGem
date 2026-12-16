# Included at CHECK_APP_RUNNING expansion, after builder defined both macros.
# Keep the legacy function referenced for -WX but never execute it.
!macro uninstallOldVersion ROOT_KEY
  GetFunctionAddress $0 uninstallOldVersion
  StrCpy $R0 0
  ClearErrors
!macroend

!macro installApplicationFiles
  !insertmacro mgTransaction
  !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
!macroend
