import { act, renderHook } from "@testing-library/react";
import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@cadre/assistant-ui-base";
import { createContext, useContext, type PropsWithChildren, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { useSmooth } from "../../../../assistant-ui-base/src/utils/smooth/useSmooth.js";

const { statusStore } = vi.hoisted(() => ({
  statusStore: { setState: vi.fn() },
}));

vi.mock("../../../../assistant-ui-base/src/utils/smooth/SmoothContext.js", () => ({
  useSmoothStatusStore: () => statusStore,
}));

const messages: ThreadMessageLike[] = [{ id: "message", role: "assistant", content: "AB" }];
const convertMessage = (message: ThreadMessageLike) => message;
const onNew = async () => {};
const ProbeContext = createContext<ReactNode>(null);
const Probe = () => useContext(ProbeContext);
const Message = () => <MessagePrimitive.Parts components={{ Text: Probe }} />;

function Runtime({ children }: PropsWithChildren) {
  const runtime = useExternalStoreRuntime({ messages, convertMessage, onNew });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ProbeContext.Provider value={children}>
        <ThreadPrimitive.Unstable_MessageById messageId="message" components={{ Message }} />
      </ProbeContext.Provider>
    </AssistantRuntimeProvider>
  );
}

it("publishes complete on the frame that reveals the full text", () => {
  const pendingFrames = new Map<number, FrameRequestCallback>();
  let requestId = 0;
  vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => {
    pendingFrames.set(++requestId, next);
    return requestId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => pendingFrames.delete(id));
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  const animate = (time: number) => {
    now.mockReturnValue(time);
    const frames = [...pendingFrames.values()];
    pendingFrames.clear();
    for (const frame of frames) frame(time);
  };
  try {
    const running = { type: "running" } as const;
    const complete = { type: "complete" } as const;
    const { rerender, result } = renderHook(
      (status: typeof running | typeof complete) => useSmooth({ type: "text", text: "AB", status }, { maxCharsPerFrame: 1 }),
      { initialProps: running as typeof running | typeof complete, wrapper: Runtime },
    );
    rerender(complete);
    act(() => animate(10));
    expect(result.current).toMatchObject({ text: "A", status: running });

    statusStore.setState.mockClear();
    act(() => {
      animate(20);
      expect(statusStore.setState).toHaveBeenLastCalledWith(complete, true);
    });
    expect(result.current).toMatchObject({ text: "AB", status: complete });
  } finally {
    now.mockRestore();
    vi.unstubAllGlobals();
  }
});
