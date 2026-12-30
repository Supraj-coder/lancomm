Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include Win\COM.nsh
!include Win\Propkey.nsh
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

; Windows shows an app's notifications only when its Start menu shortcut carries its id.
!macro AppId LNK
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '("${LNK}",2)'
      ${IUnknown::QueryInterface} $0 '("${IID_IPropertyStore}",.r2)'
      ${If} $2 P<> 0
        System::Call 'OLE32::CoTaskMemAlloc(i 260)p.r5'
        System::Call 'KERNEL32::lstrcpyW(p r5,w "${ID}")'
        System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r3'
        System::Call '*${SYSSTRUCT_PROPVARIANT}(${VT_LPWSTR},,p r5)p.r4'
        ${IPropertyStore::SetValue} $2 '($3,$4)'
        ${IPropertyStore::Commit} $2 ""
        System::Call 'OLE32::PropVariantClear(p r4)'
        System::Free $4
        System::Free $3
        ${IUnknown::Release} $2 ""
        ${IPersistFile::Save} $1 '("${LNK}",1)'
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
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
  !insertmacro AppId "$SMPROGRAMS\${NAME}.lnk"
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
    Pop $0
!endif
    nsExec::Exec 'netsh advfirewall firewall add rule name="${NAME}" dir=in action=allow program="$INSTDIR\${NAME}.exe" remoteip=localsubnet profile=any enable=yes'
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
