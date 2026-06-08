export function PermissionPrompt({
  requestId,
  tool,
  onDecide,
}: {
  requestId: string;
  tool: string;
  onDecide: (requestId: string, decision: "allow" | "deny") => void;
}) {
  return (
    <div className="permission-prompt">
      <span>Permission requested: {tool}</span>
      <button onClick={() => onDecide(requestId, "allow")}>Allow</button>
      <button onClick={() => onDecide(requestId, "deny")}>Deny</button>
    </div>
  );
}
