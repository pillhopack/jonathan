// 연습용 가짜 결제 (PG사 흉내). 실제 PG사·카드사와 연결되지 않고, 돈이 오가지 않는다.
// 진짜 PG(토스페이먼츠 등)와 같은 흐름을 따라 만들었다:
//   1) ready   : 가맹점(우리 서버)이 주문을 만들고 금액을 서버에서 계산한다 (화면이 보낸 금액은 믿지 않는다)
//   2) 결제창  : PG사 화면(public/pay/mockpg.html)에서 결제 결과가 정해진다 → 성공이면 paymentKey를 받아 돌아온다
//   3) confirm : 가맹점 서버가 「주문번호·paymentKey·금액」이 맞는지 확인하고 승인한다
//   4) cancel  : 승인된 결제를 취소(환불)한다
// 카드번호·이름·연락처 같은 개인정보는 받지도 저장하지도 않는다.
//
// 이 파일은 내 컴퓨터 서버(server.js)와 Vercel(api/pay/[action].js)이 함께 쓴다.
// Vercel은 요청마다 서버가 새로 켜질 수 있어서 주문을 서버 메모리에 기억해 둘 수 없다.
// 그래서 「주문 내용(상품·개수·만든 시각)」을 주문번호 안에 넣고 서명(도장)을 찍어 둔다.
// 서버는 주문번호의 도장만 확인하면 주문을 믿을 수 있다 (도장은 SECRET으로 찍으므로 화면이 마음대로 만들 수 없다).
// 결제키(paymentKey)도 같은 방식의 도장이다. 금액은 어디에도 믿고 쓰지 않고, 항상 상품·개수로 서버가 다시 계산한다.
// 이 방식의 한계(연습용이라 받아들임): 서버가 기록을 저장하지 않으므로 「이미 취소한 주문을 다시 승인」하는 것을 서버가 막지 못한다.
// 나중에 진짜 PG로 바꿀 때: 2)를 PG사 결제창으로, 3)을 PG사 승인 API 호출로 바꾸고 시크릿 키는 .env(Vercel에서는 환경 변수)에만 둔다.
const crypto = require("crypto");

const PRICE = 1000; // 연습용 임의 금액 (실제 가격이 아님. 모든 연습용 상품이 같은 금액)
const ITEMS = ["반팔", "긴팔", "얇은 셔츠", "니트", "가디건", "자켓", "코트", "패딩", "반바지", "목도리", "우산"];
// 화면에 보여 줄 영어 이름 (index.html의 EN과 같게 맞춘다. 안쪽 이름은 한국어 그대로)
const LABEL = { "반팔": "T-shirt", "긴팔": "Long-sleeve", "얇은 셔츠": "Light shirt", "니트": "Knit", "가디건": "Cardigan", "자켓": "Jacket", "코트": "Coat",
  "패딩": "Padded jacket", "반바지": "Shorts", "목도리": "Scarf", "우산": "Umbrella" };
const MAX_QTY = 5, READY_TTL = 30 * 60 * 1000;
// 도장을 찍는 비밀 글자. Vercel 환경 변수 PAY_SECRET에 아무 긴 글자를 넣으면 그것을 쓴다(넣지 않아도 연습용으로는 동작).
// 이 값은 가짜 결제용 도장일 뿐 API 키가 아니다.
const SECRET = process.env.PAY_SECRET || "practice-only-fake-payment-secret";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
const mac = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("hex").slice(0, 20);
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
const fail = (res, status, message, code) => send(res, status, { ok: false, code: code || "BAD_REQUEST", message });

const hits = [];                                   // 아주 간단한 요청 제한: 1분에 60번 (서버 하나마다 따로 센다)
function limited() {
  const now = Date.now();
  while (hits.length && now - hits[0] > 60000) hits.shift();
  if (hits.length >= 60) return true;
  hits.push(now);
  return false;
}
// 다른 사이트의 화면이 몰래 부르지 못하게: 요청이 이 사이트에서 온 것인지(Origin) 본다
function fromThisSite(req) {
  const o = req.headers.origin;
  if (!o) return true;
  let host;
  try { host = new URL(o).host; } catch (e) { return false; }
  return host === req.headers.host || host === req.headers["x-forwarded-host"];
}

