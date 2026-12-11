import { Image, Text, token, View } from "nsh";

export type IconTone =
  | "foreground"
  | "muted"
  | "primaryInk"
  | "primaryFg"
  | "ok"
  | "warn"
  | "destructive";

export type IconName =
  | "monitor"
  | "plus"
  | "search"
  | "settings"
  | "archive"
  | "squarePen"
  | "home"
  | "folder"
  | "gitBranch"
  | "terminal"
  | "fileCode"
  | "split"
  | "listTodo"
  | "plug"
  | "bell"
  | "x"
  | "chevronRight"
  | "chevronDown"
  | "panelLeft"
  | "circle"
  | "circleDot"
  | "circleCheck"
  | "circleX"
  | "send"
  | "stop"
  | "refresh"
  | "command"
  | "shield"
  | "cpu"
  | "globe"
  | "sliders"
  | "info"
  | "key"
  | "user"
  | "flask"
  | "fileEdit"
  | "wrench";

/** Minimal Lucide-equivalent 24×24 stroke paths rendered natively via tinted SVG data URIs. */
const ICON_PATHS: Record<IconName, string> = {
  monitor:
    '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1Z"/>',
  archive:
    '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"/>',
  squarePen:
    '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4Z"/>',
  home: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  gitBranch:
    '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  fileCode:
    '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="m10 13-2 2 2 2M14 17l2-2-2-2"/>',
  split:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" x2="12" y1="3" y2="21"/>',
  listTodo:
    '<rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4M13 6h8M13 12h8M13 18h8"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  panelLeft:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" x2="9" y1="3" y2="21"/>',
  circle: '<circle cx="12" cy="12" r="9"/>',
  circleDot: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="#ffffff"/>',
  circleCheck: '<circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/>',
  circleX: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  refresh:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  command:
    '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
  globe:
    '<circle cx="12" cy="12" r="10"/><line x1="2" x2="22" y1="12" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  sliders:
    '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5 19 11"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  flask:
    '<path d="M10 2v7.31M14 9.3V1.99M8.5 2h7M14 9.3a6.5 6.5 0 1 1-4 0"/>',
  fileEdit:
    '<path d="M12 22h6a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v10"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10.4 12.6a2 2 0 1 1 3 3L8 21l-4 1 1-4Z"/>',
  wrench:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
};

const ICON_URI_CACHE = new Map<IconName, string>();

function svgIconUri(name: IconName): string {
  const cached = ICON_URI_CACHE.get(name);
  if (cached) return cached;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name]}</svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  ICON_URI_CACHE.set(name, uri);
  return uri;
}

function toneColor(tone: IconTone): string {
  switch (tone) {
    case "muted":
      return token("muted-foreground");
    case "primaryInk":
      return token("primary-ink");
    case "primaryFg":
      return token("primary-foreground");
    case "ok":
      return token("ok");
    case "warn":
      return token("warn");
    case "destructive":
      return token("destructive");
    default:
      return token("foreground");
  }
}

export function Icon(props: { name: IconName; size?: number; tone?: IconTone }) {
  const size = props.size ?? 14;
  return (
    <Image
      src={svgIconUri(props.name)}
      style={{
        width: size,
        height: size,
        tintColor: toneColor(props.tone ?? "muted"),
      }}
    />
  );
}

/** Gear + Hub vector mark derived from `packages/client/src/components/chrome/KaxLogo.tsx`. */
const KAX_GEAR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-106 -106 212 212">' +
  '<circle r="68" fill="none" stroke="#ffffff" stroke-width="20"/>' +
  '<circle r="28" fill="none" stroke="#ffffff" stroke-width="10"/>' +
  '<path d="M0 -94V-74M0 74V94M-94 0H-74M74 0H94M-66 -66L-52 -52M52 52L66 66M66 -66L52 -52M-52 52L-66 66" stroke="#ffffff" stroke-width="20" stroke-linecap="round"/>' +
  '<circle cx="0" cy="-36" r="7" fill="#ffffff"/>' +
  '<circle cx="-30" cy="20" r="7" fill="#ffffff"/>' +
  '<circle cx="30" cy="20" r="7" fill="#ffffff"/>' +
  "</svg>";

const KAX_GEAR_URI = `data:image/svg+xml;utf8,${encodeURIComponent(KAX_GEAR_SVG)}`;

/** Kax brand lockup (`KaxLogo.tsx` parity: 20px gear mark + bold uppercase KAX wordmark). */
export function KaxLogo(props: { size?: number; showWordmark?: boolean }) {
  const size = props.size ?? 20;
  const showWordmark = props.showWordmark !== false;
  return (
    <View class="flex-row items-center gap-1.5">
      <Image
        src={KAX_GEAR_URI}
        style={{
          width: size,
          height: size,
          tintColor: token("foreground"),
        }}
      />
      {showWordmark ? (
        <Text class="text-foreground text-xs font-bold tracking-wider">KAX</Text>
      ) : null}
    </View>
  );
}
