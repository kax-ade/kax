export class ProviderAccountRequestError extends Error {
  constructor(readonly code: "timeout" | "disconnected" | "forbidden", message: string = code) {
    super(message);
    this.name = "ProviderAccountRequestError";
  }
}
