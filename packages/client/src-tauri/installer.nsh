; Make room for a new `cadre.exe` while the old daemon is still running.
;
; Referenced from `tauri.conf.json` as `bundle.windows.nsis.installerHooks`. `paths.rs` has a drift
; guard asserting that reference still exists, because a hook the config has stopped naming is
; silently inert and the failure it prevents only shows up on an end user's machine.
;
; # Why this is needed at all
;
; The app bundles `cadre` as a sidecar, so every installer lays down `$INSTDIR\cadre.exe`. That
; binary is also the daemon, which `cadre daemon start` spawns *detached*: it outlives the app by
; design, and it is still running while this installer executes. Windows refuses to overwrite a
; running executable, so without this hook the install fails partway through with
; "Access is denied" — the same os error 5 the repo already documents for `cargo build`.
;
; # Why renaming works
;
; Windows forbids *overwriting* or *deleting* a running image but permits *renaming* it: the file is
; held by handle, not by path. Measured on Windows 11 (2026-08-29): rename of a running exe
; succeeds, the process keeps running, a new file can be written into the freed name immediately,
; and the renamed file becomes deletable once the process exits.
;
; So the old daemon keeps serving from `cadre.exe.old` until the user restarts it — which the app
; asks them to do, with a count of the sessions it would kill, at the skew banner. Stopping it here
; would destroy that work without asking.
;
; See docs/superpowers/specs/2026-08-29-client-auto-update-design.md section 3.

!macro NSIS_HOOK_PREINSTALL
  ; Sweep leftovers first. A `.old` from an earlier cycle is deletable exactly when its daemon has
  ; exited, which is the common case by the time a second update arrives. Wildcard, so a numbered
  ; fallback below is swept too. Errors are expected and ignored: a `.old` that is still held is
  ; still doing its job.
  ClearErrors
  Delete "$INSTDIR\cadre.exe.old*"
  ClearErrors

  IfFileExists "$INSTDIR\cadre.exe" 0 cadre_swap_done

    ; First choice. Succeeds whether or not a daemon is running.
    ClearErrors
    Rename "$INSTDIR\cadre.exe" "$INSTDIR\cadre.exe.old"
    IfErrors 0 cadre_swap_done

    ; Only reachable when `cadre.exe.old` itself is still held — i.e. a daemon from a previous
    ; update is *still* running and was never restarted. One fallback is enough: a state directory
    ; permits a single daemon at a time (`daemon.lock`), so at most one old image can be alive.
    ClearErrors
    Rename "$INSTDIR\cadre.exe" "$INSTDIR\cadre.exe.old2"
    IfErrors 0 cadre_swap_done

    ; Deliberately not aborting. If both renames failed, something other than our own daemon is
    ; holding the file and this hook has no better guess than the bundler does; letting the install
    ; proceed surfaces NSIS's own file error, which names the path, instead of replacing it with a
    ; vaguer one of ours.
    DetailPrint "cadre.exe could not be moved aside; the install may fail to replace it"

  cadre_swap_done:
!macroend

; Put it back if the install did not.
;
; The pre-install hook moves the only `cadre.exe` aside before the bundler writes its replacement.
; If that write does not happen — a bundler change that stops shipping the sidecar, a file operation
; that failed without aborting — the directory is left with no `cadre.exe` at all, and both the app
; and every future `cadre` command are broken by an update that appeared to succeed. The old binary
; is right there under `.old`, so restoring it costs one rename and turns a broken install into a
; stale one, which the app already detects and explains.
;
; Raised by an independent review. Not a full rollback: an installer that aborts outright never
; reaches this hook, and that case still needs a reinstall — which is what `resolve_native_cli`
; already tells the user, naming the missing binary.
!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$INSTDIR\cadre.exe" cadre_restore_done 0
    IfFileExists "$INSTDIR\cadre.exe.old" 0 cadre_restore_done
      DetailPrint "the new cadre.exe was not installed; restoring the previous one"
      ClearErrors
      Rename "$INSTDIR\cadre.exe.old" "$INSTDIR\cadre.exe"
      ClearErrors
  cadre_restore_done:
!macroend

; Uninstall removes the app; a daemon still running from a renamed image would leave a file behind
; that nothing ever sweeps, because the sweep above only runs on *install*. Best-effort for the same
; reason: a held file is a running daemon.
;
; # Then, if the user says so, `cadre uninstall` (#750)
;
; Removing the app otherwise leaves the detached daemon running and its login auto-start entry
; registered to a binary that is about to be deleted. `cadre uninstall` stops the one and removes
; the other; without `--purge` it never touches `~/.cadre`, so the user's keys survive.
;
; **Asked, not assumed**, because this hook cannot tell a real uninstall from an upgrade. Tauri's
; updater passes `/UPDATE` and never runs this uninstaller, but a *manual* upgrade through the
; installer's "uninstall before installing" page runs it with no flag at all — and stopping the
; daemon there would kill every running session, which is exactly what the pre-install hook above
; goes out of its way not to do. So: skipped under `/UPDATE` and in passive mode (both are
; upgrades), and otherwise a question whose silent-mode default (`/SD IDNO`) is to leave
; everything running.
!macro NSIS_HOOK_PREUNINSTALL
  ; LogicLib is what the `${If}`/`${AndIf}`/`${EndIf}` below are, and it is not safe to assume the
  ; template has included it by the time this macro is expanded. Including it here is idempotent
  ; (`!ifndef LOGICLIB`).
  !include LogicLib.nsh
  ClearErrors
  Delete "$INSTDIR\cadre.exe.old*"
  ClearErrors

  ${If} $UpdateMode <> 1
  ${AndIf} $PassiveMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\cadre.exe"
    ; MB_DEFBUTTON2: Enter means No. A user clicking through a manual upgrade must not stop
    ; sessions or lose login auto-start by accident.
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also stop the CADRE background daemon and remove its login auto-start?$\r$\n$\r$\nRunning agent sessions will stop. Choose No if you are reinstalling or upgrading.$\r$\n$\r$\nYour keys in %USERPROFILE%\.cadre are kept either way; run $\"cadre uninstall --purge$\" first to delete them." /SD IDNO IDNO cadre_uninstall_done
      ; `$0` belongs to the template's section; this block borrows it and gives it back.
      Push $0
      nsExec::ExecToLog '"$INSTDIR\cadre.exe" uninstall'
      Pop $0
      DetailPrint "cadre uninstall exited with $0"
      Pop $0
      ; The sweep at the top failed for a `.old` image whose daemon was still running; that daemon
      ; has just been stopped, so try again.
      ClearErrors
      Delete "$INSTDIR\cadre.exe.old*"
      ClearErrors
  ${EndIf}
  cadre_uninstall_done:
!macroend
