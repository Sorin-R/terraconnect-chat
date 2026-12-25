import { describe, expect, it } from "vitest";
import { catchUp, mergeList, mergeMessages, mailLink, phoneLink, webLink } from "../src/lib/messages";
import type { ConversationDTO, MessageDTO } from "../src/lib/types";

const msg = (n: number, extra: Partial<MessageDTO> = {}): MessageDTO => ({
  id: `m${String(n).padStart(3, "0")}`,
  conversationId: "c1",
  senderType: "visitor",
  senderUserId: null,
  body: `message ${n}`,
  createdAt: new Date(1_700_000_000_000 + n * 1000).toISOString(),
  readAt: null,
  ...extra,
});
const ids = (list: MessageDTO[]) => list.map((m) => m.id);

describe("messages of the open chat", () => {
  it("keeps the order, without duplicates", () => {
    const have = [msg(3), msg(4)];
    expect(ids(mergeMessages(have, [msg(4), msg(1), msg(5)]))).toEqual(["m001", "m003", "m004", "m005"]);
  });

  it("replaces the copy that was being sent, whoever tells us first, and keeps unsent ones last", () => {
    const sending = msg(99, { id: "local-a", clientId: "a", pending: "sending", senderType: "agent" });
    const failed = msg(1, { id: "local-b", clientId: "b", pending: "failed", senderType: "agent" });
    const saved = msg(5, { clientId: "a", senderType: "agent" });
    const once = mergeMessages([msg(2), sending, failed], [saved]);
    expect(ids(once)).toEqual(["m002", "m005", "local-b"]);
    expect(ids(mergeMessages(once, [saved]))).toEqual(["m002", "m005", "local-b"]);
  });

  it("fills in what was missed, and starts over when more than a page was missed", () => {
    expect(catchUp([msg(1), msg(2)], [msg(2), msg(3)], 2)).toEqual({ messages: [msg(1), msg(2), msg(3)], gap: false });
    const unsent = msg(50, { id: "local-a", clientId: "a", pending: "failed" });
    const after = catchUp([msg(1), unsent], [msg(8), msg(9)], 2);
    expect(after.gap).toBe(true);
    expect(ids(after.messages)).toEqual(["m008", "m009", "local-a"]);
  });
});

describe("chat list", () => {
  it("does not undo a change that arrived while the list was loading", () => {
    const chat = (id: string, status: ConversationDTO["status"]) => ({ id, status }) as ConversationDTO;
    const have = { a: chat("a", "human"), b: chat("b", "closed"), gone: chat("gone", "ai") };
    const next = mergeList(have, [chat("a", "ai"), chat("b", "ai")], new Set(["b"]));
    expect(next.a!.status).toBe("ai");
    expect(next.b!.status).toBe("closed");
    expect(next.gone).toBeUndefined();
  });
});

describe("links made from what visitors wrote", () => {
  it("opens web pages only", () => {
    expect(webLink("https://shop.example.com/a?b=1")).toBe("https://shop.example.com/a?b=1");
    for (const bad of [null, "", "javascript:alert(1)", "tel:+44900", "tcsupport://settings", "file:///etc/passwd"]) expect(webLink(bad)).toBeUndefined();
  });
  it("cannot add recipients or a phone code", () => {
    expect(mailLink("ann@example.com")).toBe("mailto:ann@example.com");
    expect(mailLink("ann@example.com?bcc=x@y.z")).toBeUndefined();
    expect(phoneLink("+44 (0)20 7946-0000")).toBe("tel:+4402079460000");
    expect(phoneLink("*#06#")).toBeUndefined();
    expect(phoneLink("call me")).toBeUndefined();
  });
});
