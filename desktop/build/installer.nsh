# Shared by upgrades and standalone uninstall. Only these Electron payloads
# belong to us. Never enumerate the install root or stage user data.
!macro mgPayload action
  !insertmacro ${action} "${APP_EXECUTABLE_FILENAME}"
  !insertmacro ${action} "${UNINSTALL_FILENAME}"
  !insertmacro ${action} "LICENSE.electron.txt"
  !insertmacro ${action} "LICENSES.chromium.html"
  !insertmacro ${action} "chrome_100_percent.pak"
  !insertmacro ${action} "chrome_200_percent.pak"
  !insertmacro ${action} "d3dcompiler_47.dll"
  !insertmacro ${action} "dxcompiler.dll"
  !insertmacro ${action} "dxil.dll"
  !insertmacro ${action} "ffmpeg.dll"
  !insertmacro ${action} "icudtl.dat"
  !insertmacro ${action} "libEGL.dll"
  !insertmacro ${action} "libGLESv2.dll"
  !insertmacro ${action} "resources.pak"
  !insertmacro ${action} "snapshot_blob.bin"
  !insertmacro ${action} "v8_context_snapshot.bin"
  !insertmacro ${action} "vk_swiftshader.dll"
  !insertmacro ${action} "vk_swiftshader_icd.json"
  !insertmacro ${action} "vulkan-1.dll"
  !insertmacro ${action} "locales"
  !insertmacro ${action} "resources"
!macroend

!include "${BUILD_RESOURCES_DIR}\payload-transaction.nsh"

!macro customInstall
  CreateDirectory "$INSTDIR\Projects"
  CreateDirectory "$INSTDIR\Exports"
  CreateDirectory "$INSTDIR\Mods"
  CreateDirectory "$INSTDIR\userdata"
!macroend

!macro customRemoveFiles
  !insertmacro mgTransaction
!macroend
