import { colorScheme, Image, reduceMotion, token, View } from "nsh";

export type IconTone =
  | "white"
  | "foreground"
  | "muted"
  | "primaryInk"
  | "primaryFg"
  | "ok"
  | "warn"
  | "destructive";

export type IconName =
  | "monitor"
  | "gauge"
  | "plus"
  | "search"
  | "settings"
  | "archive"
  | "squarePen"
  | "home"
  | "folder"
  | "folderOpen"
  | "folderMinus"
  | "gitBranch"
  | "gitCommit"
  | "fork"
  | "play"
  | "pause"
  | "repeat"
  | "maximize"
  | "minimize"
  | "download"
  | "warning"
  | "terminal"
  | "squareTerminal"
  | "layers"
  | "loader"
  | "chevronUp"
  | "image"
  | "fileText"
  | "fileCode"
  | "split"
  | "listTodo"
  | "plug"
  | "puzzle"
  | "bell"
  | "x"
  | "chevronRight"
  | "chevronLeft"
  | "rotateCcw"
  | "chevronDown"
  | "chevronsUpDown"
  | "moreHorizontal"
  | "panelLeft"
  | "circle"
  | "circleDot"
  | "circleCheck"
  | "circleX"
  | "send"
  | "sendHorizontal"
  | "paperclip"
  | "stop"
  | "lock"
  | "users"
  | "takeover"
  | "refresh"
  | "sparkles"
  | "lightbulb"
  | "command"
  | "shield"
  | "shieldAlert"
  | "shieldHalf"
  | "shieldCheck"
  | "shieldQuestion"
  | "clock"
  | "history"
  | "cpu"
  | "bot"
  | "globe"
  | "sliders"
  | "info"
  | "keyboard"
  | "eye"
  | "ban"
  | "key"
  | "user"
  | "flask"
  | "fileEdit"
  | "filePlus"
  | "fileMinus"
  | "wrench"
  | "check"
  | "pin"
  | "pinOff"
  | "minus"
  | "square"
  | "copy"
  | "pencil";

