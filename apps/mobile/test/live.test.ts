import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/lib/api", () => ({ freshAccessToken: async () => "token", getServer: () => "https://chat.example.com" }));
const { FakeSocket, sockets } = vi.hoisted(() => {
  const sockets: InstanceType<typeof FakeSocket>[] = [];
  class FakeSocket {
    active = true;
    connected = false;
    connect = vi.fn();
    disconnect = vi.fn();
    handlers = new Map<string, ((...a: unknown[]) => void)[]>();
    constructor() {
      sockets.push(this);
    }
    on(event: string, fn: (...a: unknown[]) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    }
    removeAllListeners() {
      this.handlers.clear();
    }
    fire(event: string) {
      this.handlers.get(event)?.forEach((fn) => fn());
    }
  }
  return { FakeSocket, sockets };
});
vi.mock("socket.io-client", () => ({ io: () => new FakeSocket() }));

const { connectAgent, typingSignal } = await import("../src/lib/live");

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("connects again, less and less often, after the server refused", () => {
  const { close } = connectAgent();
  const s = sockets.at(-1)!;
  s.active = false;
  s.fire("connect_error");
  vi.advanceTimersByTime(1000);
  expect(s.connect).toHaveBeenCalledTimes(1);
  s.fire("connect_error");
  vi.advanceTimersByTime(1000);
  expect(s.connect).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1000);
  expect(s.connect).toHaveBeenCalledTimes(2);
  s.fire("disconnect");
  close();
  vi.advanceTimersByTime(60_000);
  expect(s.connect).toHaveBeenCalledTimes(2);
});

it("leaves ordinary network trouble to socket.io, and connects at once when the app is back on screen", () => {
  const { wake } = connectAgent();
  const s = sockets.at(-1)!;
  s.fire("disconnect");
  vi.advanceTimersByTime(60_000);
  expect(s.connect).not.toHaveBeenCalled();
  wake();
  expect(s.connect).toHaveBeenCalledTimes(1);
  s.connected = true;
  wake();
  expect(s.connect).toHaveBeenCalledTimes(1);
});

it("says typing now and then, and once when it stops", () => {
  const sent: boolean[] = [];
  const typing = typingSignal((t) => sent.push(t));
  for (let i = 0; i < 40; i++) {
    typing.keyPressed();
    vi.advanceTimersByTime(100);
  }
  expect(sent).toEqual([true, true]);
  vi.advanceTimersByTime(5000);
  expect(sent).toEqual([true, true, false]);
  typing.stop();
  expect(sent).toEqual([true, true, false]);
});
