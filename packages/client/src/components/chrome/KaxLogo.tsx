export const BRAND_NAME = "Kax";
export const LOCKUP_ASPECT = 3.35;

/** The split K from app-icon.svg and custom outlined KAX lettering. */
export function KaxLogo({ height = 20, className }: { height?: number; className?: string }) {
  return (
    <svg
      className={className ? `kax-logo ${className}` : "kax-logo"}
      width={height * LOCKUP_ASPECT}
      height={height}
      viewBox="0 0 335 100"
      role="img"
      aria-label={BRAND_NAME}
    >
      <svg className="kax-logo-mark" width="100" height="100" viewBox="8 4 92 92">
        <path d="M14 20Q14 12 22 12H35V35L14 60Z M41 60L56 43L94 88H65Z" />
        <path className="kax-logo-accent" d="M14 72L65 12H92L27 88H14Z" />
      </svg>
      <path d="M119 17H136V44L158 17H179L152 48L181 83H159L136 54V83H119Z" />
      <path fillRule="evenodd" d="M185 83L210 17H230L255 83H236L232 70H208L204 83ZM213 56H227L220 34Z" />
      <path d="M260 17H281L294 37L307 17H327L305 49L328 83H307L293 61L279 83H259L282 49Z" />
    </svg>
  );
}
