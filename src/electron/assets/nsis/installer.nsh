!include "WinMessages.nsh"
!include "WordFunc.nsh"

!macro customInstall
  ReadRegStr $0 HKCU "Environment" "Path"
  StrCmp $0 "" 0 loreloom_append_path
  StrCpy $1 "$INSTDIR\bin"
  Goto loreloom_write_path
  loreloom_append_path:
  ${WordAdd} "$0" ";" "+$INSTDIR\bin" $1
  loreloom_write_path:
  WriteRegExpandStr HKCU "Environment" "Path" "$1"
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro customUnInstall
  ReadRegStr $0 HKCU "Environment" "Path"
  StrCmp $0 "" loreloom_skip_path_cleanup
  ${WordAdd} "$0" ";" "-$INSTDIR\bin" $1
  WriteRegExpandStr HKCU "Environment" "Path" "$1"
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  loreloom_skip_path_cleanup:
!macroend
