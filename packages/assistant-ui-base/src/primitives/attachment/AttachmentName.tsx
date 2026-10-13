// Adapted from @assistant-ui/react 0.15.8 (MIT). See package LICENSE.
"use client";

import type { FC } from "react";
import { useAuiState } from "@assistant-ui/store";

// eslint-disable-next-line @typescript-eslint/no-namespace -- upstream public types merge with the component export
export namespace AttachmentPrimitiveName {
  export type Props = Record<string, never>;
}

export const AttachmentPrimitiveName: FC<
  AttachmentPrimitiveName.Props
> = () => {
  const name = useAuiState((s) => s.attachment.name);
  return <>{name}</>;
};

AttachmentPrimitiveName.displayName = "AttachmentPrimitive.Name";
