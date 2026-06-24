import type { DetectResult, VcsProvider } from "./provider.js";

export interface VcsDetection {
  provider: VcsProvider;
  detect: DetectResult;
}

export class VcsRegistry {
  private readonly providers: VcsProvider[] = [];

  register(provider: VcsProvider): void {
    this.providers.push(provider);
  }

  resolve(kind: string): VcsProvider | undefined {
    return this.providers.find((provider) => provider.kind === kind);
  }

  async detect(path: string): Promise<VcsDetection> {
    for (const provider of this.providers) {
      if (provider.kind === "none") continue;
      const detect = await provider.detectRoot(path);
      if (detect) return { provider, detect };
    }

    const noneProvider = this.resolve("none");
    if (!noneProvider) throw new Error("none VCS provider is not registered");
    return { provider: noneProvider, detect: { root: path } };
  }
}
