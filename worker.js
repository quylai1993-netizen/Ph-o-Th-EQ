// Máy chủ phòng chơi Pháo Thủ Đại Chiến.
// 1) Phòng chơi: chuyển tin giữa các máy trong cùng phòng.
// 2) Tài khoản: tên + PIN, lịch sử trận, xếp hạng (lưu trong một phòng đặc biệt tên @tai-khoan).
import { DurableObject } from "cloudflare:workers";
import GAME from "./index.html"; // toàn bộ game nằm trong file này

const MAX = 40; // 10 người chơi và 30 khán giả
const HOST_ONLY = new Set(["lob", "go", "st", "end", "crt", "cz"]);
const KEEP = new Set(["fire", "act", "ult", "pass", "crt"]); // gửi lại cho người vào giữa lượt
const RELAY = new Set([...HOST_ONLY, ...KEEP, "mv", "tk", "seat", "chr", "need", "xem", "rd", "ci"]);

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
    if (u.pathname.startsWith("/api/tk/")) {
      const o = req.headers.get("Origin");
      if (req.method !== "POST" || !o || new URL(o).host !== u.host) return new Response("Không hợp lệ", { status: 403 });
      return env.ROOM.get(env.ROOM.idFromName("@tai-khoan")).fetch(req);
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
    this.cam = new Map(); // người bị chủ phòng mời ra -> tới lúc nào mới được vào lại
    this.lob = this.go = this.st = null;
    this.log = [];
    this.timer = null;
  }
  async fetch(req) {
    const duong = new URL(req.url).pathname;
    if (duong === "/noi-bo/luu") return Response.json((this.luu ??= new KhoLuu(this.ctx.storage)).lam(await req.json()));
    if (duong === "/noi-bo/cap" || duong.startsWith("/api/tk/")) {
      this.acc ??= new Accounts(this.ctx.storage.sql, this.ctx, this.env);
      return duong === "/noi-bo/cap" ? this.acc.xacNhan(req) : this.acc.handle(req);
    }
    const q = new URL(req.url).searchParams;
    const id = (q.get("id") || "").replace(/[^a-z0-9]/gi, "").slice(0, 16);
    const nm = (q.get("ten") || "Người chơi").slice(0, 30);
    if (!id) return new Response("Thiếu mã", { status: 400 });
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    if (!this.p.has(id) && this.p.size >= MAX && !this.dangChoi(id)) { // người đang chơi rớt mạng luôn vào lại được
      ws.close(4001, "Phòng đầy");
      return new Response(null, { status: 101, webSocket: client });
    }
    if (this.biCam("#" + id) || this.biCam(nm.toLowerCase())) {
      ws.close(4004, "Bị mời ra");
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
  peers() { return [...this.p].map(([id, x]) => ({ id, nm: x.nm, cap: x.cap, tb: x.tb, nv: x.nv })); }
  biCam(k) { const t = this.cam.get(k); if (t && t > Date.now()) return true; this.cam.delete(k); return false; }
  moiRa(id) {
    const x = this.p.get(id);
    if (!x) return;
    const toi = Date.now() + 5 * PHUT;
    this.cam.set("#" + id, toi);
    if (x.cap !== undefined) this.cam.set(x.nm.toLowerCase(), toi); // tên đã xác nhận bằng tài khoản
    try { x.ws.close(4004, "Bị mời ra"); } catch {}
    this.leave(id);
  }
  coGhe(m, id) { return !!m && Array.isArray(m.sl) && m.sl.some((q) => q && q.pid === id); }
  dangChoi(id) { return this.coGhe(this.go, id); }
  // hỏi phòng tài khoản xem người này đúng là ai, cấp bậc gì
  async nhanDien(id, me, the) {
    if (Date.now() - (me.hoi || 0) < 3000 || typeof the !== "string" || the.length > 100) return;
    me.hoi = Date.now();
    try {
      const r = await this.env.ROOM.get(this.env.ROOM.idFromName("@tai-khoan")).fetch("https://noi-bo/noi-bo/cap", { method: "POST", body: the });
      const u = r.ok && (await r.json());
      if (!u || this.p.get(id) !== me) return;
      if (this.biCam(u.ten.toLowerCase())) { me.nm = u.ten; me.cap = u.cap; try { me.ws.close(4004, "Bị mời ra"); } catch {} return this.leave(id); }
      me.nm = u.ten; me.cap = u.cap; me.tb = u.tb; me.nv = u.nv;
      this.all({ k: "peers", host: this.host, peers: this.peers() });
    } catch (e) { console.error(e); }
  }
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
    if (m && m.k === "the") return void this.nhanDien(id, me, m.the);
    if (m && m.k === "kick") { if (id === this.host && typeof m.id === "string" && m.id !== id) this.moiRa(m.id); return; }
    if (m && m.k === "tk") { // chat, biểu cảm: tối đa 30 ký tự, 8 tin mỗi 10 giây
      const now = Date.now();
      me.tin = (me.tin || []).filter((t) => now - t < 10000);
      if (me.tin.length >= 8) return;
      me.tin.push(now);
      m = { k: "tk", n: m.n | 0, i: m.i === undefined ? undefined : m.i | 0, e: m.e === undefined ? undefined : m.e | 0, g: m.g === undefined ? undefined : m.g | 0, to: m.to === undefined ? undefined : m.to | 0, s: typeof m.s === "string" ? [...m.s.replace(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")].slice(0, 30).join("") : undefined };
    }
    if (!m || !RELAY.has(m.k) || (HOST_ONLY.has(m.k) && id !== this.host)) return;
    // khán giả chỉ xem và chat, không gửi được lệnh bắn hay di chuyển
    if (this.go && id !== this.host && (KEEP.has(m.k) || m.k === "mv" || m.k === "ci") && !this.dangChoi(id)) return;
    m.f = id;
    if (m.k === "lob") this.lob = m;
    if (m.k === "go") { this.go = m; this.st = null; this.log = []; }
    if (m.k === "st") { this.st = m; this.log = []; }
    if (m.k === "end") { this.go = this.st = null; this.log = []; }
    if (m.k === "ci") { // chế độ Crazy: thao tác chỉ gửi cho chủ phòng, chủ phòng gom lại thành khung "cz"
      const h = this.p.get(this.host);
      if (h) try { h.ws.send(JSON.stringify(m)); } catch {}
      return;
    }
    if (KEEP.has(m.k) && this.log.length < 80) this.log.push(m);
    if (m.k === "cz" && this.log.length < 240) this.log.push(m);
    this.all(m, id);
  }
  leave(id) {
    this.p.delete(id);
    if (this.host === id) { // ưu tiên giao phòng cho người đang có ghế chơi
      const L = [...this.p.keys()];
      this.host = L.find((x) => this.coGhe(this.go || this.lob, x)) ?? L[0] ?? null;
    }
    if (this.p.size) this.all({ k: "peers", host: this.host, peers: this.peers() });
    else {
      clearInterval(this.timer);
      this.timer = null;
      this.lob = this.go = this.st = null;
      this.log = [];
      this.cam.clear();
    }
  }
  check() { // máy im lặng quá lâu coi như rớt mạng
    const now = Date.now();
    for (const [id, x] of [...this.p]) if (now - x.seen > 16000) { try { x.ws.close(4003, "Mất kết nối"); } catch {} this.leave(id); }
  }
}

/* ===== TÀI KHOẢN ===== */
const QUAN_TRI = "Quinn"; // tài khoản mang tên này luôn là quản trị, và chỉ một mình tên này
// tài khoản quản trị có sẵn, không cần tạo. Ở đây chỉ có PIN đã băm; đổi PIN trong game thì PIN mới được giữ
const QT_PIN = { muoi: "a611ccde75d638f1686f93ef92f7056c", bam: "68e5f71e3f933f770b1167791fd4174f7784d7a959b68c46b141fece917dfa38" };
const PHUT = 60000, NGAY = 86400000, GIU = 1000; // giữ chi tiết 1000 trận gần nhất mỗi người, còn tổng số trận và KPI thì giữ mãi
const hex = (b) => [...new Uint8Array(b)].map((v) => v.toString(16).padStart(2, "0")).join("");
const rnd = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (t) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
// PIN không lưu nguyên văn, chỉ lưu kết quả mã hóa một chiều kèm muối riêng từng người
async function hashPin(pin, salt) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256));
}
const eq = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const int = (v, a, b) => Math.max(a, Math.min(b, Math.round(Number(v)) || 0));
const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").slice(0, n);
// ----- cấp bậc: 20 bậc, từ Intern tới Chairman (phải khớp bảng BAC trong index.html) -----
const VN = () => Math.floor((Date.now() + 7 * 3600000) / NGAY); // ngày theo giờ Việt Nam
// mỗi bậc: [chức thứ mấy, KPI cần có]
// từ Assistant Manager trở lên, mỗi bậc cần thêm lượng KPI gấp 3 lần trước đây
const BAC = [[0, 0], [1, 100], [1, 180], [2, 240], [2, 300], [2, 400], [3, 520], [3, 650], [3, 800], [4, 1340], [4, 2000], [4, 2750], [5, 4400], [5, 5900], [6, 8000], [6, 10400], [7, 13400], [7, 17000], [8, 22400], [9, 28400]];
const BAC_CU = [0, 100, 180, 240, 300, 400, 520, 650, 800, 980, 1200, 1450, 2000, 2500, 3200, 4000, 5000, 6200, 8000, 10000]; // mức cũ, chỉ dùng để giữ cấp cho người đã đạt
const capCu = (kpi) => { let k = 0; while (k < BAC_CU.length - 1 && kpi >= BAC_CU[k + 1]) k++; return k; };
// lên bậc chỉ cần đủ KPI
// giu: cấp đã đạt trước khi nâng mức KPI, không bao giờ bị tụt dưới cấp này
const capCua = (u) => { let k = 0; while (k < BAC.length - 1 && u.kpi >= BAC[k + 1][1]) k++; return Math.max(k, Math.min(BAC.length - 1, u.giu | 0)); };
// ----- cửa hàng: giá từng món (xu). Chữ đầu là ô: s vũ khí, a áo, g giày, m đeo lưng, n nón, q quần, c áo choàng, t thắt lưng, k kính. Tên và tác dụng nằm ở bảng SHOP trong index.html -----
const GIA = { s1: 80, s2: 230, s3: 500, s4: 870, s5: 1400, s6: 2330, a1: 70, a2: 300, a3: 730, a4: 1670, g1: 70, g2: 300, g3: 800, m1: 130, m2: 330, m3: 870,
  s7: 370, s8: 630, s9: 730, s10: 1130, s11: 970, s12: 1800, a5: 230, a6: 500, a7: 1070, g4: 200, g5: 570, g6: 630, m5: 500, m6: 600, m7: 700,
  n1: 50, n2: 100, n3: 200, n4: 300, n5: 500, n6: 730, n7: 1270, q1: 70, q2: 230, q3: 400, q4: 770, q5: 1400,
  c1: 100, c2: 300, c3: 600, c4: 430, c5: 1000, c6: 1500, t1: 50, t2: 270, t3: 530, t4: 630, t5: 1170, k1: 70, k2: 150, k3: 330, k4: 800, k5: 1200,
  // 6 bộ siêu ngầu và 12 phụ kiện
  s13: 180, s14: 470, s15: 930, s16: 1870, s17: 3270, s18: 5600,
  n8: 100, n9: 250, n10: 470, n11: 930, n12: 1630, n13: 2800,
  a8: 130, a9: 330, a10: 670, a11: 1330, a12: 2330, a13: 4000,
  q6: 50, q7: 120, q8: 230, q9: 470, q10: 820, q11: 1400,
  g7: 50, g8: 120, g9: 230, g10: 470, g11: 820, g12: 1400,
  t6: 30, t7: 70, t8: 130, t9: 270, t10: 470, t11: 800,
  c7: 120, c8: 320, c9: 670, c10: 1330, c11: 2330, c12: 4000,
  k6: 270, k7: 500, k8: 1000, k9: 1670, k10: 3000, k11: 5000,
  m8: 330, m9: 830, m10: 1670, m11: 3000, m12: 5000, m13: 8330,
  // đồ theo dòng máy
  s19: 800, s20: 1070, s21: 4000, m14: 2500, n14: 600, g13: 930, s22: 2170, s23: 2830, n15: 870, k12: 1400, t12: 430, m15: 2000, s24: 3170, s25: 1600, s26: 670, s27: 4670, g14: 500, g15: 730, m16: 1830, m17: 2670, m18: 9330, n16: 1000, t13: 1270, t14: 300, a14: 800, a15: 1500, a16: 1800, a17: 1400, q12: 500, q13: 600, q14: 800, q15: 700 };
