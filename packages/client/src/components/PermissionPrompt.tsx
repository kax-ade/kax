export function PermissionPrompt({
  requestId,
  tool,
  onDecide,
  resolution,
}: {
  requestId: string;
  tool: string;
  onDecide: (requestId: string, decision: "allow" | "deny") => void;
  resolution?: { name: string; decision: "allow" | "deny" };
}) {
  return (
    <div
      className="m-2 flex items-center gap-2 rounded-md px-3 py-2 text-sm"
      style={{
        backgroundColor: "color-mix(in srgb, var(--color-warn) 12%, transparent)",
        border: "1px solid color-mix(in srgb, var(--color-warn) 35%, var(--border))",
      }}
    >
      <span>Permission requested: {tool}</span>
      <span className="ml-auto flex gap-2">
        {resolution ? (
          <span className="text-muted-foreground">
            {resolution.decision === "allow" ? "✓ Approved" : "✗ Denied"} by {resolution.name}
          </span>
        ) : (
          <>
            <button className="rounded-md bg-primary px-3 py-1 text-primary-foreground hover:opacity-90" onClick={() => onDecide(requestId, "allow")}>Allow</button>
            <button className="rounded-md border border-border px-3 py-1 hover:bg-accent" onClick={() => onDecide(requestId, "deny")}>Deny</button>
          </>
        )}
      </span>
    </div>
  );
}
