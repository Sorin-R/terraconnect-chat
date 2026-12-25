import { io, type Socket } from "socket.io-client";
import { freshAccessToken, getServer } from "./api";

const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 30_000;

/**
 * The live connection of the signed-in agent. socket.io reconnects by itself after network trouble, but not when
 * the server refused or closed the connection (an expired token, a password change): then we try again here.
 */
export function connectAgent(): { socket: Socket; wake: () => void; close: () => void } {
  const socket = io(`${getServer()}/agent`, {
    transports: ["websocket"],
    auth: (send) => void freshAccessToken().then((token) => send({ token: token ?? "" })),
  });
  let closed = false;
  let delay = RETRY_FIRST_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const retry = () => {
    if (closed || socket.active) return;
    clearTimeout(timer);
    timer = setTimeout(() => socket.connect(), delay);
    delay = Math.min(delay * 2, RETRY_MAX_MS);
  };
  socket.on("connect", () => (delay = RETRY_FIRST_MS));
  socket.on("disconnect", retry);
  socket.on("connect_error", retry);
  return {
    socket,
    /** Back on screen: connect now instead of waiting for the next attempt. */
    wake() {
      if (closed || socket.connected) return;
      clearTimeout(timer);
      socket.connect();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.disconnect();
    },
  };
}

/** Tells the visitor that somebody is typing: now and then while they do, and once when they stop. */
export function typingSignal(send: (isTyping: boolean) => void, everyMs = 3000, idleMs = 3000) {
  let sentAt = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(idle);
    if (!sentAt) return;
    sentAt = 0;
    send(false);
  };
  return {
    keyPressed() {
      const now = Date.now();
      if (now - sentAt >= everyMs) {
        sentAt = now;
        send(true);
      }
      clearTimeout(idle);
      idle = setTimeout(stop, idleMs);
    },
    stop,
  };
}