// ---- 주문번호 = "PRAC-" + (상품·개수·시각) + "." + 도장 ----
function makeOrder(merged) {
  const items = [...merged].map(([name, qty]) => ({ name, label: LABEL[name] || name, qty, price: PRICE }));
  const amount = items.reduce((s, x) => s + x.qty * x.price, 0);
  const orderName = items[0].label + (items.length > 1 ? " and " + (items.length - 1) + " more" : "");
  return { items, amount, orderName };
}
function issueOrderId(merged) {
  const body = b64(JSON.stringify({ n: [...merged], t: Date.now() }));
  return "PRAC-" + body + "." + mac("order|" + body);
}
// 주문번호를 검사해서 주문 내용을 되살린다. 도장이 맞지 않거나 내용이 이상하면 null.
function openOrder(orderId) {
  if (typeof orderId !== "string" || orderId.length > 900 || !orderId.startsWith("PRAC-")) return null;
  const [body, sig, ...rest] = orderId.slice(5).split(".");
  if (!body || rest.length || !same(sig, mac("order|" + body))) return null;
  let j;
  try { j = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch (e) { return null; }
  if (!j || !Array.isArray(j.n) || !j.n.length || j.n.length > ITEMS.length || !Number.isFinite(j.t)) return null;
  const merged = new Map();
  for (const e of j.n) {
    if (!Array.isArray(e) || !ITEMS.includes(e[0]) || !Number.isInteger(e[1]) || e[1] < 1 || e[1] > MAX_QTY) return null;
    merged.set(e[0], e[1]);
  }
  return { orderId, createdAt: j.t, ...makeOrder(merged) };
}
// 결제키 = "pay_" + (승인 시각) + "_" + 도장(주문번호와 묶임)
function issueKey(orderId) {
  const t = Date.now().toString(36);
  return "pay_" + t + "_" + mac("key|" + orderId + "|" + t);
}
function openKey(orderId, key) {
  const m = typeof key === "string" && key.match(/^pay_([0-9a-z]+)_([0-9a-f]{20})$/);
  if (!m || !same(m[2], mac("key|" + orderId + "|" + m[1]))) return null;
  const at = parseInt(m[1], 36);
  return Number.isFinite(at) ? at : null;
}

const iso = (t) => (t ? new Date(t).toISOString() : undefined);
function view(o, status, extra) {
  return Object.assign({
    orderId: o.orderId, orderName: o.orderName, items: o.items, amount: o.amount, status,
    method: "연습용 가짜 결제(실제 카드 아님)",
  }, extra);
}

function readJson(req, cb) {
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) return cb(null);   // 다른 사이트가 몰래 부르지 못하게 JSON만 받는다
  if (req.body !== undefined) {                                                          // Vercel은 JSON을 미리 읽어서 req.body에 둔다
    if (req.body && typeof req.body === "object") return cb(req.body);
    try { return cb(JSON.parse(req.body || "{}")); } catch (e) { return cb(undefined); }
  }
  let raw = "";
  req.on("data", (c) => { raw += c; if (raw.length > 2048) req.destroy(); });
  req.on("end", () => { try { cb(JSON.parse(raw || "{}")); } catch (e) { cb(undefined); } });
}

