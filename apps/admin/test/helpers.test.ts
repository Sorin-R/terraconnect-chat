import type { ConversationDTO, MessageDTO } from "@tc/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daysBefore, fmtDuration, isoDate } from "../src/format";
import { typingSignal } from "../src/live";
import { catchUp, mergeMessages, placeConversation } from "../src/messages";

const msg = (n: number, extra: Partial<MessageDTO> = {}) =>
  ({ id: `m${n}`, createdAt: new Date(1_750_000_000_000 + n * 1000).toISOString(), body: `b${n}`, readAt: null, ...extra }) as MessageDTO;
const ids = (list: { id: string }[]) => list.map((x) => x.id);

describe("messages", () => {
  it("merges without repeating, in order, with the newest copy", () => {
    const merged = mergeMessages([msg(1), msg(3)], [msg(2), msg(3, { readAt: "now" })]);
    expect(ids(merged)).toEqual(["m1", "m2", "m3"]);
    expect(merged[2]!.readAt).toBe("now");
  });
  it("starts over when more was missed than fits on one page", () => {
    expect(catchUp([msg(1)], [msg(1), msg(2)], 2)).toMatchObject({ gap: false });
    const { messages, gap } = catchUp([msg(1)], [msg(8), msg(9)], 2);
    expect(gap).toBe(true);
    expect(ids(messages)).toEqual(["m8", "m9"]);
  });
  it("puts a chat with news on top and leaves a changed one in place", () => {
    const list = ["a", "b"].map((id) => ({ id }) as ConversationDTO);
    const b = { id: "b", status: "closed" } as ConversationDTO;
    expect(placeConversation(list, b, true)).toEqual([b, list[0]]);
    expect(placeConversation(list, b, false)).toEqual([list[0], b]);
    expect(ids(placeConversation(list, { id: "c" } as ConversationDTO, false))).toEqual(["c", "a", "b"]);
  });
});

describe("format", () => {
  it("never writes 60 seconds or 60 minutes", () => {
    expect([59.4, 59.7, 185, 3599.8, 7170, 86_399, 129_600, null].map(fmtDuration)).toEqual(["59s", "1m 0s", "3m 5s", "1h 0m", "2h 0m", "1.0d", "1.5d", "–"]);
  });
  it("counts days across a clock change", () => {
    // Around the change to summer time, "7 × 24 hours ago" just after midnight is the wrong day.
    expect(isoDate(daysBefore(new Date(2027, 3, 1, 0, 30), 6))).toBe("2027-03-26");
    expect(isoDate(daysBefore(new Date(2026, 0, 1), 1))).toBe("2025-12-31");
  });
});

describe("typing signal", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  it("says it now and then, and once at the end", () => {
    const send = vi.fn();
    const typing = typingSignal(send);
    for (let i = 0; i < 20; i++) {
      typing.keyPressed();
      vi.advanceTimersByTime(200);
    }
    vi.advanceTimersByTime(5000);
    expect(send.mock.calls.flat()).toEqual([true, true, false]);
    typing.stop();
    expect(send).toHaveBeenCalledTimes(3);
  });
});
