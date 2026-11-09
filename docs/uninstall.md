# Uninstalling CADRE

Deleting the app is not enough to remove CADRE. Three things outlive it on purpose while the app
is installed, and they should go when you leave:

| left behind | why it outlives the app | removed by |
| --- | --- | --- |
| the background daemon (`cadre up`, spawned detached) | so updating the app never kills your running sessions | `cadre uninstall` |
| the login auto-start entry, if you enabled one | so the daemon comes back after a reboot | `cadre uninstall` |
| `~/.cadre`, with this machine's keys in it | the keys decrypt your end-to-end-encrypted archives | `cadre uninstall --purge` |
| the relay's records of this machine and your devices | they live on the server, not here | see [below](#what-stays-on-the-relay) |

**Quit the app, then run `cadre uninstall`, then delete the app.** The `cadre` binary ships inside
the app, so once the app is gone the command is gone with it.

## What `cadre uninstall` does

```sh
cadre uninstall            # stop the daemon, remove login auto-start; keep ~/.cadre
cadre uninstall --purge    # ...and delete ~/.cadre, after confirmation
cadre uninstall --purge --yes   # the same, without asking (scripts)
```

1. **Stops the daemon** that this state directory's `daemon.lock` names, on the port the lock
   records. A daemon answering on that port with a different nonce belongs to some other
   installation. It is reported as "left alone" and not stopped. If the lock's process is still
   alive but not answering, it could be this daemon, hung. That counts as a failure and blocks
   `--purge`, and the message names the lock file to delete if the process turns out not to be
   CADRE.
2. **Removes the login auto-start entry** (a LaunchAgent on macOS, a systemd `--user` unit on
   Linux, a Scheduled Task on Windows), but only if the entry was registered for this state
   directory. An entry registered for another `--state-dir` is left alone.
3. **Keeps `~/.cadre`** unless you pass `--purge`. With `--purge`, every check and the confirmation
   come **first**, before anything is stopped, so a "no" changes nothing. It lists every key it
   will destroy, naming each by account and relay. It never prints a key itself. Then it asks you
   to type `delete`. `--yes` answers for you. Without a terminal and without `--yes`, it refuses.
   Once confirmed, it revokes each signed-in account's refresh token at that account's own relay
   (the same call `cadre logout` makes). It then stops the daemon, waits for the daemon's process
   to exit, and deletes the directory.

`--state-dir <path>` points every step at a state directory other than `~/.cadre` (or
`$CADRE_CONFIG_DIR`). A purge refuses a symlink, which would delete the link and leave the keys it
points at. It also refuses your home directory or anything containing it. And it refuses any
directory without a marker only CADRE writes: `daemon.lock`, `cadre.db`, the agent notice
`README.md`, or an account or binding file that parses. So a typo cannot become a recursive delete.

> **Deleting the keys is permanent.** Archives are end-to-end encrypted to them. Once `--purge` has
> run, only another device still signed in to the same account, or a recovery key you saved
> somewhere else, can read those archives. Save one first with `cadre account export-recovery-key
> --out <file>` ([how](./state-directory.md#keep-your-own-copy-of-the-recovery-key)).

## Per platform

### macOS

```sh
"/Applications/Gear Cadre.app/Contents/MacOS/cadre" uninstall --purge
```

Then drag **Gear Cadre** from Applications to the Trash. **`[unverified]`** The app's own webview
data is not under `~/.cadre`. To remove that too:

```sh
rm -rf ~/Library/Application\ Support/dev.cadre.desktop \
       ~/Library/Caches/dev.cadre.desktop \
       ~/Library/WebKit/dev.cadre.desktop \
       ~/Library/Saved\ Application\ State/dev.cadre.desktop.savedState
```

The auto-start entry `cadre uninstall` removes is `~/Library/LaunchAgents/dev.cadre.daemon.plist`.

### Windows

To remove the shared agent sandbox too, first stop running agents and use **Uninstall sandbox**
in Quick Setup's **Daemon** step, or run `cadre sandbox uninstall`. Accept the UAC prompt.
This removes the shared sandbox account and network filters and affects Gear Zero and other apps
using the runtime. App removal and `cadre uninstall` leave this shared setup alone. Runtime CA files
in `%ProgramData%\sandbox-runtime` and `%LOCALAPPDATA%\sandbox-runtime` remain.

Uninstall **Gear Cadre** from *Settings → Apps*. The uninstaller asks whether to stop the CADRE
background daemon and remove its login auto-start, then runs `cadre uninstall` for you if you say
yes. The default answer is **No**, which is the right one if you are only reinstalling or upgrading.
The uninstaller never deletes `%USERPROFILE%\.cadre`.

It does not ask, and leaves the daemon and its auto-start entry in place, in three cases:
- a silent uninstall (`/S`, as package managers run it);
- a passive one;
- an uninstall run by the app's own updater.

It also does not ask if you installed from the `.msi`. That is built but not published, and it
has no hook. In all four cases, run `cadre uninstall` yourself first. To delete the keys as well,
run this before uninstalling:

```powershell
& "$env:LOCALAPPDATA\Gear Cadre\cadre.exe" uninstall --purge
```

**`[unverified]`** The path above is the default per-user install location. If you installed
somewhere else, use `cadre.exe` from that folder. The uninstaller's own *Delete the application
data* checkbox removes the webview data (`%APPDATA%\dev.cadre.desktop` and
`%LOCALAPPDATA%\dev.cadre.desktop`). The auto-start entry is the Scheduled Task
`\CADRE\cadre-daemon`.

### Linux

**`[unverified]`** From a `.deb` or `.rpm` install, the binary is on your `PATH`:

```sh
cadre uninstall --purge
sudo apt remove gear-cadre      # or: sudo dnf remove gear-cadre
```

From the `.AppImage`, the binary is inside the image. Mount it, run it from there, and then
delete the image:

```sh
./Gear.Cadre_*.AppImage --appimage-mount &   # prints the mount point, e.g. /tmp/.mount_GearCaXXXX
/tmp/.mount_GearCaXXXX/usr/bin/cadre uninstall --purge
kill %1 && rm Gear.Cadre_*.AppImage
```

The webview data is under `~/.local/share/dev.cadre.desktop` and `~/.cache/dev.cadre.desktop`.
The auto-start entry is `~/.config/systemd/user/cadre-daemon.service`.

## What stays on the relay

Two kinds of records remain on the relay after an uninstall. Neither holds session content,
because that never reaches the relay in the clear:

- **This machine's record**: its id, its display name, its public key and its workspace
  membership. The relay has no route to delete a machine yet. Ask the relay's operator to
  remove it. Until then it shows as offline in the workspace's machine list.
- **A device record per account you signed in with**: its public key and certificate. `cadre
  uninstall --purge` revokes the account's refresh token, so the device can no longer obtain a
  session, but the record itself stays. The relay can revoke a device (`DELETE
  /auth/devices/{id}`, authenticated as the account that owns it). Neither the app nor the CLI
  offers that yet, so ask the operator here as well.

If the relay is the hosted one, the operator is the CADRE team, and the tester feedback channel is
where to ask.