// 1) 주문 만들기: 상품 이름과 개수만 받고, 금액은 서버가 정한다
function ready(body, res) {
  const list = Array.isArray(body.items) ? body.items : [];
  if (!list.length || list.length > ITEMS.length) return fail(res, 400, "담은 상품이 올바르지 않아요.");
  const merged = new Map();
  for (const it of list) {
    const name = it && it.name, qty = it && it.qty;
    if (!ITEMS.includes(name) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return fail(res, 400, "상품 이름이나 개수가 올바르지 않아요.");
    merged.set(name, Math.min(MAX_QTY, (merged.get(name) || 0) + qty));
  }
  const orderId = issueOrderId(merged);
  const o = openOrder(orderId);
  send(res, 200, { ok: true, orderId, orderName: o.orderName, amount: o.amount, checkoutUrl: "/pay/mockpg.html?orderId=" + encodeURIComponent(orderId) });
}

// 2) PG사 쪽: 결제창에서 누른 결과를 처리한다 (진짜 PG라면 PG사 서버가 하는 일)
function pgDecide(body, res) {
  const o = openOrder(body.orderId);
  if (!o) return fail(res, 404, "주문을 찾지 못했어요. (주문번호가 올바르지 않아요)", "NOT_FOUND");
  if (Date.now() - o.createdAt > READY_TTL) return fail(res, 410, "주문한 지 30분이 지나서 만료됐어요. 처음 화면에서 다시 시작해 주세요.", "EXPIRED");
  const base = "/pay/result.html?orderId=" + encodeURIComponent(o.orderId);
  if (body.result === "success") {
    // PG사는 승인했지만, 가맹점(우리 서버)의 최종 확인이 아직 남은 상태
    return send(res, 200, { ok: true, redirect: base + "&status=success&paymentKey=" + issueKey(o.orderId) + "&amount=" + o.amount });
  }
  const code = body.result === "limit" ? "EXCEED_MAX_CARD_INSTALLMENT_PLAN" : "USER_CANCEL";
  const message = body.result === "limit" ? "한도 초과로 결제가 거절됐어요 (연습용 실패 시험)" : "결제를 취소했어요";
  send(res, 200, { ok: true, redirect: base + "&status=fail&code=" + code + "&message=" + encodeURIComponent(message) });
}

// 3) 가맹점 서버의 최종 승인: 금액·결제키가 주문과 같을 때만 완료로 바꾼다 (새로고침해도 같은 영수증)
function confirm(body, res) {
  const o = openOrder(body.orderId);
  if (!o) return fail(res, 404, "주문을 찾지 못했어요.", "NOT_FOUND");
  const at = openKey(o.orderId, body.paymentKey);
  if (at === null) return fail(res, 400, "결제 키가 달라서 승인하지 않았어요.", "INVALID_PAYMENT_KEY");
  if (Number(body.amount) !== o.amount) {
    return fail(res, 400, "금액이 주문과 달라서 승인하지 않았어요. (금액 조작 방지: 금액은 서버가 가진 값만 믿어요)", "AMOUNT_MISMATCH");
  }
  send(res, 200, { ok: true, receipt: view(o, "DONE", { paymentKey: body.paymentKey, approvedAt: iso(at) }) });
}

// 4) 결제 취소(환불)
function cancel(body, res) {
  const o = openOrder(body.orderId);
  if (!o) return fail(res, 404, "주문을 찾지 못했어요.", "NOT_FOUND");
  const at = openKey(o.orderId, body.paymentKey);
  if (at === null) return fail(res, 409, "취소할 수 있는 결제가 아니에요.", "BAD_STATUS");
  send(res, 200, { ok: true, receipt: view(o, "CANCELED", { paymentKey: body.paymentKey, approvedAt: iso(at), canceledAt: iso(Date.now()) }) });
}

function info(query, res) {
  const o = openOrder(query.get("orderId"));
  if (!o) return fail(res, 404, "주문을 찾지 못했어요.", "NOT_FOUND");
  send(res, 200, { ok: true, order: view(o, "READY") });
}

// server.js가, 그리고 Vercel에서는 api/pay/[action].js가 /api/pay/ 로 시작하는 주소를 이 함수로 넘긴다
function handle(req, res, p, query) {
  if (limited()) return fail(res, 429, "요청이 너무 많아요. 잠시 뒤에 다시 해 주세요.", "TOO_MANY");
  if (p === "/api/pay/order" && req.method === "GET") return info(query, res);
  const routes = { "/api/pay/ready": ready, "/api/pay/pg-decide": pgDecide, "/api/pay/confirm": confirm, "/api/pay/cancel": cancel };
  if (!routes[p]) return fail(res, 404, "없는 주소예요.", "NOT_FOUND");
  if (req.method !== "POST") return fail(res, 405, "POST만 됩니다.", "METHOD");
  if (!fromThisSite(req)) return fail(res, 403, "이 사이트에서 보낸 요청이 아니에요.", "FORBIDDEN");
  readJson(req, (body) => {
    if (body === null) return fail(res, 415, "JSON만 받습니다.", "UNSUPPORTED");
    if (!body || typeof body !== "object") return fail(res, 400, "요청 내용을 읽지 못했어요.");
    try { routes[p](body, res); } catch (e) { fail(res, 500, "서버에서 문제가 생겼어요.", "SERVER"); }
  });
}

module.exports = { handle, PRICE, ITEMS };
