!include "LogicLib.nsh"

; Run after installing application files and before NSIS can launch the app.
!macro customInstall
  Push $0
  SetShellVarContext current
  DetailPrint "A atualizar a base de dados do Nexus AI..."
  StrCpy $0 1
  ClearErrors
  ExecWait '"$INSTDIR\resources\backend\notetaker-backend.exe" --migrate --data-dir "$APPDATA\Nexus AI" --template "$INSTDIR\resources\backend-template\notetaker.sqlite3"' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    Pop $0
    MessageBox MB_OK|MB_ICONSTOP "Nao foi possivel atualizar a base de dados do Nexus AI. Fecha a aplicacao e tenta instalar novamente.$\r$\n$\r$\nConsulta os detalhes em:$\r$\n$APPDATA\Nexus AI\diagnostics\database-migration.log" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  DetailPrint "Base de dados atualizada."
  Pop $0
!macroend
