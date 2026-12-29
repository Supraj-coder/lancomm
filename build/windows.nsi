Unicode true
!include MUI2.nsh
!include LogicLib.nsh
Name "LANComm"
OutFile "${OUT}"
; An administrator installs for the whole computer and opens the firewall; anyone else
; installs for themselves, and Windows asks about the firewall on first run.
RequestExecutionLevel highest
SetCompressor /SOLID lzma
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LANComm"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open LANComm"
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
    StrCpy $INSTDIR "$PROGRAMFILES64\LANComm"
  ${Else}
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\LANComm"
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro WHO
FunctionEnd

; Through Explorer, so the app does not keep the installer's administrator rights.
Function OpenApp
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\LANComm.exe"'
FunctionEnd

Section
  nsExec::Exec 'taskkill /IM LANComm.exe /F'
  Pop $0
  Sleep 800
  SetOutPath "$INSTDIR"
  File /r "${SRC}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\LANComm.lnk" "$INSTDIR\LANComm.exe"
  CreateShortcut "$DESKTOP\LANComm.lnk" "$INSTDIR\LANComm.exe"
  WriteRegStr SHCTX "${KEY}" "DisplayName" "LANComm"
  WriteRegStr SHCTX "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${KEY}" "DisplayIcon" "$INSTDIR\LANComm.exe"
  WriteRegStr SHCTX "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  ${If} $Admin == 1
    nsExec::Exec 'netsh advfirewall firewall delete rule name="LANComm"'
    Pop $0
    nsExec::Exec 'netsh advfirewall firewall add rule name="LANComm" dir=in action=allow program="$INSTDIR\LANComm.exe" remoteip=localsubnet profile=any enable=yes'
    Pop $0
  ${EndIf}
SectionEnd

Section Uninstall
  nsExec::Exec 'taskkill /IM LANComm.exe /F'
  Pop $0
  Sleep 800
  ${If} $Admin == 1
    nsExec::Exec 'netsh advfirewall firewall delete rule name="LANComm"'
    Pop $0
  ${EndIf}
  Delete "$SMPROGRAMS\LANComm.lnk"
  Delete "$DESKTOP\LANComm.lnk"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.*"
  RMDir "$INSTDIR"
  DeleteRegKey SHCTX "${KEY}"
SectionEnd