/** Lucide-equivalent 24×24 stroke paths rendered natively via tinted SVG data URIs. */
const ICON_PATHS: Record<IconName, string> = {
  pause: '<rect x="5" y="4" width="4" height="16" rx="1"/><rect x="15" y="4" width="4" height="16" rx="1"/>',
  repeat: '<path d="m16 2 3 3-3 3M19 5H7a4 4 0 0 0-4 4v3m5 10-3-3 3-3M5 19h12a4 4 0 0 0 4-4v-3"/>',
  minimize: '<path d="M14 4v6h6m-6 0 7-7M4 14h6v6m0-6-7 7"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  maximize: '<path d="M15 3h6v6M21 3l-7 7M9 21H3v-6m0 6 7-7"/>',
  play: '<path d="M5 4a1 1 0 0 1 1.5-.9l14 8a1 1 0 0 1 0 1.8l-14 8A1 1 0 0 1 5 20z"/>',
  warning: '<path d="M10.3 3.9a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4M12 17h.01"/>',
  fork: '<circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M6 9v1a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9M12 12v3"/>',
  squareTerminal: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m7 8 3 3-3 3m6 2h4"/>',
  layers: '<path d="m12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5"/>',
  loader: '<path d="M21 12a9 9 0 1 1-9-9"/>',
  chevronUp: '<path d="m6 15 6-6 6 6"/>',
  monitor:
    '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  gauge: '<path d="M3.34 17a10 10 0 1 1 17.32 0M12 13l4-5"/><circle cx="12" cy="13" r="1"/>',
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
  folderMinus:
    '<path d="M20 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4l3 3h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2ZM9 13h6"/>',
  folderOpen:
    '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  gitCommit: '<path d="M2 12h6m8 0h6"/><circle cx="12" cy="12" r="4"/>',
  gitBranch:
    '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  fileText: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4M8 9h2M8 13h8M8 17h8"/>',
  fileCode:
    '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="m10 13-2 2 2 2M14 17l2-2-2-2"/>',
  split:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" x2="12" y1="3" y2="21"/>',
  listTodo:
    '<rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4M13 6h8M13 12h8M13 18h8"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  puzzle:
    '<path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.315 8.685a.98.98 0 0 1 .837-.276c.47.07.802.48.968.925a2.501 2.501 0 1 0 3.214-3.214c-.446-.166-.855-.497-.925-.968a.979.979 0 0 1 .276-.837l1.61-1.61a2.404 2.404 0 0 1 1.705-.707c.618 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  rotateCcw: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronsUpDown: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  moreHorizontal: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  panelLeft:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" x2="9" y1="3" y2="21"/>',
  circle: '<circle cx="12" cy="12" r="9"/>',
  circleDot: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="#ffffff"/>',
  circleCheck: '<circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/>',
  circleX: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  sendHorizontal:
    '<path d="M3.714 3.048a.498.498 0 0 0-.683.627l2.843 7.627a2 2 0 0 1 0 1.396l-2.842 7.627a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z"/><path d="M6 12h16"/>',
  paperclip:
    '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4M12 16v2"/>',
  users: '<circle cx="9" cy="7" r="4"/><path d="M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2M16 3.2a4 4 0 0 1 0 7.6M22 21v-2a4 4 0 0 0-3-3.87"/>',
  sparkles: '<path d="m10 3 2.5 7.5L20 13l-7.5 2.5L10 23l-2.5-7.5L1 13l6.5-2.5ZM19 2v6m-3-3h6"/>',
  lightbulb: '<path d="M9 17c0-3-4-4-4-9a7 7 0 0 1 14 0c0 5-4 6-4 9ZM9 20h6m-5 3h4"/>',
  takeover: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>',
  refresh:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  command:
    '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  shieldAlert: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM12 7v5m0 4h.01"/>',
  shieldHalf: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM12 2v20"/>',
  shieldCheck: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-5"/>',
  shieldQuestion: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM10 9a2 2 0 1 1 3 2l-1 1v1m0 3h.01"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  history: '<path d="M3 12a9 9 0 1 0 2.8-6.5L3 8m0-5v5h5M12 7v5l4 2"/>',
  cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4H8M2 14h2M20 14h2M9 13v2M15 13v2"/>',
  globe:
    '<circle cx="12" cy="12" r="10"/><line x1="2" x2="22" y1="12" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  sliders:
    '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M8 15h8"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  ban: '<circle cx="12" cy="12" r="10"/><path d="m5 5 14 14"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5 19 11"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  flask:
    '<path d="M10 2v7.31M14 9.3V1.99M8.5 2h7M14 9.3a6.5 6.5 0 1 1-4 0"/>',
  fileEdit:
    '<path d="M12 22h6a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v10"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10.4 12.6a2 2 0 1 1 3 3L8 21l-4 1 1-4Z"/>',
  filePlus:
    '<path d="M12 22h6a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v10M14 2v5h6M2 19h8M6 15v8"/>',
  fileMinus:
    '<path d="M12 22h6a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v10M14 2v5h6M2 19h8"/>',
  wrench:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  pinOff:
    '<path d="M12 17v5"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/>',
  minus: '<path d="M5 12h14"/>',
  square: '<rect width="16" height="16" x="4" y="4" rx="1"/>',
  copy: '<rect width="12" height="12" x="8" y="8" rx="1"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  pencil:
    '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>',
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
    case "white":
      return "#ffffff";
    case "foreground":
      return token("foreground");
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
  }
}

export function Icon(props: {
  name: IconName;
  size?: number;
  tone?: IconTone;
}) {
  const size = props.size ?? 15;
  const tone = props.tone ?? "muted";
  return (
    <Image
      src={svgIconUri(props.name)}
      class={props.name === "loader" && !reduceMotion() ? "animate-spin" : ""}
      style={{
        width: size,
        height: size,
        tintColor: toneColor(tone),
      }}
    />
  );
}

/**
 * Fixed 14×14 check gutter for dropdown/radio menus: renders the checkmark ONLY
 * when `selected` is true, leaving unselected rows visually empty while keeping
 * label alignment intact (matching `MachineSwitcher.tsx` & `DropdownMenuRadioItem`).
 */
export function MenuCheck(props: { selected: boolean; tone?: IconTone }) {
  return (
    <View class="w-3.5 h-3.5 items-center justify-center">
      {props.selected ? (
        <Icon name="check" size={13} tone={props.tone ?? "primaryInk"} />
      ) : null}
    </View>
  );
}

/**
 * Exact Kax vector lockup ported 1:1 from `packages/client/src/components/chrome/KaxLogo.tsx`:
 * Gear Zero's split solid/outline coordination-hub gear + Geologica Bold legacy lockup.
 */
