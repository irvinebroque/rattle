import { lineClient } from "./client";
import type { Observation } from "./worker";

export const livePrefix = "live/";
const encoder = new TextEncoder();

type Peer = {
  browser: WebSocket;
  id: number;
  ready: boolean;
  pending?: string;
  updates: number[];
};

function send(peer: Peer, frame: object) {
  if (peer.browser.readyState !== WebSocket.OPEN) return;
  try {
    peer.browser.send(JSON.stringify(frame));
  } catch {
    peer.browser.close(1011, "Connection lost");
  }
}

// WebSockets carry the UI and the trace. Message contents only arrive through
// each tab's own TCP replies. Only Rattle knows which clients are watching.
export class LiveRoom {
  private peers = new Set<Peer>();
  private joining?: Peer;
  private waiting = 0;
  private admissions = Promise.resolve();
  private events: Observation[] = [];
  private publisher = 0;
  private recipients = new Set<number>();

  constructor(private readonly onEmpty: () => void) {}

  get size() { return this.peers.size + this.waiting; }

  observe(event: Observation) {
    const { call, result, session } = event;
    if (call === "accept" && result >= 0 && this.joining) this.joining.id = session;
    if (call === "storage.sync") {
      this.publisher = session;
      this.recipients.clear();
    }
    // A push can take several sends. Keep its sender alongside the receiving
    // TCP stream, even if another PUT commits before that stream is drained.
    if (call === "send" && result > 0 && this.publisher && session !== this.publisher && !this.recipients.has(session)) {
      this.recipients.add(session);
      const receiver = [...this.peers].find(peer => peer.id === session);
      receiver?.updates.push(this.publisher);
    }
    this.events.push(event);
    if (call === "epoll_wait" || this.events.length >= 64) {
      const events = this.events;
      this.events = [];
      for (const peer of this.peers) send(peer, { type: "events", events });
    }
    if (call === "epoll_wait") this.publisher = 0;
  }

  private presence() {
    const clients = [...this.peers].filter(peer => peer.ready).map(peer => peer.id);
    for (const peer of this.peers) {
      if (peer.ready) send(peer, { type: "presence", clients });
    }
  }

  upgrade(open: () => Socket) {
    const { 0: client, 1: browser } = new WebSocketPair();
    browser.accept();
    const response = new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "rattle" } });
    if (this.size >= 8) {
      browser.close(1013, "Room full");
      return response;
    }
    this.waiting++;
    // Only serialize admission, so we can associate each browser with the
    // exact accept observed in Wasm. Live traffic is never in this queue.
    this.admissions = this.admissions.then(async () => {
      this.waiting--;
      if (browser.readyState !== WebSocket.OPEN) return;
      const socket = open();
      const peer: Peer = { browser, id: 0, ready: false, updates: [] };
      this.joining = peer;
      this.peers.add(peer);
      const tcp = lineClient(socket);
      const leave = () => {
        if (!this.peers.delete(peer)) return;
        void socket.close().catch(() => {});
        this.presence();
        if (!this.size) this.onEmpty();
      };
      const failed = () => {
        leave();
        if (browser.readyState === WebSocket.OPEN) browser.close(1011, "TCP connection ended");
      };
      browser.addEventListener("close", leave);
      browser.addEventListener("error", failed);
      browser.addEventListener("message", ({ data }) => {
        if (!peer.ready || peer.pending !== undefined || typeof data !== "string" ||
            !data.length || data.length > 640 || encoder.encode(data).length > 640 || /[\x00-\x1f\x7f]/.test(data)) {
          leave();
          return browser.close(1008, "Send one line of up to 640 UTF-8 bytes at a time");
        }
        peer.pending = data;
        void tcp.send("PUT " + data + "\n").catch(failed);
      });
      const timeout = setTimeout(failed, 10000);
      try {
        await tcp.send("WATCH\nGET\n");
        if (await tcp.line() !== "WATCHING\n" || !peer.id) throw new Error("Missing WATCH");
        let initial = await tcp.line();
        // A PUT can land between WATCH and GET on a fragmented stream.
        // GET then includes that change, so consume the matching sender too.
        while (initial.startsWith("UPDATE ")) {
          peer.updates.shift();
          initial = await tcp.line();
        }
        if (initial !== "EMPTY\n" && !initial.startsWith("VALUE ")) throw new Error("Missing GET");
        peer.ready = true;
        send(peer, { type: "ready", id: peer.id, page: initial === "EMPTY\n" ? null : initial.slice(6, -1) });
        this.presence();
        void this.read(peer, tcp).catch(failed);
      } catch {
        failed();
      } finally {
        clearTimeout(timeout);
        this.joining = undefined;
      }
    }).catch(() => browser.close(1011, "Cannot connect"));
    return response;
  }

  private async read(peer: Peer, tcp: ReturnType<typeof lineClient>) {
    while (this.peers.has(peer)) {
      const reply = await tcp.line();
      if (reply.startsWith("UPDATE ")) {
        send(peer, { type: "message", via: "UPDATE", from: peer.updates.shift(), text: reply.slice(7, -1) });
      } else if (reply === "OK\n" && peer.pending !== undefined) {
        send(peer, { type: "message", via: "OK", from: peer.id, text: peer.pending });
        peer.pending = undefined;
      } else {
        throw new Error("Unexpected reply");
      }
    }
  }
}
