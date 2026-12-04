/// <reference types="@assistant-ui/core/react" />
export { useAui, useAuiState } from "@assistant-ui/store";
export type { AppendMessage, AttachmentAdapter, CompleteAttachment, PendingAttachment, ThreadMessageLike } from "@assistant-ui/core";
export type { DataMessagePartComponent, TextMessagePartComponent } from "@assistant-ui/core/react";
export { unstable_useThreadMessageIds } from "@assistant-ui/core/react";
export { AssistantRuntimeProvider } from "./legacy-runtime/AssistantRuntimeProvider";
export { useExternalStoreRuntime } from "./legacy-runtime/runtime-cores/external-store/useExternalStoreRuntime";
export { useExternalMessageConverter, convertExternalMessages as unstable_convertExternalMessages } from "./legacy-runtime/runtime-cores/external-store/external-message-converter";
export { useThreadViewportStore } from "./context/react/ThreadViewportContext";
export { holdThreadViewportScroll, isThreadViewportScrollHeld } from "./primitives/thread/useThreadViewportAutoScroll";
export type { ThreadViewportState } from "./context/stores/ThreadViewport";
export * as ThreadPrimitive from "./thread";
export * as MessagePrimitive from "./message";
export * as ComposerPrimitive from "./composer";
export * as AttachmentPrimitive from "./attachment";