const GEAR_OUTLINE =
  "M-20.5 -76.3Q-18.8 -76.7 -18.5 -81.7L-17.7 -93.5Q-17.4 -98.5 -12.4 -98.5L12.4 -98.5Q17.4 -98.5 17.7 -93.5L18.5 -81.7Q18.8 -76.7 20.5 -76.3L20.5 -76.3Q22.1 -75.8 23.8 -75.3L23.8 -75.3Q25.4 -74.8 27 -74.2L27 -74.2Q28.6 -73.6 30.2 -73L30.2 -73Q31.8 -72.3 33.3 -71.6L33.3 -71.6Q34.9 -70.9 38.4 -74.5L46.5 -83Q50 -86.6 53.8 -83.4L72.8 -67.5Q76.6 -64.3 73.7 -60.2L66.7 -50.7Q63.8 -46.7 64.7 -45.3L64.7 -45.3Q65.7 -43.9 66.6 -42.4L66.6 -42.4Q67.5 -41 68.4 -39.5L68.4 -39.5Q69.3 -38 70 -36.5L70 -36.5Q70.8 -35 71.6 -33.4L71.6 -33.4Q72.3 -31.9 77.3 -32.4L89 -33.7Q94 -34.2 94.8 -29.3L99.1 -4.9Q100 0 95.2 1.2L83.7 4Q78.8 5.2 78.7 6.9L78.7 6.9Q78.5 8.6 78.3 10.3L78.3 10.3Q78.1 12 77.8 13.7L77.8 13.7Q77.5 15.4 77.1 17.1L77.1 17.1Q76.8 18.7 76.3 20.4L76.3 20.4Q75.9 22 80 24.8L89.8 31.4Q94 34.2 91.5 38.5L79.1 60Q76.6 64.3 72.1 62.1L61.5 56.9Q57 54.7 55.8 55.9L55.8 55.9Q54.6 57.1 53.3 58.3L53.3 58.3Q52.1 59.4 50.8 60.5L50.8 60.5Q49.5 61.6 48.1 62.6L48.1 62.6Q46.8 63.7 45.4 64.7L45.4 64.7Q44 65.7 45.3 70.5L48.6 81.8Q50 86.6 45.3 88.3L22.1 96.8Q17.4 98.5 15.3 93.9L10.6 83.1Q8.5 78.5 6.8 78.7L6.8 78.7Q5.1 78.8 3.4 78.9L3.4 78.9Q1.7 79 0 79L0 79Q-1.7 79 -3.4 78.9L-3.4 78.9Q-5.1 78.8 -6.8 78.7L-6.8 78.7Q-8.5 78.5 -10.6 83.1L-15.3 93.9Q-17.4 98.5 -22.1 96.8L-45.3 88.3Q-50 86.6 -48.6 81.8L-45.3 70.5Q-44 65.7 -45.4 64.7L-45.4 64.7Q-46.8 63.7 -48.1 62.6L-48.1 62.6Q-49.5 61.6 -50.8 60.5L-50.8 60.5Q-52.1 59.4 -53.3 58.3L-53.3 58.3Q-54.6 57.1 -55.8 55.9L-55.8 55.9Q-57 54.7 -61.5 56.9L-72.1 62.1Q-76.6 64.3 -79.1 60L-91.5 38.5Q-94 34.2 -89.8 31.4L-80 24.8Q-75.9 22 -76.3 20.4L-76.3 20.4Q-76.8 18.7 -77.1 17.1L-77.1 17.1Q-77.5 15.4 -77.8 13.7L-77.8 13.7Q-78.1 12 -78.3 10.3L-78.3 10.3Q-78.5 8.6 -78.7 6.9L-78.7 6.9Q-78.8 5.2 -83.7 4L-95.2 1.2Q-100 0 -99.1 -4.9L-94.8 -29.3Q-94 -34.2 -89 -33.7L-77.3 -32.4Q-72.3 -31.9 -71.6 -33.4L-71.6 -33.4Q-70.8 -35 -70 -36.5L-70 -36.5Q-69.3 -38 -68.4 -39.5L-68.4 -39.5Q-67.5 -41 -66.6 -42.4L-66.6 -42.4Q-65.7 -43.9 -64.7 -45.3L-64.7 -45.3Q-63.8 -46.7 -66.7 -50.7L-73.7 -60.2Q-76.6 -64.3 -72.8 -67.5L-53.8 -83.4Q-50 -86.6 -46.5 -83L-38.4 -74.5Q-34.9 -70.9 -33.3 -71.6L-33.3 -71.6Q-31.8 -72.3 -30.2 -73L-30.2 -73Q-28.6 -73.6 -27 -74.2L-27 -74.2Q-25.4 -74.8 -23.8 -75.3L-23.8 -75.3Q-22.1 -75.8 -20.5 -76.3Z";

