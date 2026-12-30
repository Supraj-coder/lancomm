Unicode true
!include MUI2.nsh
!include LogicLib.nsh
Name "${NAME}"
OutFile "${OUT}"
; An administrator installs for the whole computer and opens the firewall; anyone else
; installs for themselves, and Windows asks about the firewall on first run.
RequestExecutionLevel highest
SetCompressor /SOLID lzma
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NAME}"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open ${NAME}"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenApp
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Var Admin

!macro WHO
  SetRegView 64
  UserInfo::GetAccountType
  Pop $0
  ${If} $0 == "Admin"
    StrCpy $Admin 1
    SetShellVarContext all
  ${Else}
    StrCpy $Admin 0
    SetShellVarContext current
  ${EndIf}
!macroend

Function .onInit
  !insertmacro WHO
  ${If} $Admin == 1
    StrCpy $INSTDIR "$PROGRAMFILES64\${NAME}"
  ${Else}
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${NAME}"
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro WHO
FunctionEnd

; Through Explorer, so the app does not keep the installer's administrator rights.
Function OpenApp
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\${NAME}.exe"'
FunctionEnd

Section
  nsExec::Exec 'taskkill /IM ${NAME}.exe /F'
  Pop $0
!ifdef LINK
  nsExec::Exec 'taskkill /IM ${LINK} /F'
  Pop $0
!endif
  Sleep 800
  SetOutPath "$INSTDIR"
  File /r "${SRC}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${NAME}.exe"
  CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\${NAME}.exe"
  WriteRegStr SHCTX "${KEY}" "DisplayName" "${NAME}"
  WriteRegStr SHCTX "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${KEY}" "DisplayIcon" "$INSTDIR\${NAME}.exe"
  WriteRegStr SHCTX "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  ${If} $Admin == 1
    nsExec::Exec 'netsh advfirewall firewall delete rule name="${NAME}"'
    Pop $0
!ifdef LINK
    ; It carries everything, inside Tailscale's encryption. Open, it finds a direct path more often.
    nsExec::Exec 'netsh advfirewall firewall add rule name="${NAME}" dir=in action=allow protocol=udp program="$INSTDIR\resources\${LINK}" profile=any enable=yes'
!else
    nsExec::Exec 'netsh advfirewall firewall add rule name="${NAME}" dir=in action=allow program="$INSTDIR\${NAME}.exe" remoteip=localsubnet profile=any enable=yes'
!endif
    Pop $0
  ${EndIf}
SectionEnd

Section Uninstall
  nsExec::Exec 'taskkill /IM ${NAME}.exe /F'
  Pop $0
!ifdef LINK
  nsExec::Exec 'taskkill /IM ${LINK} /F'
  Pop $0
!endif
  Sleep 800
  ${If} $Admin == 1
    nsExec::Exec 'netsh advfirewall firewall delete rule name="${NAME}"'
    Pop $0
  ${EndIf}
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.*"
  RMDir "$INSTDIR"
  DeleteRegKey SHCTX "${KEY}"
SectionEnd
