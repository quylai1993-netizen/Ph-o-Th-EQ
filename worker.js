// Máy chủ phòng chơi Pháo Thủ Đại Chiến.
// Chỉ chuyển tin giữa các máy trong cùng phòng, không lưu dữ liệu người chơi.
import { DurableObject } from "cloudflare:workers";
import GAME from "./index.html"; // toàn bộ game nằm trong file này

const MAX = 16; // 10 người chơi, còn lại xem
const HOST_ONLY = new Set(["lob", "go", "st", "end", "crt"]);
const KEEP = new Set(["fire", "act", "ult", "pass", "crt"]); // gửi lại cho người vào giữa lượt
const RELAY = new Set([...HOST_ONLY, ...KEEP, "mv", "tk", "seat", "chr", "need"]);

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/api/ping") return new Response("phao-thu");
    const m = u.pathname.match(/^\/api\/phong\/([A-Z0-9]{4,8})$/);
    if (m) {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Cần WebSocket", { status: 426 });
      const o = req.headers.get("Origin");
      if (o && new URL(o).host !== u.host) return new Response("Sai nguồn", { status: 403 });
      return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    }
    if (u.pathname !== "/" && u.pathname !== "/index.html") return Response.redirect(u.origin + "/", 302);
    return new Response(GAME, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.p = new Map(); // id -> { ws, nm, seen }
    this.host = null;
    this.lob = this.go = this.st = null;
    this.log = [];
    this.timer = null;
  }
  async fetch(req) {
    const q = new URL(req.url).searchParams;
    const id = (q.get("id") || "").replace(/[^a-z0-9]/gi, "").slice(0, 16);
    const nm = (q.get("ten") || "Người chơi").slice(0, 14);
    if (!id) return new Response("Thiếu mã", { status: 400 });
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    if (!this.p.has(id) && this.p.size >= MAX) {
      ws.close(4001, "Phòng đầy");
      return new Response(null, { status: 101, webSocket: client });
    }
    const old = this.p.get(id);
    if (old) try { old.ws.close(4002, "Mở ở nơi khác"); } catch {}
    const me = { ws, nm, seen: Date.now() };
    this.p.set(id, me);
    if (!this.host || !this.p.has(this.host)) this.host = id;
    ws.send(JSON.stringify({ k: "hi", id, host: this.host, peers: this.peers(), lob: this.lob, go: this.go, st: this.st, log: this.log }));
    this.all({ k: "peers", host: this.host, peers: this.peers() }, id);
    ws.addEventListener("message", (e) => this.msg(id, me, e.data));
    const bye = () => { if (this.p.get(id) === me) this.leave(id); };
    ws.addEventListener("close", bye);
    ws.addEventListener("error", bye);
    this.timer ??= setInterval(() => this.check(), 4000);
    return new Response(null, { status: 101, webSocket: client });
  }
  peers() { return [...this.p].map(([id, x]) => ({ id, nm: x.nm })); }
  all(m, but) {
    const s = typeof m === "string" ? m : JSON.stringify(m);
    for (const [id, x] of this.p) if (id !== but) try { x.ws.send(s); } catch {}
  }
  msg(id, me, d) {
    me.seen = Date.now();
    if (typeof d !== "string" || d.length > 400000) return;
    if (d === "p") return;
    let m;
    try { m = JSON.parse(d); } catch { return; }
    if (!m || !RELAY.has(m.k) || (HOST_ONLY.has(m.k) && id !== this.host)) return;
    m.f = id;
    if (m.k === "lob") this.lob = m;
    if (m.k === "go") { this.go = m; this.st = null; this.log = []; }
    if (m.k === "st") { this.st = m; this.log = []; }
    if (m.k === "end") { this.go = this.st = null; this.log = []; }
    if (KEEP.has(m.k) && this.log.length < 80) this.log.push(m);
    this.all(m, id);
  }
  leave(id) {
    this.p.delete(id);
    if (this.host === id) this.host = this.p.keys().next().value ?? null;
    if (this.p.size) this.all({ k: "peers", host: this.host, peers: this.peers() });
    else {
      clearInterval(this.timer);
      this.timer = null;
      this.lob = this.go = this.st = null;
      this.log = [];
    }
  }
  check() { // máy im lặng quá lâu coi như rớt mạng
    const now = Date.now();
    for (const [id, x] of [...this.p]) if (now - x.seen > 16000) { try { x.ws.close(4003, "Mất kết nối"); } catch {} this.leave(id); }
  }
}