const GEAR_SOLID = `${GEAR_OUTLINE}M-47 0a47 47 0 1 0 94 0a47 47 0 1 0 -94 0Z`;

const GEAR_WORD =
  "M867 30Q705 30 562 -20Q419 -70 310.5 -164.5Q202 -259 140 -394Q78 -529 78 -699Q78 -868 137.5 -1002.5Q197 -1137 303 -1233Q409 -1329 549 -1379.5Q689 -1430 850 -1430Q909 -1430 972.5 -1423Q1036 -1416 1102 -1399Q1168 -1382 1232 -1352L1232 -1039Q1152 -1086 1062.5 -1108.5Q973 -1131 872 -1131Q767 -1131 683 -1101Q599 -1071 540.5 -1014.5Q482 -958 451 -878Q420 -798 420 -697Q420 -552 482 -454.5Q544 -357 650 -307.5Q756 -258 887 -258Q939 -258 986 -267Q1033 -276 1069 -288L1069 -536L750 -536L816 -800L1360 -800L1360 -86Q1297 -50 1210.5 -24Q1124 2 1033.5 16Q943 30 867 30Z M1709.5 0L1709.5 -1400L2693.5 -1400L2693.5 -1112L2041.5 -1112L2041.5 -852L2588.5 -852L2588.5 -586L2041.5 -586L2041.5 -291L2734.5 -291L2668.5 0Z M2861.5 0L3384.5 -1400L3769.5 -1400L4297.5 0L3923.5 0L3824.5 -284L3322.5 -284L3225.5 0Z M3397.5 -561L3747.5 -561L3571.5 -1045Z M4509.5 0L4509.5 -1400L5077.5 -1400Q5233.5 -1400 5350 -1349.5Q5466.5 -1299 5530 -1203Q5593.5 -1107 5593.5 -973Q5593.5 -870 5554.5 -791.5Q5515.5 -713 5447.5 -661Q5379.5 -609 5293.5 -583L5670.5 0L5276.5 0L4964.5 -515L4841.5 -515L4841.5 0Z M4841.5 -781L5037.5 -781Q5141.5 -781 5200 -822Q5258.5 -863 5258.5 -952Q5258.5 -1042 5203 -1084.5Q5147.5 -1127 5044.5 -1127L4841.5 -1127Z";

const KAX_WORD =
  "M7071.5 30Q6854.5 30 6688.5 -59Q6522.5 -148 6429.5 -311Q6336.5 -474 6336.5 -696Q6336.5 -858 6391 -992.5Q6445.5 -1127 6545 -1225Q6644.5 -1323 6780 -1376.5Q6915.5 -1430 7076.5 -1430Q7196.5 -1430 7291 -1408.5Q7385.5 -1387 7460.5 -1346L7459.5 -988Q7394.5 -1048 7302 -1077.5Q7209.5 -1107 7098.5 -1107Q7000.5 -1107 6924 -1078.5Q6847.5 -1050 6794 -997Q6740.5 -944 6712.5 -869Q6684.5 -794 6684.5 -701Q6684.5 -573 6735 -482Q6785.5 -391 6879.5 -342.5Q6973.5 -294 7104.5 -294Q7207.5 -294 7309 -322.5Q7410.5 -351 7501.5 -415L7501.5 -65Q7415.5 -20 7308.5 5Q7201.5 30 7071.5 30Z M7626.25 0L8149.25 -1400L8534.25 -1400L9062.25 0L8688.25 0L8589.25 -284L8087.25 -284L7990.25 0Z M8162.25 -561L8512.25 -561L8336.25 -1045Z M9274.25 0L9274.25 -1400L9754.25 -1400Q9972.25 -1400 10136.75 -1311Q10301.25 -1222 10393.25 -1064.5Q10485.25 -907 10485.25 -700Q10485.25 -544 10432.75 -415.5Q10380.25 -287 10283.25 -194Q10186.25 -101 10052.25 -50.5Q9918.25 0 9754.25 0Z M9606.25 -309L9737.25 -309Q9827.25 -309 9900.25 -334Q9973.25 -359 10026.75 -409Q10080.25 -459 10108.75 -532Q10137.25 -605 10137.25 -700Q10137.25 -827 10087.25 -914.5Q10037.25 -1002 9946.75 -1046.5Q9856.25 -1091 9737.25 -1091L9606.25 -1091Z M10768.75 0L10768.75 -1400L11336.75 -1400Q11492.75 -1400 11609.25 -1349.5Q11725.75 -1299 11789.25 -1203Q11852.75 -1107 11852.75 -973Q11852.75 -870 11813.75 -791.5Q11774.75 -713 11706.75 -661Q11638.75 -609 11552.75 -583L11929.75 0L11535.75 0L11223.75 -515L11100.75 -515L11100.75 0Z M11100.75 -781L11296.75 -781Q11400.75 -781 11459.25 -822Q11517.75 -863 11517.75 -952Q11517.75 -1042 11462.25 -1084.5Q11406.75 -1127 11303.75 -1127L11100.75 -1127Z M12182.75 0L12182.75 -1400L13166.75 -1400L13166.75 -1112L12514.75 -1112L12514.75 -852L13061.75 -852L13061.75 -586L12514.75 -586L12514.75 -291L13207.75 -291L13141.75 0Z";

