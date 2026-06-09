export interface DockPanelRef {
  id: string;
  params: Record<string, unknown>;
  setActive(): void;
  update(params: Record<string, unknown>): void;
  setTitle(title: string): void;
}

export interface AddPanelOpts {
  id: string;
  component: "session" | "file";
  params: Record<string, unknown>;
  title?: string;
  position?: {
    referencePanel?: string;
    referenceGroup?: string;
    direction?: "left" | "right" | "above" | "below" | "within";
  };
}

export interface DockHost {
  addPanel(opts: AddPanelOpts): DockPanelRef;
  removePanel(id: string): void;
  getPanel(id: string): DockPanelRef | undefined;
  panels(): DockPanelRef[];
  /** Group id that currently holds the given panel, if it exists. */
  groupIdOf(panelId: string): string | undefined;
  /** Ids of all groups currently in the layout. */
  groupIds(): string[];
  toJSON(): unknown;
  fromJSON(layout: unknown): void;
}