const XU_THEM = { t5: 10 }; // món nào đang mặc thì được thêm bao nhiêu % xu sau trận
const O_DO = ["s", "a", "g", "m", "n", "q", "c", "t", "k"]; // chỉ được thêm vào cuối, vì dữ liệu cũ lưu theo thứ tự này
// Áo choàng Chairman từng là m4, nay nằm ở ô áo choàng với mã c6
const doiMa = (co, mac) => [co.map((m) => (m === "m4" ? "c6" : m)), mac[3] === 4 && !mac[6] ? O_DO.map((_, i) => (i === 3 ? 0 : i === 6 ? 6 : mac[i] | 0)) : mac];
const macDung = (mac, co) => O_DO.map((o, i) => (co.includes(o + mac?.[i]) ? mac[i] | 0 : 0)); // chỉ mặc được món đã mua
class Loi extends Error { constructor(m, s = 400) { super(m); this.s = s; } }

// NÂNG CẤP MÀ KHÔNG MẤT DỮ LIỆU: dữ liệu nằm trên Cloudflare, không nằm trong file này.
// Khi sửa code: chỉ THÊM cột hoặc bảng, không xóa, không đổi tên bảng, cột, lớp Room, "@tai-khoan"; trong wrangler.jsonc giữ nguyên name và migrations.
const COT = ["qt", "pho", "nv", "tao", "tran", "thang", "ptran", "pthang", "st", "qdung", "qtong", "kpi", "ngay", "kmay", "tdau", "xu", "giu"];
// số trận mới giữa hai lần ghi: cùng nhân vật thì tính hết, đã đổi nhân vật thì chia đôi
const chiaNv = (a, t, nv, tran) => { const n = tran - (t?.tran || 0); if (n <= 0) return; const L = [t ? t.nv : nv, nv]; for (const i of L) if (Number.isInteger(i) && i >= 0 && i < 8) a[i] += n / 2; };
// Kho sao lưu tự động: nằm ở phòng đặc biệt "@sao-luu", tách hẳn khỏi nơi chứa tài khoản
class KhoLuu {
  constructor(kho) {
    this.kho = kho; this.sql = kho.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS ban(id INTEGER PRIMARY KEY, n INTEGER NOT NULL, xong INTEGER NOT NULL DEFAULT 0)"); // id là thời điểm sao lưu
    this.sql.exec("CREATE TABLE IF NOT EXISTS muc(ban INTEGER NOT NULL, stt INTEGER NOT NULL, nd TEXT NOT NULL, PRIMARY KEY(ban, stt)) WITHOUT ROWID");
  }
  lam(b) {
    const s = this.sql;
    if (b.viec === "them") {
      this.kho.transactionSync(() => {
        s.exec("INSERT OR IGNORE INTO ban(id, n) VALUES(?, 0)", b.ban);
        for (const x of b.ds) {
          let t = JSON.stringify(x);
          while (t.length > 6e5 && x.ls.length) { x.ls = x.ls.slice(Math.ceil(x.ls.length / 4)); t = JSON.stringify(x); }
          s.exec("INSERT INTO muc SELECT ?, COALESCE(MAX(stt), 0) + 1, ? FROM muc WHERE ban = ?", b.ban, t, b.ban);
        }
        s.exec("UPDATE ban SET n = n + ? WHERE id = ?", b.ds.length, b.ban);
      });
    } else if (b.viec === "xong") {
      this.kho.transactionSync(() => {
        s.exec("UPDATE ban SET xong = 1 WHERE id = ?", b.ban);
        // giữ: 3 bản mới nhất, bản cuối của mỗi ngày trong 14 ngày có chơi, và bản nhiều tài khoản nhất
        const L = s.exec("SELECT id, n FROM ban WHERE xong = 1 ORDER BY id DESC").toArray(), ngay = new Set(), giu = new Set();
        L.forEach((x, i) => { const d = Math.floor((x.id + 7 * 3600000) / NGAY); if (i < 3 || (!ngay.has(d) && ngay.size < 14)) giu.add(x.id); ngay.add(d); });
        if (L.length) giu.add(L.reduce((a, x) => (x.n > a.n ? x : a)).id);
        for (const { id, xong } of s.exec("SELECT id, xong FROM ban").toArray()) if (!giu.has(id) && (xong || id < b.ban)) { s.exec("DELETE FROM muc WHERE ban = ?", id); s.exec("DELETE FROM ban WHERE id = ?", id); }
      });
    } else if (b.viec === "ds") return s.exec("SELECT id, n FROM ban WHERE xong = 1 ORDER BY id DESC").toArray();
    else if (b.viec === "nv") { // ước số trận theo nhân vật: nhân vật và số trận của từng người qua các bản sao lưu
      const d = {}, cu = {};
      for (const r of s.exec("SELECT json_extract(m.nd, '$.ten') ten, json_extract(m.nd, '$.nv') nv, json_extract(m.nd, '$.tran') tran FROM muc m JOIN ban b ON b.id = m.ban WHERE b.xong = 1 ORDER BY m.ban, m.stt")) {
        const k = String(r.ten).toLowerCase(), n = r.tran | 0, t = cu[k], a = d[k] ??= Array(8).fill(0);
        chiaNv(a, t, r.nv, n); cu[k] = { nv: r.nv, tran: n };
      }
      return Object.keys(d).map((k) => ({ k, d: d[k], cuoi: cu[k] }));
    } else if (b.viec === "lay") return s.exec("SELECT stt, nd FROM muc WHERE ban = ? AND stt > ? ORDER BY stt LIMIT 20", b.ban, b.tu).toArray();
    return { ok: true };
  }
}
let dauGame = 0; // đổi khi game được nâng cấp
const dau = () => { if (!dauGame) { let h = 5381; for (let i = 0; i < GAME.length; i++) h = (h * 33 ^ GAME.charCodeAt(i)) | 0; dauGame = h || 1; } return dauGame; };
class Accounts {
  constructor(sql, ctx, env) {
    this.sql = sql; this.ctx = ctx; this.env = env;
    this.ip = new Map(); // chống dò PIN, chỉ giữ trong bộ nhớ
    sql.exec(`CREATE TABLE IF NOT EXISTS nguoi(id INTEGER PRIMARY KEY AUTOINCREMENT, khoa TEXT UNIQUE NOT NULL, ten TEXT NOT NULL, muoi TEXT NOT NULL, pin TEXT NOT NULL, qt INTEGER NOT NULL DEFAULT 0, tao INTEGER NOT NULL, sai INTEGER NOT NULL DEFAULT 0, khoaden INTEGER NOT NULL DEFAULT 0,
      tran INTEGER NOT NULL DEFAULT 0, thang INTEGER NOT NULL DEFAULT 0, ptran INTEGER NOT NULL DEFAULT 0, pthang INTEGER NOT NULL DEFAULT 0, st INTEGER NOT NULL DEFAULT 0, qdung INTEGER NOT NULL DEFAULT 0, qtong INTEGER NOT NULL DEFAULT 0, qe TEXT NOT NULL DEFAULT '{}')`);
    sql.exec(`CREATE TABLE IF NOT EXISTS phien(the TEXT PRIMARY KEY, nguoi INTEGER NOT NULL, het INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS tran(id INTEGER PRIMARY KEY AUTOINCREMENT, nguoi INTEGER NOT NULL, ma TEXT NOT NULL, luc INTEGER NOT NULL, kq INTEGER NOT NULL, nd TEXT NOT NULL, UNIQUE(nguoi, ma))`);
    // bản cũ chưa có cột KPI: thêm cột và quy đổi thành tích đã có
    if (!sql.exec("SELECT name FROM pragma_table_info('nguoi') WHERE name = 'kpi'").toArray().length) {
      for (const c of ["kpi", "ngay", "kmay", "tdau"]) sql.exec(`ALTER TABLE nguoi ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
      sql.exec("UPDATE nguoi SET kpi = tran * 20 + (thang - pthang) * 10 + pthang * 40 + qdung * 3");
    }
    // phó quản trị: do Quinn cấp, chỉ được đặt lại PIN và mở khóa cho người thường
    if (!sql.exec("SELECT name FROM pragma_table_info('nguoi') WHERE name = 'pho'").toArray().length) sql.exec("ALTER TABLE nguoi ADD COLUMN pho INTEGER NOT NULL DEFAULT 0");
    // nhân vật của tài khoản: 0 đến 7, -1 là chưa chọn (tài khoản cũ)
    if (!sql.exec("SELECT name FROM pragma_table_info('nguoi') WHERE name = 'nv'").toArray().length) sql.exec("ALTER TABLE nguoi ADD COLUMN nv INTEGER NOT NULL DEFAULT -1");
    // tiền thưởng và đồ đã mua: người chơi cũ được quy đổi 1 KPI = 1 xu
    if (!sql.exec("SELECT name FROM pragma_table_info('nguoi') WHERE name = 'xu'").toArray().length) {
      sql.exec("ALTER TABLE nguoi ADD COLUMN co TEXT NOT NULL DEFAULT '[]'");
      sql.exec("ALTER TABLE nguoi ADD COLUMN mac TEXT NOT NULL DEFAULT '[0,0,0,0]'");
      sql.exec("ALTER TABLE nguoi ADD COLUMN xu INTEGER NOT NULL DEFAULT 0");
      sql.exec("UPDATE nguoi SET xu = kpi");
    }
    // một lần: trước đây lên bậc còn cần câu QE và trận thắng người; nay bỏ, ai được lên thêm bậc thì nhận bù xu thưởng
    sql.exec("CREATE TABLE IF NOT EXISTS daxong(viec TEXT PRIMARY KEY)");
    if (!sql.exec("SELECT viec FROM daxong WHERE viec = 'chikpi'").toArray().length) {
      const DK = [[0, 0], [3, 0], [8, 0], [20, 2], [40, 5], [70, 10], [110, 18], [160, 30], [230, 50], [300, 75]];
      for (const u of sql.exec("SELECT id, kpi, qdung, pthang FROM nguoi").toArray()) {
        const moi = capCu(u.kpi); let c = 0, x = 0;
        while (c < moi && u.qdung >= DK[BAC[c + 1][0]][0] && u.pthang >= DK[BAC[c + 1][0]][1]) c++;
        for (let i = c + 1; i <= moi; i++) x += 50 * i;
        if (x) sql.exec("UPDATE nguoi SET xu = xu + ? WHERE id = ?", x, u.id);
      }
      sql.exec("INSERT INTO daxong VALUES('chikpi')");
    }
    // một lần: nâng mức KPI từ Manager trở lên. Ai đã đạt cấp nào thì giữ nguyên cấp đó
    if (!sql.exec("SELECT name FROM pragma_table_info('nguoi') WHERE name = 'giu'").toArray().length) {
      sql.exec("ALTER TABLE nguoi ADD COLUMN giu INTEGER NOT NULL DEFAULT 0");
      for (const u of sql.exec("SELECT id, kpi FROM nguoi WHERE kpi > 0").toArray()) sql.exec("UPDATE nguoi SET giu = ? WHERE id = ?", capCu(u.kpi), u.id);
      sql.exec("UPDATE nguoi SET kmay = kmay / 3"); // giới hạn đấu máy trong ngày cũng đổi từ 150 thành 50
    }
    if (!sql.exec("SELECT viec FROM daxong WHERE viec = 'aochoang'").toArray().length) {
      for (const u of sql.exec("SELECT id, co, mac FROM nguoi WHERE co LIKE '%m4%'").toArray()) {
        const [co, mac] = doiMa(JSON.parse(u.co), JSON.parse(u.mac));
        sql.exec("UPDATE nguoi SET co = ?, mac = ? WHERE id = ?", JSON.stringify(co), JSON.stringify(macDung(mac, co)), u.id);
      }
      sql.exec("INSERT INTO daxong VALUES('aochoang')");
    }
    // quà quản trị tặng: mỗi dòng là một lần tặng, xem = 1 là người nhận đã bấm nhận. Xu được cộng ngay lúc tặng
    sql.exec("CREATE TABLE IF NOT EXISTS tin(id INTEGER PRIMARY KEY AUTOINCREMENT, ma TEXT UNIQUE, nguoi INTEGER NOT NULL, xu INTEGER NOT NULL, loi TEXT NOT NULL DEFAULT '', luc INTEGER NOT NULL, xem INTEGER NOT NULL DEFAULT 0)");
    // quà một lần: tặng người chơi Pha 500 xu vì đã báo lỗi mất hình. Chỉ cộng đúng một lần dù tải lại file bao nhiêu lần
    if (!sql.exec("SELECT viec FROM daxong WHERE viec = 'tangpha500'").toArray().length && sql.exec("SELECT id FROM nguoi WHERE khoa = 'pha'").toArray().length) {
      sql.exec("UPDATE nguoi SET xu = xu + 500 WHERE khoa = 'pha'");
      sql.exec("INSERT INTO daxong VALUES('tangpha500')");
    }
    // báo cho Pha biết về 500 xu ở trên, một lần (không cộng thêm xu)
    if (sql.exec("SELECT viec FROM daxong WHERE viec = 'tangpha500'").toArray().length && !sql.exec("SELECT viec FROM daxong WHERE viec = 'tinpha500'").toArray().length) {
      sql.exec("INSERT INTO tin(nguoi, xu, loi, luc) SELECT id, 500, 'Cảm ơn bạn đã báo lỗi mất hình!', ? FROM nguoi WHERE khoa = 'pha'", Date.now());
      sql.exec("INSERT INTO daxong VALUES('tinpha500')");
    }
    const k = QUAN_TRI.toLowerCase();
    // chỉ chạy đúng một lần: tạo tài khoản quản trị, hoặc đặt lại PIN nếu tên này đã có người tạo trước
    sql.exec("CREATE TABLE IF NOT EXISTS daxong(viec TEXT PRIMARY KEY)");
    if (!sql.exec("SELECT viec FROM daxong WHERE viec = 'quantri'").toArray().length) {
      sql.exec("INSERT INTO nguoi(khoa, ten, muoi, pin, qt, tao) VALUES(?,?,?,?,1,?) ON CONFLICT(khoa) DO UPDATE SET ten = excluded.ten, muoi = excluded.muoi, pin = excluded.pin, sai = 0, khoaden = 0", k, QUAN_TRI, QT_PIN.muoi, QT_PIN.bam, Date.now());
      sql.exec("DELETE FROM phien WHERE nguoi = (SELECT id FROM nguoi WHERE khoa = ?)", k);
      sql.exec("INSERT INTO daxong VALUES('quantri')");
    }
    if (sql.exec("SELECT id FROM nguoi WHERE qt <> (khoa = ?) LIMIT 1", k).toArray().length) sql.exec("UPDATE nguoi SET qt = (khoa = ?)", k);
  }
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0]; }
  limit(req, kind, max, ms) {
    const k = kind + (req.headers.get("cf-connecting-ip") || "?"), now = Date.now();
    if (this.ip.size > 5000) this.ip.clear();
    const L = (this.ip.get(k) || []).filter((t) => now - t < ms);
    if (L.length >= max) throw new Loi("Thử quá nhiều lần. Đợi ít phút rồi thử lại.", 429);
    L.push(now); this.ip.set(k, L);
  }
  async handle(req) {
    try {
      const t = await req.text();
      if (t.length > (req.url.endsWith("/khoiphuc") ? 2e6 : 8000)) throw new Loi("Dữ liệu quá dài", 413);
      let b; try { b = JSON.parse(t); } catch { throw new Loi("Dữ liệu không đúng"); }
      if (!b || typeof b !== "object") throw new Loi("Dữ liệu không đúng");
      const F = { tao: "tao", vao: "vao", toi: "toi", tran: "luu", bxh: "bxh", pin: "doiPin", ra: "ra", xoa: "xoa", datlai: "datLai", ds: "danhSach", nv: "doiNv", mokhoa: "moKhoa", quyen: "quyen", saoluu: "saoLuu", khoiphuc: "khoiPhuc", khoiphuctd: "khoiPhucTuDong", kho: "xemKho", mua: "mua", mac: "macDo", xoanguoi: "xoaNguoi", tang: "tangXu", tin: "xemTin", nhantin: "nhanTin", xem: "xemNguoi" }, k = new URL(req.url).pathname.slice(8), f = Object.hasOwn(F, k) && F[k];
      if (!f) throw new Loi("Không có chức năng này", 404);
      this.tuLuu();
      await (this.nvDoi ??= this.nvMot().catch((e) => { console.error("Chưa tính được nhân vật hay chơi", e); }));
      return Response.json(await this[f](b, req), { headers: { "cache-control": "no-store" } });
    } catch (e) {
      if (e instanceof Loi) return Response.json({ loi: e.message }, { status: e.s });
      console.error(e);
      return Response.json({ loi: "Máy chủ gặp lỗi, thử lại sau." }, { status: 500 });
    }
  }
  // một lần: tài khoản đang có được đặt nhân vật mặc định là nhân vật đã chơi nhiều nhất
  async nvMot() {
    const xong = () => this.sql.exec("SELECT viec FROM daxong WHERE viec = 'nvnhieu'").toArray().length;
    if (xong()) return;
    const L = await this.goiKho({ viec: "nv" });
    if (xong()) return;
    this.ctx.storage.transactionSync(() => {
      for (const x of L) {
        const u = this.one("SELECT id, nv, tran FROM nguoi WHERE khoa = ?", x.k); if (!u) continue;
        chiaNv(x.d, x.cuoi, u.nv, u.tran);
        const m = Math.max(...x.d);
        if (m > (x.d[u.nv] || 0)) this.sql.exec("UPDATE nguoi SET nv = ? WHERE id = ?", x.d.indexOf(m), u.id);
      }
      this.sql.exec("INSERT INTO daxong VALUES('nvnhieu')");
    });
  }
  // tự sao lưu: lần đầu có người dùng trong ngày, và lần đầu sau mỗi lần nâng cấp
  tuLuu() {
    const moc = "luu " + VN() + " " + dau(), now = Date.now();
    if (this.moc === moc || now < (this.thuLai || 0)) return;
    this.thuLai = now + 10 * PHUT; // lỗi thì 10 phút sau thử lại
    if (this.sql.exec("SELECT viec FROM daxong WHERE viec = ?", moc).toArray().length) { this.moc = moc; return; }
    this.ctx.waitUntil((async () => {
      let tu = 0;
      do { const r = this.trang(tu); if (r.ds.length) await this.goiKho({ viec: "them", ban: now, ds: r.ds }); tu = r.tiep; } while (tu);
      await this.goiKho({ viec: "xong", ban: now });
      this.sql.exec("DELETE FROM daxong WHERE viec LIKE 'luu %'");
      this.sql.exec("INSERT INTO daxong VALUES(?)", moc);
      this.moc = moc;
    })().catch((e) => console.error("Sao lưu tự động lỗi", e)));
  }
  async goiKho(b) {
    const r = await this.env.ROOM.get(this.env.ROOM.idFromName("@sao-luu")).fetch("https://noi-bo/noi-bo/luu", { method: "POST", body: JSON.stringify(b) });
    if (!r.ok) throw new Error("Kho sao lưu trả về " + r.status);
    return r.json();
  }
  ten(v) {
    const n = String(v ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
    if (!/^[\p{L}\p{M}\p{N} ._-]{2,30}$/u.test(n) || !/[\p{L}\p{N}]/u.test(n)) throw new Loi("Tên dài 2 đến 30 ký tự, chỉ gồm chữ, số, dấu cách, chấm, gạch.");
    return n;
  }
  pinMoi(v) {
    const p = String(v ?? "");
    if (!/^\d{6}$/.test(p)) throw new Loi("PIN phải có đúng 6 chữ số.");
    if (/^(\d)\1{5}$/.test(p) || "0123456789".includes(p) || "9876543210".includes(p)) throw new Loi("PIN này dễ đoán quá, chọn số khác nhé.");
    return p;
  }
  async phien(id) {
    const the = rnd(24), now = Date.now();
    this.sql.exec("DELETE FROM phien WHERE het < ?", now);
    this.sql.exec("INSERT INTO phien VALUES(?,?,?)", await sha(the), id, now + 90 * NGAY);
    return the;
  }
  async ai(b) {
    const u = this.one("SELECT n.* FROM phien p JOIN nguoi n ON n.id = p.nguoi WHERE p.the = ? AND p.het > ?", await sha(String(b.the ?? "")), Date.now());
    if (!u) throw new Loi("Phiên đăng nhập đã hết. Đăng nhập lại nhé.", 401);
    return u;
  }
  async dungPin(u, pin) { // kiểm tra PIN, sai 5 lần thì khóa 10 phút
    const now = Date.now();
    if (u.khoaden > now) throw new Loi("Nhập sai nhiều lần, tài khoản tạm khóa " + Math.ceil((u.khoaden - now) / PHUT) + " phút.", 429);
    // tính lần sai trước khi so, để gửi dồn nhiều yêu cầu cùng lúc cũng không lách được
    this.sql.exec("UPDATE nguoi SET sai = sai + 1 WHERE id = ?", u.id);
    if (this.one("SELECT sai FROM nguoi WHERE id = ?", u.id).sai >= 5) this.sql.exec("UPDATE nguoi SET sai = 0, khoaden = ? WHERE id = ?", now + 10 * PHUT, u.id);
    if (!eq(await hashPin(String(pin ?? "").slice(0, 20), u.muoi), u.pin)) return false;
    this.sql.exec("UPDATE nguoi SET sai = 0, khoaden = 0 WHERE id = ?", u.id);
    return true;
  }
  async tao(b, req) {
    const ten = this.ten(b.ten), khoa = ten.toLowerCase(), pin = this.pinMoi(b.pin);
    if (!/^[A-Za-z0-9 ._-]+$/.test(ten)) throw new Loi("Tên tài khoản phải viết không dấu, ví dụ Nguyen An.");
    this.limit(req, "tao", 20, 60 * PHUT);
    const nv = b.nv === undefined ? -1 : int(b.nv, 0, 7);
    const muoi = rnd(16), h = await hashPin(pin, muoi);
    if (this.one("SELECT id FROM nguoi WHERE khoa = ?", khoa)) throw new Loi("Tên này có người dùng rồi. Chọn tên khác, hoặc bấm Đăng nhập nếu là của bạn.", 409);
    const qt = khoa === QUAN_TRI.toLowerCase() ? 1 : 0;
    const { id } = this.one("INSERT INTO nguoi(khoa, ten, muoi, pin, qt, tao, nv) VALUES(?,?,?,?,?,?,?) RETURNING id", khoa, ten, muoi, h, qt, Date.now(), nv);
    return { the: await this.phien(id), ten, nv, qt: !!qt };
  }
  async vao(b, req) {
    this.limit(req, "vao", 40, 10 * PHUT);
    const u = this.one("SELECT * FROM nguoi WHERE khoa = ?", this.ten(b.ten).toLowerCase());
    if (!u || !(await this.dungPin(u, b.pin))) throw new Loi("Sai tên hoặc PIN.", 401);
    return { the: await this.phien(u.id), ten: u.ten, nv: u.nv, qt: !!u.qt };
  }
  async doiNv(b) {
    const u = await this.ai(b);
    this.sql.exec("UPDATE nguoi SET nv = ? WHERE id = ? AND nv < 0", int(b.nv, 0, 7), u.id); // nhân vật chọn một lần khi tạo tài khoản
    return { ok: true };
  }
  hang(id) { // đứng thứ mấy theo KPI, trên tổng số người đã có KPI
    const u = this.one("SELECT kpi FROM nguoi WHERE id = ?", id), tong = this.one("SELECT COUNT(*) n FROM nguoi WHERE kpi > 0").n;
    return { top: u.kpi > 0 ? 1 + this.one("SELECT COUNT(*) n FROM nguoi WHERE kpi > ? OR (kpi = ? AND id < ?)", u.kpi, u.kpi, id).n : 0, tong };
  }
  khoCua(id) { const u = this.one("SELECT xu, co, mac FROM nguoi WHERE id = ?", id); return { xu: u.xu, co: JSON.parse(u.co), tb: JSON.parse(u.mac) }; }
  async xemKho(b) { const u = await this.ai(b); return { ...this.khoCua(u.id), gia: GIA }; }
  async mua(b) {
    const { id } = await this.ai(b), m = String(b.mon);
    if (!Object.hasOwn(GIA, m)) throw new Loi("Không có món này.", 404);
    const k = this.khoCua(id); // đọc lại rồi trừ tiền liền một mạch, bấm đúp cũng không bị trừ hai lần
    if (k.co.includes(m)) throw new Loi("Bạn đã có món này rồi.", 409);
    if (k.xu < GIA[m]) throw new Loi("Chưa đủ xu, còn thiếu " + (GIA[m] - k.xu) + " xu.", 402);
    k.co.push(m); k.tb[O_DO.indexOf(m[0])] = +m.slice(1);
    this.sql.exec("UPDATE nguoi SET xu = xu - ?, co = ?, mac = ? WHERE id = ?", GIA[m], JSON.stringify(k.co), JSON.stringify(macDung(k.tb, k.co)), id);
    return this.khoCua(id);
  }
  async macDo(b) {
    const { id } = await this.ai(b), k = this.khoCua(id);
    this.sql.exec("UPDATE nguoi SET mac = ? WHERE id = ?", JSON.stringify(macDung(Array.isArray(b.tb) ? b.tb : [], k.co)), id);
    return this.khoCua(id);
  }
  async xacNhan(req) {
    try { const u = await this.ai({ the: await req.text() }); return Response.json({ ten: u.ten, cap: capCua(u), tb: JSON.parse(u.mac), nv: u.nv }); } catch { return new Response("", { status: 401 }); }
  }
  async toi(b) {
    const u = await this.ai(b);
    return {
      ...this.hang(u.id), ten: u.ten, nv: u.nv, qt: !!u.qt, pho: !!u.pho, cap: capCua(u), xu: u.xu, tb: JSON.parse(u.mac), kpi: u.kpi, tao: u.tao, tran: u.tran, thang: u.thang, ptran: u.ptran, pthang: u.pthang, st: u.st, qdung: u.qdung, qtong: u.qtong, qe: JSON.parse(u.qe),
      ls: this.sql.exec("SELECT luc, kq, nd FROM tran WHERE nguoi = ? ORDER BY luc DESC LIMIT 50", u.id).toArray().map((r) => ({ luc: r.luc, kq: r.kq, ...JSON.parse(r.nd) })),
    };
  }
  async luu(b, req) {
    const u = await this.ai(b), m = b.t || {}, ma = str(m.ma, 60), now = Date.now(), cu = capCua(u);
    this.limit(req, "luu" + u.id, 60, 60 * PHUT);
    const topCu = this.hang(u.id).top;
    if (!ma) throw new Loi("Thiếu mã trận");
    const kq = int(m.kq, -1, 1), nguoi = m.nguoi === true;
    const nd = { map: str(m.map, 30), mode: str(m.mode, 30), luat: str(m.luat, 20), phe: (Array.isArray(m.phe) ? m.phe : []).slice(0, 10).map((x) => str(x, 30)), st: int(m.st, 0, 9999), ha: int(m.ha, 0, 20), luot: int(m.luot, 0, 999), qd: int(m.qd, 0, 200), qt: int(m.qt, 0, 200) };
    nd.qd = Math.min(nd.qd, nd.qt);
    const luc = int(m.luc, now - 30 * NGAY, now);
    if (this.one("SELECT id FROM tran WHERE nguoi = ? AND ma = ?", u.id, ma)) return { ok: true, trung: true, cap: cu, cu, kpi: 0, ct: [] };
    const qe = JSON.parse(u.qe); // [đúng, tổng] theo chủ đề
    let d = 0, t = 0;
    for (const [k, v] of Object.entries(m.qe && typeof m.qe === "object" ? m.qe : {}).slice(0, 20)) {
      const c = str(k, 20), tong = int(v?.[1], 0, 200), dung = Math.min(tong, int(v?.[0], 0, 200));
      if (!Object.hasOwn(qe, c) && Object.keys(qe).length >= 30 || c === "__proto__" || !tong) continue;
      qe[c] = [(qe[c]?.[0] || 0) + dung, (qe[c]?.[1] || 0) + tong]; d += dung; t += tong;
    }
    // điểm KPI: trận quá ngắn thì không tính; đấu với máy và boss chỉ được 1/3, tối đa 50 mỗi ngày
    let ct = []; const ngay = VN(), moi = u.ngay !== ngay;
    let kpi = 0, kmay = moi ? 0 : u.kmay, tdau = moi ? 0 : u.tdau;
    const cong = (n, v) => { if (v > 0) { kpi += v; ct.push([n, v]); } };
    if (nd.luot >= 3) {
      cong("Chơi hết trận", 20);
      if (kq > 0) cong("Chiến thắng", nguoi ? 40 : m.boss === true ? 25 : [5, 10, 20][int(m.kho, 0, 2)]);
      cong("Sát thương", Math.min(15, Math.floor(nd.st / 20)));
      cong("Hạ gục", Math.min(20, nd.ha * 5));
      cong("Câu QE đúng", Math.min(30, nd.qd * 3));
      if (!nguoi) { kpi = Math.round(kpi / 3); ct = [["Đấu với máy, KPI chia 3", kpi]]; }
      if (!nguoi && kpi + kmay > 50) { kpi = Math.max(0, 50 - kmay); ct = [["Đủ 50 điểm đấu máy hôm nay", kpi]]; }
      if (!nguoi) kmay += kpi;
      if (kq > 0 && !tdau) { tdau = 1; cong("Thắng đầu tiên trong ngày", nguoi ? 30 : 10); }
    } else ct.push(["Trận dưới 3 lượt không tính điểm", 0]);
    this.sql.exec("UPDATE nguoi SET kpi = kpi + ?, ngay = ?, kmay = ?, tdau = ? WHERE id = ?", kpi, ngay, kmay, tdau, u.id);
    this.sql.exec("INSERT INTO tran(nguoi, ma, luc, kq, nd) VALUES(?,?,?,?,?)", u.id, ma, luc, kq, JSON.stringify(nd));
    this.sql.exec("UPDATE nguoi SET tran = tran + 1, thang = thang + ?, ptran = ptran + ?, pthang = pthang + ?, st = st + ?, qdung = qdung + ?, qtong = qtong + ?, qe = ? WHERE id = ?", kq > 0 ? 1 : 0, nguoi ? 1 : 0, nguoi && kq > 0 ? 1 : 0, nd.st, d, t, JSON.stringify(qe), u.id);
    this.sql.exec("DELETE FROM tran WHERE nguoi = ? AND id NOT IN (SELECT id FROM tran WHERE nguoi = ? ORDER BY luc DESC, id DESC LIMIT ?)", u.id, u.id, GIU);
    const cap = capCua(this.one("SELECT * FROM nguoi WHERE id = ?", u.id));
    // tiền thưởng: 1 KPI = 1 xu, lên bậc nào thưởng thêm 50 xu nhân số thứ tự bậc đó
    const mac = JSON.parse(u.mac); let them = 0; O_DO.forEach((o, i) => { them += XU_THEM[o + mac[i]] || 0; }); them = Math.floor(kpi * them / 100);
    let thuong = 0; for (let i = cu + 1; i <= cap; i++) thuong += 50 * i;
    this.sql.exec("UPDATE nguoi SET xu = xu + ? WHERE id = ?", kpi + thuong + them, u.id);
    return { ok: true, kpi, ct, cu, cap, nhan: kpi + thuong + them, thuong, ...this.hang(u.id), topCu, tongKpi: u.kpi + kpi, xu: this.khoCua(u.id).xu };
  }
  async bxh(b) {
    const u = await this.ai(b), L = (q) => this.sql.exec(q).toArray().map(({ id, kpi, qdung, pthang, giu, ...r }) => ({ ...r, toi: id === u.id, cap: capCua({ kpi, giu }) }));
    return {
      kpi: L("SELECT id, ten, kpi, giu, qdung, pthang, kpi a, tran b FROM nguoi WHERE kpi > 0 ORDER BY kpi DESC, id LIMIT 30"),
      thang: L("SELECT id, ten, kpi, giu, qdung, pthang, pthang a, ptran b FROM nguoi WHERE ptran > 0 ORDER BY pthang DESC, ptran ASC, id LIMIT 30"),
      qe: L("SELECT id, ten, kpi, giu, qdung, pthang, qdung a, qtong b FROM nguoi WHERE qtong >= 10 ORDER BY 1.0 * qdung / qtong DESC, qtong DESC LIMIT 30"),
    };
  }
  async xemNguoi(b) {
    await this.ai(b);
    const v = this.one("SELECT * FROM nguoi WHERE khoa = ?", this.ten(b.ten).toLowerCase());
    if (!v) throw new Loi("Không tìm thấy người chơi này.", 404);
    return { ...this.hang(v.id), ten: v.ten, nv: v.nv, tb: JSON.parse(v.mac), cap: capCua(v), kpi: v.kpi, tran: v.tran, thang: v.thang, ptran: v.ptran, pthang: v.pthang, qdung: v.qdung, qtong: v.qtong };
  }
  async doiPin(b) {
    const u = await this.ai(b), p = this.pinMoi(b.moi);
    if (!(await this.dungPin(u, b.pin))) throw new Loi("PIN hiện tại không đúng.", 401);
    await this.ghiPin(u.id, p);
    return { the: await this.phien(u.id) };
  }
  async ghiPin(id, p) {
    const muoi = rnd(16), h = await hashPin(p, muoi);
    this.sql.exec("UPDATE nguoi SET muoi = ?, pin = ?, sai = 0, khoaden = 0 WHERE id = ?", muoi, h, id);
    this.sql.exec("DELETE FROM phien WHERE nguoi = ?", id); // đổi PIN thì các máy khác phải đăng nhập lại
  }
  // ----- quản trị -----
  async laQuanTri(b) {
    const u = await this.ai(b);
    if (!u.qt && !u.pho) throw new Loi("Chỉ quản trị mới làm được.", 403);
    return u;
  }
  nguoiKhac(u, ten) { // tìm người cần xử lý và kiểm tra có được phép không
    const v = this.one("SELECT * FROM nguoi WHERE khoa = ?", this.ten(ten).toLowerCase());
    if (!v) throw new Loi("Không có tài khoản tên này.", 404);
    if (v.id === u.id) throw new Loi("Tài khoản của bạn thì dùng mục Tài khoản.");
    if (v.qt || (v.pho && !u.qt)) throw new Loi("Bạn không có quyền với tài khoản này.", 403);
    return v;
  }
  async danhSach(b) {
    const u = await this.laQuanTri(b), now = Date.now();
    return {
      chu: !!u.qt, luu: u.qt ? await this.goiKho({ viec: "ds" }).catch(() => []) : undefined,
      ds: this.sql.exec("SELECT * FROM nguoi ORDER BY khoa LIMIT 500").toArray().map((n) => ({ ten: n.ten, cap: capCua(n), kpi: n.kpi, tran: n.tran, xu: u.qt ? n.xu : undefined, tao: n.tao, qt: !!n.qt, pho: !!n.pho, khoa: n.khoaden > now, toi: n.id === u.id })),
    };
  }
  async quanTriChinh(b) { // việc đụng tới toàn bộ dữ liệu: phải là Quinn và nhập lại PIN
    const u = await this.ai(b);
    if (!u.qt) throw new Loi("Chỉ quản trị chính mới làm được.", 403);
    if (!(await this.dungPin(u, b.pin))) throw new Loi("PIN không đúng.", 403);
  }
  async saoLuu(b) { // mỗi lần 20 tài khoản, máy người dùng gọi tiếp cho tới hết
    await this.quanTriChinh(b);
    return this.trang(int(b.tu, 0, 1e12));
  }
  trang(tu) {
    const L = this.sql.exec("SELECT * FROM nguoi WHERE id > ? ORDER BY id LIMIT 20", tu).toArray();
    return {
      tiep: L.length === 20 ? L[19].id : 0,
      ds: L.map(({ id, khoa, sai, khoaden, ...n }) => ({ ...n, qe: JSON.parse(n.qe), ls: this.sql.exec("SELECT ma, luc, kq, nd FROM tran WHERE nguoi = ? ORDER BY id", id).toArray().map((r) => [r.ma, r.luc, r.kq, JSON.parse(r.nd)]) })),
    };
  }
  async khoiPhuc(b) { // chỉ thêm phần đang thiếu, không bao giờ xóa hay làm giảm dữ liệu đang có
    await this.quanTriChinh(b);
    if (!Array.isArray(b.ds)) throw new Loi("File sao lưu không đúng.");
    return this.nhap(b.ds);
  }
  async khoiPhucTuDong(b) {
    await this.quanTriChinh(b);
    const ban = int(b.ban, 0, 1e14); let tu = 0, them = 0, bu = 0;
    if (!(await this.goiKho({ viec: "ds" })).some((x) => x.id === ban)) throw new Loi("Bản sao lưu này không còn.", 404);
    for (;;) {
      const L = await this.goiKho({ viec: "lay", ban, tu });
      if (!L.length) return { them, bu };
      const r = this.nhap(L.map((x) => JSON.parse(x.nd))); them += r.them; bu += r.bu; tu = L[L.length - 1].stt;
    }
  }
  nhap(ds) {
    const D = ds.map((x) => {
      const ten = this.ten(x?.ten), n = { ten, khoa: ten.toLowerCase(), muoi: String(x.muoi), pin: String(x.pin), qe: JSON.stringify(x.qe && typeof x.qe === "object" ? x.qe : {}) };
      if (!/^[0-9a-f]{32}$/.test(n.muoi) || !/^[0-9a-f]{64}$/.test(n.pin) || !Array.isArray(x.ls)) throw new Loi("File sao lưu không đúng.");
      for (const c of COT) n[c] = c === "nv" ? int(x.nv ?? -1, -1, 7) : int(x[c], 0, 1e14);
      n.giu = x.giu === undefined ? capCu(n.kpi) : Math.min(BAC.length - 1, n.giu); // bản sao lưu trước khi nâng mức KPI
      if (x.xu === undefined) n.xu = n.kpi; // bản sao lưu từ trước khi có cửa hàng
      const doc = (t) => { try { const v = JSON.parse(t); return Array.isArray(v) ? v : []; } catch { return []; } }, [co0, mac0] = doiMa(doc(x.co), doc(x.mac)), co = [...new Set(co0.filter((m) => typeof m === "string" && Object.hasOwn(GIA, m)))];
      n.co = JSON.stringify(co); n.mac = JSON.stringify(macDung(mac0, co));
      n.qt = n.khoa === QUAN_TRI.toLowerCase() ? 1 : 0; if (n.qt) n.pho = 0;
      const ls = x.ls.slice(-GIU).map((r) => { if (!Array.isArray(r) || !r[3] || typeof r[3] !== "object") throw new Loi("File sao lưu không đúng."); return [str(r[0], 60), int(r[1], 0, 1e14), int(r[2], -1, 1), JSON.stringify(r[3]).slice(0, 2000)]; });
      return [n, ls];
    });
    let them = 0, bu = 0;
    for (const [n, ls] of D) {
      let v = this.one("SELECT * FROM nguoi WHERE khoa = ?", n.khoa);
      if (!v) {
        const C = ["ten", "khoa", "muoi", "pin", "qe", "co", "mac", ...COT];
        v = this.one(`INSERT INTO nguoi(${C.join()}) VALUES(${C.map(() => "?").join()}) RETURNING *`, ...C.map((c) => n[c])); them++;
      } else if (n.tran > v.tran || n.kpi > v.kpi) {
        const C = ["tran", "thang", "ptran", "pthang", "st", "qdung", "qtong", "kpi", "xu", "giu"];
        this.sql.exec("UPDATE nguoi SET co = ? WHERE id = ?", JSON.stringify([...new Set([...JSON.parse(v.co), ...JSON.parse(n.co)])]), v.id);
        this.sql.exec(`UPDATE nguoi SET ${C.map((c) => `${c} = MAX(${c}, ?)`).join()}, qe = ?, nv = CASE WHEN nv < 0 THEN ? ELSE nv END WHERE id = ?`, ...C.map((c) => n[c]), n.qtong > v.qtong ? n.qe : v.qe, n.nv, v.id); bu++;
      }
      for (const r of ls) this.sql.exec("INSERT OR IGNORE INTO tran(nguoi, ma, luc, kq, nd) VALUES(?,?,?,?,?)", v.id, ...r);
    }
    return { them, bu };
  }
  async datLai(b) { // đặt lại PIN cho người quên
    const u = await this.laQuanTri(b), p = this.pinMoi(b.moi), v = this.nguoiKhac(u, b.ten);
    await this.ghiPin(v.id, p);
    return { ok: true, ten: v.ten };
  }
  async moKhoa(b) {
    const u = await this.laQuanTri(b), v = this.nguoiKhac(u, b.ten);
    this.sql.exec("UPDATE nguoi SET sai = 0, khoaden = 0 WHERE id = ?", v.id);
    return { ok: true, ten: v.ten };
  }
  async quyen(b) { // chỉ quản trị chính cấp hoặc thu quyền
    const u = await this.ai(b);
    if (!u.qt) throw new Loi("Chỉ quản trị chính mới cấp quyền được.", 403);
    const v = this.nguoiKhac(u, b.ten);
    this.sql.exec("UPDATE nguoi SET pho = ? WHERE id = ?", b.pho === true ? 1 : 0, v.id);
    return { ok: true, ten: v.ten };
  }
  async ra(b) { this.sql.exec("DELETE FROM phien WHERE the = ?", await sha(String(b.the ?? ""))); return { ok: true }; }
  async xoa(b) {
    const u = await this.ai(b);
    if (u.qt) throw new Loi("Tài khoản quản trị không xóa được, để người khác không lấy mất tên này.", 403);
    if (!(await this.dungPin(u, b.pin))) throw new Loi("PIN không đúng.", 401);
    this.xoaHan(u.id);
    return { ok: true };
  }
  xoaHan(id) { for (const q of ["DELETE FROM tran WHERE nguoi = ?", "DELETE FROM tin WHERE nguoi = ?", "DELETE FROM phien WHERE nguoi = ?", "DELETE FROM nguoi WHERE id = ?"]) this.sql.exec(q, id); }
  async tangXu(b, req) { // chỉ quản trị chính. ma là mã của lần bấm, gửi lại do mạng chập chờn cũng chỉ cộng một lần
    const u = await this.ai(b);
    if (!u.qt) throw new Loi("Chỉ quản trị chính mới tặng xu được.", 403);
    this.limit(req, "tang", 200, 60 * PHUT);
    const v = this.nguoiKhac(u, b.ten), xu = b.xu, ma = String(b.ma ?? "");
    if (!Number.isInteger(xu) || xu < 1 || xu > 100000) throw new Loi("Số xu phải từ 1 tới 100.000.");
    if (!/^[\w-]{8,60}$/.test(ma)) throw new Loi("Dữ liệu không đúng");
    const loi = [...String(b.loi ?? "").normalize("NFC").replace(/[\p{C}\s]+/gu, " ").trim()].slice(0, 80).join("");
    if (this.one("INSERT OR IGNORE INTO tin(ma, nguoi, xu, loi, luc) VALUES(?,?,?,?,?) RETURNING id", ma, v.id, xu, loi, Date.now())) this.sql.exec("UPDATE nguoi SET xu = xu + ? WHERE id = ?", xu, v.id);
    this.sql.exec("DELETE FROM tin WHERE xem = 1 AND luc < ?", Date.now() - 60 * 864e5);
    return { ok: true, ten: v.ten, xu: this.one("SELECT xu FROM nguoi WHERE id = ?", v.id).xu };
  }
  async xemTin(b) {
    const u = await this.ai(b);
    return { xu: u.xu, tu: "Nhà phát hành", ds: this.sql.exec("SELECT id, xu, loi, luc FROM tin WHERE nguoi = ? AND xem = 0 ORDER BY id LIMIT 20", u.id).toArray() };
  }
  async nhanTin(b) {
    const u = await this.ai(b);
    this.sql.exec("UPDATE tin SET xem = 1 WHERE nguoi = ? AND id <= ?", u.id, int(b.id, 0, 1e14));
    return { ok: true };
  }
  async xoaNguoi(b) { // quản trị chính xóa người chơi, phải nhập PIN của quản trị
    await this.quanTriChinh(b);
    const v = this.nguoiKhac(await this.ai(b), b.ten);
    this.xoaHan(v.id);
    return { ok: true, ten: v.ten };
  }
}