const LOCKUP = { x: -123.52, y: -98.48, width: 1182.78, height: 195.96 } as const;
const LOCKUP_ASPECT = LOCKUP.width / LOCKUP.height;

function kaxLockupUri(fg: string, accent: string, gear: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${LOCKUP.x} ${LOCKUP.y} ${LOCKUP.width} ${LOCKUP.height}">` +
    `<svg x="${LOCKUP.x}" y="${LOCKUP.y}" width="247.04" height="${LOCKUP.height}" viewBox="-106 -106 212 212" fill="${fg}">` +
    `<defs>` +
    `<clipPath id="b"><path d="${GEAR_OUTLINE}"/></clipPath>` +
    `<clipPath id="t"><path d="M-120 -120 H120 V-53.68 L-120 33.68 Z"/></clipPath>` +
    `<clipPath id="bt"><path d="M-120 33.68 L120 -53.68 V120 H-120 Z"/></clipPath>` +
    `<mask id="s" maskUnits="userSpaceOnUse" x="-110" y="-110" width="220" height="220">` +
    `<rect x="-110" y="-110" width="220" height="220" fill="white"/>` +
    `<g fill="black" stroke="black" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="M-41 -46 V-51 Q-41 -57 -35 -57 H35 Q41 -57 41 -51 V-46 M0 -57 V-67" fill="none"/>` +
    `<circle cx="-41" cy="-46" r="4"/><circle cy="-67" r="4"/><circle cx="41" cy="-46" r="4"/>` +
    `</g></mask></defs>` +
    `<g mask="url(#s)">` +
    `<g clip-path="url(#t)"><path fill-rule="evenodd" d="${GEAR_SOLID}"/></g>` +
    `<g clip-path="url(#bt)"><path d="${GEAR_OUTLINE}" fill="none" stroke="${fg}" stroke-width="18" stroke-linejoin="round" clip-path="url(#b)"/><circle r="51.5" fill="none" stroke="${fg}" stroke-width="9"/></g>` +
    `</g></svg>` +
    `<g transform="translate(209.92 45.01) scale(0.064306)">` +
    `<path fill="${gear}" d="${GEAR_WORD}"/>` +
    `<path fill="${accent}" d="${KAX_WORD}"/>` +
    `</g></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * Vector Kax lockup matching `packages/client/src/components/chrome/KaxLogo.tsx`
 * (20px tall by default so the capitals sit at 9px beside the gear mark).
 */
export function KaxLogo(props: { height?: number; compact?: boolean }) {
  const height = props.height ?? 20;
  if (props.compact) {
    const svg = () =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-106 -106 212 212" fill="${colorScheme() === "dark" ? "#ffffff" : "#131d20"}">` +
      `<path fill-rule="evenodd" d="${GEAR_SOLID}"/></svg>`;
    return (
      <Image
        testID="kax-logo"
        accessibilityLabel="Kax"
        src={`data:image/svg+xml;utf8,${encodeURIComponent(svg())}`}
        style={{ width: height, height }}
      />
    );
  }
  return (
    <View class="flex-row items-center">
      <Image
        testID="kax-logo"
        accessibilityLabel="Kax"
        src={colorScheme() === "dark"
          ? kaxLockupUri("#ffffff", "#80eaff", "#eef5f5")
          : kaxLockupUri("#131d20", "#0a7390", "#131d20")}
        style={{
          width: Math.round(height * LOCKUP_ASPECT * 100) / 100,
          height,
        }}
      />
    </View>
  );
}
