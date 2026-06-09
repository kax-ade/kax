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
  position?: { referencePanel?: string; direction?: "left" | "right" | "above" | "below" | "within" };
}

export interface DockHost {
  addPanel(opts: AddPanelOpts): DockPanelRef;
  removePanel(id: string): void;
  getPanel(id: string): DockPanelRef | undefined;
  panels(): DockPanelRef[];
  toJSON(): unknown;
  fromJSON(layout: unknown): void;
}
