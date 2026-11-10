/**
 * The account pages' stylesheet, on the desktop client's design tokens.
 *
 * These pages are the same product's sign-in and account surface as the desktop app's sign-in
 * dialog, and they used to look like another product: an independent literal palette (`#1769aa`
 * blue, `#526070` greys), an Inter-first font stack, outlined 6px inputs, and a 28px bold heading.
 * They now declare the desktop's custom properties and draw the desktop's shapes: a borderless
 * raised panel, filled fields, `--radius` corners, the primary button's darken-on-hover, and the
 * same 2px focus ring.
 *
 * **The values are the default theme's, Quiet Editorial light**, from
 * `packages/client/src/theme/builtins/quiet-editorial.json`, not the client's first-paint literals
 * in `styles.css` (which that package's own tests describe as pre-calibration: its first-paint
 * primary gives white text 4.3:1). `tokens.test.ts` reads the theme file and fails if these drift.
 * Only the light palette: the dark primary measures under 4.5:1 as link text on the dark surface,
 * and these pages have always been light.
 *
 * `packages/web` has no Tailwind, so this is plain CSS. Every colour below is a `var()`; the hex
 * values live only in the `:root` block, which is what the test checks.
 */
export const STYLES = `
  .clerk-button { display: inline-block; padding: 10px 16px; border-radius: var(--radius); background: var(--primary); color: var(--primary-foreground); text-decoration: none; text-align: center; }
  .clerk-button:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; }
  :root {
    --background: #ffffff;
    --foreground: #17171c;
    --card: #f7f7f8;
    --muted-foreground: #70707c;
    --primary: #5b5bd6;
    --primary-foreground: #ffffff;
    --destructive: #c0362c;
    --destructive-foreground: #ffffff;
    --color-ok: #007d4a;
    --color-warn: #936303;
    --radius: 0.7rem;
    /* The two derived tokens, derived the way theme/contrast.ts derives them: an 8% wash of the
       foreground for fields and quiet buttons, and 14% for their hover. */
    --accent: color-mix(in srgb, var(--foreground) 8%, transparent);
    --accent-hover: color-mix(in srgb, var(--foreground) 14%, transparent);
    --divider: color-mix(in srgb, var(--foreground) 10%, transparent);
    --ring: var(--primary);
    --font-display: ui-sans-serif, system-ui, sans-serif;
    --font-body: ui-sans-serif, system-ui, sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, monospace;

    color-scheme: light;
    color: var(--foreground);
    background: var(--card);
    font-family: var(--font-body);
  }
  /* The body is 14px, the desktop's text-sm; the root stays at the browser's 16px so rem-based
     tokens (--radius) measure what they measure in the app. */
  body { margin: 0; font-size: 14px; }
  button, input { font: inherit; color: inherit; }
  .shell { min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; }
  /* The desktop dialog: the window surface, raised by shadow alone, radius-lg. */
  .panel {
    width: min(420px, 100%); box-sizing: border-box; padding: 24px;
    background: var(--background); border-radius: calc(var(--radius) + 4px);
    box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1);
  }
  /* The dialog title: text-lg, semibold. */
  h1, .legal h2, .legal h3 { font-family: var(--font-display); }
  h1 { margin: 0 0 6px; font-size: 18px; line-height: 1.3; font-weight: 600; letter-spacing: -0.01em; }
  p { color: var(--muted-foreground); line-height: 1.5; margin: 0 0 8px; }
  form { display: grid; gap: 12px; margin-top: 16px; }
  /* Label: text-sm, medium, over its field. */
  label { display: grid; gap: 6px; color: var(--foreground); font-size: 14px; font-weight: 500; }
  /* The field is a slot, drawn by its fill: the desktop Input. */
  input {
    width: 100%; height: 36px; box-sizing: border-box; padding: 4px 12px;
    border: 0; border-radius: var(--radius); background: var(--accent); font-weight: 400;
  }
  input::placeholder { color: var(--muted-foreground); }
  /* 16px on narrow screens, as the desktop Input's \`text-base md:text-sm\` is: iOS Safari zooms the
     page into any field set smaller than 16px when it takes focus. */
  @media (max-width: 767px) { input { font-size: 16px; } }
  button {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px;
    height: 36px; padding: 0 16px; border: 0; border-radius: var(--radius); cursor: pointer;
    font-weight: 500; white-space: nowrap;
    background: var(--primary); color: var(--primary-foreground);
  }
  /* Darken, never fade: fading composites the brand colour towards the page and drops the label's
     contrast on hover, which is why the desktop Button mixes towards black. */
  button:hover:not(:disabled) { background: color-mix(in srgb, var(--primary) 88%, #000); }
  button.secondary { background: var(--accent); color: var(--foreground); }
  button.secondary:hover:not(:disabled) { background: var(--accent-hover); }
  button.destructive { background: var(--destructive); color: var(--destructive-foreground); }
  button.destructive:hover:not(:disabled) { background: color-mix(in srgb, var(--destructive) 88%, #000); }
  button:disabled { cursor: default; opacity: 0.5; }
  input:focus-visible, button:focus-visible, a:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  /* A link line under the action row (the reclaim link on login) sits one gap below it. */
  .actions + p { margin-top: 12px; }
  /* Helper and error text, text-xs, sitting against the field it belongs to rather than a whole
     form gap below it. */
  .hint, .error, .success { font-size: 12px; line-height: 1.4; margin: 0; }
  form > .hint, form > .error { margin-top: -6px; }
  .hint { color: var(--muted-foreground); }
  .error { color: var(--destructive); }
  .error p, .error li { color: var(--destructive); overflow-wrap: anywhere; min-width: 0; }
  .success { color: var(--color-ok); }
  /* Empty live regions collapse without leaving the accessibility tree. \`display: none\` would
     drop them from it, and a region that re-enters the tree together with its text is commonly
     not announced -- the failure the always-mounted regions in Register.tsx exist to avoid. */
  /* Visually hidden, still read: the busy announcements beside the submit buttons. */
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  .hint:empty, .error:empty, .success:empty { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); margin: 0; }
  /* The two documents are long prose: wider than a form, left-aligned headings, body-size text. */
  .panel.legal { width: min(760px, 100%); }
  .legal h1 { font-size: 22px; }
  .legal h2 { margin: 24px 0 8px; font-size: 17px; font-weight: 600; }
  .legal h3 { margin: 18px 0 6px; font-size: 15px; font-weight: 600; }
  .legal p, .legal li { font-size: 15px; color: var(--foreground); line-height: 1.6; }
  .legal li { margin: 4px 0; }
  .legal table { border-collapse: collapse; width: 100%; font-size: 14px; }
  .legal th, .legal td { border: 1px solid var(--divider); padding: 6px 8px; text-align: left; vertical-align: top; }
  .legal blockquote { margin: 0; padding: 8px 14px; border-left: 4px solid var(--color-warn); background: color-mix(in srgb, var(--color-warn) 8%, transparent); border-radius: 0 var(--radius) var(--radius) 0; }
  .legal code { font-family: var(--font-mono); font-size: 13px; }
  a { color: var(--primary); text-underline-offset: 2px; }
  .legal-links { margin-top: 12px; }
  /* A pairing code is typed, not read: the desktop approval screen's monospace treatment. */
  .code { font-family: var(--font-mono); font-size: 24px; letter-spacing: 0.12em; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--foreground); }
`;
