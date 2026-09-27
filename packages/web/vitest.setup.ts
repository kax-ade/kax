import { beforeEach } from "vitest";

/**
 * jsdom's `localStorage`, which this Node does not give it.
 *
 * Node 26 ships a `localStorage` global of its own -- a stub that throws unless the process was
 * (node:80795) "localStorage is not available because --localstorage-file was not provided" -- and
 * it wins over jsdom's window property, so `api.ts`'s `localStorage.getItem` throws in every test.
 * The client's `vitest.setup.ts` carries the same shim for the same reason; it is copied rather than
 * imported because neither package may depend on the other.
 *
 * `length` is a getter on purpose: a value would be evaluated once at creation and be 0 forever,
 * which would make anything that *enumerates* storage pass for the wrong reason.
 */
if (typeof globalThis.localStorage?.getItem !== "function" || !isUsable()) {
  const store: Record<string, string> = {};
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
      clear: () => {
        Object.keys(store).forEach((key) => delete store[key]);
      },
      key: (index: number) => Object.keys(store)[index] ?? null,
      get length() {
        return Object.keys(store).length;
      },
    } as Storage,
  });
}

/** Whether the ambient `localStorage` actually stores anything, rather than being Node's stub. */
function isUsable(): boolean {
  try {
    globalThis.localStorage.setItem("cadre.probe", "1");
    const ok = globalThis.localStorage.getItem("cadre.probe") === "1";
    globalThis.localStorage.removeItem("cadre.probe");
    return ok;
  } catch {
    return false;
  }
}

// A page that starts each test already signed in would hide the assertions about what a sign-in
// stores, and would leak one test's token into the next.
beforeEach(() => {
  globalThis.localStorage?.clear?.();
});
