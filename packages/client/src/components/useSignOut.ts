import { useController, useSessionState } from "../react/context.js";

/**
 * Sign out of one joined server: what the desktop's server corner does, as a hook so the phone's
 * drawer does exactly the same thing rather than its own approximation of it.
 *
 * `removeServer` used to be a purely local forget; since issue #203 SF it also revokes the account's
 * refresh token on the relay and flags the machine's record, while **keeping** the device keypair -
 * archive grants are sealed to it - this machine's binding, and any running sessions. The row and its
 * pins still leave this client's list, which is the part the user sees.
 */
export function useSignOut(): (serverId: string) => Promise<void> {
  const controller = useController();
  const removeServer = useSessionState((s) => s.removeServer);
  return async (serverId: string) => {
    await controller.disconnectContext(serverId);
    removeServer(serverId);
    /*
      And the offline cache for this membership, which would otherwise outlive it: a snapshot holds
      the roster, every project path and every session name. Unlike the device keypair - kept on
      purpose, since archive grants are sealed to it - this is a copy of data the relay hands over
      again on the next sign-in, so there is nothing to preserve by keeping it.

      After `removeServer`, so a failed clear cannot leave the row on screen.
    */
    await controller.forgetRelayCache?.(serverId);
  };
}
