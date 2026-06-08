import { useController, useSessionState } from "../react/context.js";

export function ConnectionBar() {
  const controller = useController();
  const connection = useSessionState((s) => s.connection);
  const error = useSessionState((s) => s.connectionError);
  const url = useSessionState((s) => s.daemonUrl);

  return (
    <div className="connection-bar">
      <span className={`status status-${connection}`}>●</span>
      <span>{url}</span>
      {connection === "connected" ? (
        <button onClick={() => void controller.disconnect()}>Disconnect</button>
      ) : (
        <button onClick={() => void controller.connect()}>Connect</button>
      )}
      {error ? <span className="error">{error}</span> : null}
    </div>
  );
}
