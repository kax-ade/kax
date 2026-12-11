# Uninstalling KAX

Deleting the app is not enough to remove KAX. Three things outlive it on purpose while the app
is installed, and they should go when you leave:

| left behind | why it outlives the app | removed by |
| --- | --- | --- |
| the background daemon (`kax up`, spawned detached) | so updating the app never kills your running sessions | `kax uninstall` |
| the login auto-start entry, if you enabled one | so the daemon comes back after a reboot | `kax uninstall` |
| `~/.kax`, with this machine's keys in it | the keys decrypt your end-to-end-encrypted archives | `kax uninstall --purge` |
| the relay's records of this machine and your devices | they live on the server, not here | see [below](#what-stays-on-the-relay) |

**Quit the app, then run `kax uninstall`, then delete the app.** The `kax` binary ships inside
the app, so once the app is gone the command is gone with it.

## What `kax uninstall` does

```sh
kax uninstall            # stop the daemon, remove login auto-start; keep ~/.kax
kax uninstall --purge    # ...and delete ~/.kax, after confirmation
kax uninstall --purge --yes   # the same, without asking (scripts)
```

1. **Stops the daemon** that this state directory's `daemon.lock` names, on the port the lock
   records. A daemon answering on that port with a different nonce belongs to some other
   installation. It is reported as "left alone" and not stopped. If the lock's process is still
   alive but not answering, it could be this daemon, hung. That counts as a failure and blocks
   `--purge`, and the message names the lock file to delete if the process turns out not to be
   KAX.
2. **Removes the login auto-start entry** (a LaunchAgent on macOS, a systemd `--user` unit on
   Linux, a Scheduled Task on Windows), but only if the entry was registered for this state
   directory. An entry registered for another `--state-dir` is left alone.
3. **Keeps `~/.kax`** unless you pass `--purge`. With `--purge`, every check and the confirmation
   come **first**, before anything is stopped, so a "no" changes nothing. It lists every key it
   will destroy, naming each by account and relay. It never prints a key itself. Then it asks you
   to type `delete`. `--yes` answers for you. Without a terminal and without `--yes`, it refuses.
   Once confirmed, it revokes each signed-in account's refresh token at that account's own relay
   (the same call `kax logout` makes). It then stops the daemon, waits for the daemon's process
   to exit, and deletes the directory.

`--state-dir <path>` points every step at a state directory other than `~/.kax` (or
`$KAX_CONFIG_DIR`). A purge refuses a symlink, which would delete the link and leave the keys it
points at. It also refuses your home directory or anything containing it. And it refuses any
directory without a marker only KAX writes: `daemon.lock`, `kax.db`, the agent notice
`README.md`, or an account or binding file that parses. So a typo cannot become a recursive delete.

> **Deleting the keys is permanent.** Archives are end-to-end encrypted to them. Once `--purge` has
> run, only another device still signed in to the same account, or a recovery key you saved
> somewhere else, can read those archives. Save one first with `kax account export-recovery-key
> --out <file>` ([how](./state-directory.md#keep-your-own-copy-of-the-recovery-key)).

## Per platform

### macOS

```sh
"/Applications/Kax.app/Contents/MacOS/kax" uninstall --purge
```

Then drag **Kax** from Applications to the Trash. **`[unverified]`** The app's own webview
data is not under `~/.kax`. To remove that too:

```sh
rm -rf ~/Library/Application\ Support/dev.kax.desktop \
       ~/Library/Caches/dev.kax.desktop \
       ~/Library/WebKit/dev.kax.desktop \
       ~/Library/Saved\ Application\ State/dev.kax.desktop.savedState
```

The auto-start entry `kax uninstall` removes is `~/Library/LaunchAgents/dev.kax.daemon.plist`.

### Windows

To remove the shared agent sandbox too, first stop running agents and use **Uninstall sandbox**
in Quick Setup's **Daemon** step, or run `kax sandbox uninstall`. Accept the UAC prompt.
This removes the shared sandbox account and network filters and affects Gear Zero and other apps
using the runtime. App removal and `kax uninstall` leave this shared setup alone. Runtime CA files
in `%ProgramData%\sandbox-runtime` and `%LOCALAPPDATA%\sandbox-runtime` remain.

Uninstall **Kax** from *Settings → Apps*. The uninstaller asks whether to stop the KAX
background daemon and remove its login auto-start, then runs `kax uninstall` for you if you say
yes. The default answer is **No**, which is the right one if you are only reinstalling or upgrading.
The uninstaller never deletes `%USERPROFILE%\.kax`.

It does not ask, and leaves the daemon and its auto-start entry in place, in three cases:
- a silent uninstall (`/S`, as package managers run it);
- a passive one;
- an uninstall run by the app's own updater.

It also does not ask if you installed from the `.msi`. That is built but not published, and it
has no hook. In all four cases, run `kax uninstall` yourself first. To delete the keys as well,
run this before uninstalling:

```powershell
& "$env:LOCALAPPDATA\Kax\kax.exe" uninstall --purge
```

**`[unverified]`** The path above is the default per-user install location. If you installed
somewhere else, use `kax.exe` from that folder. The uninstaller's own *Delete the application
data* checkbox removes the webview data (`%APPDATA%\dev.kax.desktop` and
`%LOCALAPPDATA%\dev.kax.desktop`). The auto-start entry is the Scheduled Task
`\KAX\kax-daemon`.

### Linux

**`[unverified]`** From a `.deb` or `.rpm` install, the binary is on your `PATH`:

```sh
kax uninstall --purge
sudo apt remove kax      # or: sudo dnf remove kax
```

From the `.AppImage`, the binary is inside the image. Mount it, run it from there, and then
delete the image:

```sh
./Kax_*.AppImage --appimage-mount &   # prints the mount point, e.g. /tmp/.mount_GearCaXXXX
/tmp/.mount_GearCaXXXX/usr/bin/kax uninstall --purge
kill %1 && rm Kax_*.AppImage
```

The webview data is under `~/.local/share/dev.kax.desktop` and `~/.cache/dev.kax.desktop`.
The auto-start entry is `~/.config/systemd/user/kax-daemon.service`.

## What stays on the relay

Two kinds of records remain on the relay after an uninstall. Neither holds session content,
because that never reaches the relay in the clear:

- **This machine's record**: its id, its display name, its public key and its workspace
  membership. The relay has no route to delete a machine yet. Ask the relay's operator to
  remove it. Until then it shows as offline in the workspace's machine list.
- **A device record per account you signed in with**: its public key and certificate. `kax
  uninstall --purge` revokes the account's refresh token, so the device can no longer obtain a
  session, but the record itself stays. The relay can revoke a device (`DELETE
  /auth/devices/{id}`, authenticated as the account that owns it). Neither the app nor the CLI
  offers that yet, so ask the operator here as well.

If the relay is the hosted one, the operator is the KAX team, and the tester feedback channel is
where to ask.
