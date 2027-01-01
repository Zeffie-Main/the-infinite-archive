!include "nsProcess.nsh"

# Default NSIS handling kills a running app in silent mode and offers OK/Cancel
# otherwise. A running installed app must instead refuse the install: it holds
# the installed runtime open, so replacing it would be unsafe.
!macro customCheckAppRunning
  !insertmacro nsProcess::FindProcess "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
    ${if} ${Silent}
      # A silent run has no dialog to acknowledge; leave the reason in $TEMP for
      # the caller and fail with a distinct exit code.
      FileOpen $9 "$TEMP\The Infinite Archive-install-refused.txt" w
      FileWrite $9 "The Infinite Archive is running. Close it and run the installer again.$\r$\n"
      FileClose $9
      SetErrorLevel 2
      Quit
    ${else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "The Infinite Archive is running. Close it and run the installer again."
      Quit
    ${endif}
  ${endif}
!macroend

!ifndef BUILD_UNINSTALLER
!include "StrFunc.nsh"
${StrLoc}

Var StartMenuCheckbox
Var DesktopCheckbox
Var StartMenuChoice
Var DesktopChoice

Function .onVerifyInstDir
  # Uninstall removes the install directory recursively, so keep it separate from app data.
  Push $0
  Push $1
  Push $2
  # NSIS GetFullPathName returns nothing for a missing folder, which blocked every first install.
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR\.", i ${NSIS_MAX_STRLEN}, w .r0, p 0)'
  System::Call 'kernel32::GetFullPathNameW(w "$LOCALAPPDATA\The Infinite Archive\.", i ${NSIS_MAX_STRLEN}, w .r1, p 0)'
  StrCpy $2 $0 1 -1
  ${If} $2 != "\"
    StrCpy $0 "$0\"
  ${EndIf}
  StrCpy $1 "$1\"

  # StrLoc compares without case and the final backslash marks a path boundary.
  ${StrLoc} $2 $0 $1 ">"
  ${If} $2 != "0"
    ${StrLoc} $2 $1 $0 ">"
  ${EndIf}
  ClearErrors
  ${If} $2 == "0"
    SetErrors
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
  ${If} ${Errors}
    Abort
  ${EndIf}
FunctionEnd

!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  # Keep the assisted installer per-user in silent mode too.
  StrCpy $hasPerMachineInstallation "0"
  !insertmacro setInstallModePerUser
!macroend

!macro customPageAfterChangeDir
  Page custom ShortcutsPage ShortcutsLeave
  !define MUI_FINISHPAGE_RUN_TEXT "Launch The Infinite Archive"

  Function ShortcutsPage
    !insertmacro MUI_HEADER_TEXT "Shortcuts" "Choose which shortcuts Setup creates."
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ${NSD_CreateCheckbox} 0u 0u 100% 12u "Create a Start menu shortcut"
    Pop $StartMenuCheckbox
    ${NSD_CreateCheckbox} 0u 20u 100% 12u "Create a desktop shortcut"
    Pop $DesktopCheckbox
    ${If} $StartMenuChoice == ""
      StrCpy $StartMenuChoice ${BST_CHECKED}
      StrCpy $DesktopChoice ${BST_CHECKED}
    ${EndIf}
    ${NSD_SetState} $StartMenuCheckbox $StartMenuChoice
    ${NSD_SetState} $DesktopCheckbox $DesktopChoice
    nsDialogs::Show
  FunctionEnd

  Function ShortcutsLeave
    ${NSD_GetState} $StartMenuCheckbox $StartMenuChoice
    ${NSD_GetState} $DesktopCheckbox $DesktopChoice
  FunctionEnd
!macroend

!macro customInstall
  ${IfNot} ${Silent}
    # A checked choice recreates a missing shortcut even when upgrading.
    StrCpy $keepShortcuts "false"
    ${If} $StartMenuChoice == ${BST_UNCHECKED}
      Delete "$newStartMenuLink"
      # The finish page's default launch target was the shortcut.
      StrCpy $launchLink "$appExe"
    ${ElseIf} $StartMenuChoice == ${BST_CHECKED}
    ${AndIfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro addStartMenuLink $keepShortcuts
    ${EndIf}
    ${If} $DesktopChoice == ${BST_UNCHECKED}
      Delete "$newDesktopLink"
    ${ElseIf} $DesktopChoice == ${BST_CHECKED}
    ${AndIfNot} ${FileExists} "$newDesktopLink"
      !insertmacro addDesktopLink $keepShortcuts
    ${EndIf}
    # Prepare the card database now so the first app start opens straight into the app.
    Push $0
    Push $1
    Push $2
    Push $3
    SetDetailsPrint textonly
    DetailPrint "Preparing the card database. This takes about a minute."
    # ExecWait would otherwise overwrite that sentence with "Execute: <command line>".
    SetDetailsPrint none
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $1 $0 1004
    System::Call 'user32::GetWindowLongW(p $1, i -16) i .r3'
    Push $3
    IntOp $3 $3 | 0x08
    System::Call 'user32::SetWindowLongW(p $1, i -16, i $3) i'
    SendMessage $1 0x40A 1 30
    ClearErrors
    # A failed preparation never fails the install; the app sets itself up at first start.
    ExecWait '"$appExe" --prepare' $2
    ClearErrors
    SendMessage $1 0x40A 0 0
    Pop $3
    System::Call 'user32::SetWindowLongW(p $1, i -16, i $3) i'
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
!endif

# The assisted uninstaller asks once in un.onInit, before its welcome page.
# Uninstalling keeps the app data outside $INSTDIR unless explicitly requested.
!ifdef BUILD_UNINSTALLER
Var RemoveMyData

!macro customUnInit
  StrCpy $RemoveMyData "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/S" $R1
  ${If} ${Errors}
    # A visible uninstall has no /S; keep the data unless the user chooses Yes.
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also remove my data? Your collection, decks, backups inside %LOCALAPPDATA%\The Infinite Archive and your settings stay unless you choose Yes. Choose No to keep them." IDNO +2
    StrCpy $RemoveMyData "1"
  ${Else}
    ClearErrors
    ${GetOptions} $R0 "/REMOVEDATA" $R1
    ${IfNot} ${Errors}
      StrCpy $RemoveMyData "1"
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ${If} $RemoveMyData == "1"
  ${AndIfNot} ${isUpdated}
    # Read the variable the app itself uses for its default root, so the
    # scripted check can isolate it; fall back to the shell folder when unset.
    ReadEnvStr $R2 "LOCALAPPDATA"
    ${If} $R2 == ""
      StrCpy $R2 "$LOCALAPPDATA"
    ${EndIf}
    # Only the app's own data root; never a backup folder outside it.
    RMDir /r "$R2\The Infinite Archive"
  ${EndIf}
!macroend
!endif
