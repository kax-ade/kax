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
; reason: a held file is a running daemon, and the uninstaller is not the place to kill one.
!macro NSIS_HOOK_PREUNINSTALL
  ClearErrors
  Delete "$INSTDIR\cadre.exe.old*"
  ClearErrors
!macroend
