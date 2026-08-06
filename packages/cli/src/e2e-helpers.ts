/**
 * Shared setup for the relay end-to-end tests. Not part of the package entry points
 * (see tsup.config.ts), so it is typechecked but never bundled.
 *
 * Machine invites were retired in favour of workspace auth keys, so enrolling a
 * machine now means: create a workspace, mint an auth key in it, then call
 * runEnrollMachine with that key.
 */
export async function mintMachineAuthKey(
  relayUrl: string,
  userToken: string,
  options: { workspaceName?: string; keyName?: string } = {},
): Promise<string> {
  const headers = { "content-type": "application/json", authorization: `Bearer ${userToken}` };
  const workspace = await fetch(`${relayUrl}/workspaces`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: options.workspaceName ?? "e2e" }),
  });
  if (!workspace.ok) throw new Error(`workspace create failed (${workspace.status}): ${await workspace.text()}`);
  const { workspaceId } = await workspace.json() as { workspaceId: string };

  const key = await fetch(`${relayUrl}/workspaces/${workspaceId}/auth-keys`, {
    method: "POST",
    headers,
    // maxUses 0 is unlimited, so one key covers repeated enrolments in a suite.
    body: JSON.stringify({ name: options.keyName ?? "e2e-box", role: "admin", maxUses: 0 }),
  });
  if (!key.ok) throw new Error(`auth-key create failed (${key.status}): ${await key.text()}`);
  const { authKey } = await key.json() as { authKey: string };
  return authKey;
}
