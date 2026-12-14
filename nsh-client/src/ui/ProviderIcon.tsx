import { Image, reduceMotion, token, View } from "nsh";
import claude from "../assets/providers/claude.svg";
import codex from "../assets/providers/codex.svg";
import gemini from "../assets/providers/gemini.svg";
import { Icon } from "./icons";

export function providerLabel(vendor: string) {
  switch (vendor) {
    case "gemini": return "Antigravity";
    case "claude": return "Claude";
    case "codex": return "Codex";
    default: return vendor;
  }
}

// Codex uses the text colour as a mask; the two other marks carry their own colours.
export function ProviderIcon(props: { vendor?: string; working?: boolean }) {
  const source = () => {
    switch (props.vendor) {
      case "claude": return claude;
      case "codex": return codex;
      case "gemini": return gemini;
      default: return null;
    }
  };
  return (
    <View class="w-3.5 h-3.5">
      {source() ? (
        <Image
          testID={`provider-icon-${props.vendor}`}
          src={source()!}
          class={props.working && !reduceMotion() ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"}
          style={{ animationDuration: "4s", tintColor: props.vendor === "codex" ? token("muted-foreground") : undefined }}
        />
      ) : <Icon name="bot" size={14} />}
    </View>
  );
}
