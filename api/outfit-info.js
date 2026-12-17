// Vercel용: AI(Gemini)에게 옷 정보 묻기 — /api/outfit-info
// 내 컴퓨터에서는 server.js가 같은 일을 한다. 두 곳이 같은 답을 주도록 질문 만들기·답 검사 부분은 server.js와 똑같이 맞춰 둔다
// (한쪽을 고치면 다른 쪽도 고친다). 다른 점: 키와 모델 이름을 .env 파일이 아니라 Vercel의 「환경 변수」에서 읽는다.
// 키는 이 파일 안에도, 화면(public/index.html)으로 가는 답에도, 로그에도 쓰지 않는다.
const GEMINI_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com";
const askLog = [];                                  // 최근 요청 시각 (키 한도를 지키려는 간단한 제한. 서버 하나마다 따로 센다)
function tooMany() {
  const now = Date.now();
  while (askLog.length && now - askLog[0] > 3600000) askLog.shift();
  if (askLog.length && now - askLog[askLog.length - 1] < 3000) return "조금 전에 물어봤어요. 잠시 뒤에 다시 눌러 주세요.";
  if (askLog.length >= 40) return "한 시간에 물어볼 수 있는 횟수(40번)를 넘었어요. 잠시 뒤에 다시 해 주세요.";
  askLog.push(now);
  return "";
}
const cleanName = (s) => String(s).replace(/[^0-9A-Za-z가-힣 ·]/g, "").trim().slice(0, 20);
function buildPrompt(b) {
  const items = (Array.isArray(b.items) ? b.items : []).map(cleanName).filter(Boolean).slice(0, 6);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const temp = num(b.temp), feels = num(b.feels), rain = num(b.rain);
  if (!items.length || temp === null || temp < -60 || temp > 60) return null;
  const prompt = "너는 옷차림을 알려 주는 도우미야. 아래 조건에서 입는 옷에 대해 한국어로 알려 줘.\n" +
    "- 입는 옷: " + items.join(", ") + "\n" +
    "- 지금 기온: " + temp + "°C" + (feels !== null ? " (체감 " + feels + "°C)" : "") + "\n" +
    "- 날씨: " + (cleanName(b.sky || "") || "알 수 없음") + (rain !== null ? ", 지금 내리는 비 " + rain + "mm" : "") + "\n" +
    "아래 JSON 모양 그대로, JSON만 답해. 설명 글·코드 블록(```)·마크다운 기호는 쓰지 마.\n" +
    '{"items":[{"name":"옷 이름","material":"소재·특징 한 줄(40자 안)","warmth":1~5,"windproof":1~5,"breathable":1~5}],' +
    '"tips":["이 날씨에 어울리는 코디 팁 1","코디 팁 2"],"caution":"주의할 점 한 줄"}\n' +
    "규칙: items에는 입는 옷마다 한 개씩, 같은 순서와 같은 이름으로 넣는다. warmth=보온(1 약함~5 매우 따뜻), windproof=바람을 막는 정도, breathable=통기성(땀이 잘 빠지는 정도). " +
    "점수는 그 옷 종류의 일반적인 특징을 바탕으로 한 대략적인 값이다. 확실하지 않은 내용은 단정하지 않는다. 가격·브랜드·판매처는 말하지 않는다.";
  return { prompt, items };
}
// AI가 보낸 글에서 JSON을 꺼내 검사한다. 모양이 맞지 않으면 null (그때는 글 그대로 보여 준다).
function shapeAnswer(text, names) {
  let j;
  try {
    const m = text.match(/\{[\s\S]*\}/);
    j = JSON.parse(m ? m[0] : text);
  } catch (e) { return null; }
  if (!j || !Array.isArray(j.items) || !j.items.length) return null;
  const score = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : null; };
  const str = (v, n) => String(v == null ? "" : v).replace(/[*#`]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
  const items = names.map((name, i) => {
    const it = j.items.find((x) => x && cleanName(x.name || "") === name) || j.items[i] || {};   // 이름은 우리가 보낸 것을 그대로 쓴다
    return { name, material: str(it.material, 60), warmth: score(it.warmth), windproof: score(it.windproof), breathable: score(it.breathable) };
  });
  const tips = (Array.isArray(j.tips) ? j.tips : []).map((t) => str(t, 120)).filter(Boolean).slice(0, 2);
  const caution = str(j.caution, 120);
  if (!items.some((x) => x.material || x.warmth) && !tips.length && !caution) return null;
  return { items, tips, caution };
}
async function askGemini(body) {
  const key = (process.env.GEMINI_API_KEY || "").trim(), model = (process.env.GEMINI_MODEL || "").trim().replace(/^models\//, "");
  if (!key) return [503, { ok: false, message: "GEMINI_API_KEY가 비어 있어요. Vercel 프로젝트의 Settings → Environment Variables에 키를 넣고 다시 배포(Redeploy)해 주세요." }];
  if (!model) return [503, { ok: false, message: "GEMINI_MODEL이 비어 있어요. Vercel의 Environment Variables에 쓸 모델 이름을 넣고 다시 배포(Redeploy)해 주세요." }];
  if (!/^[\w.\-]+$/.test(model)) return [503, { ok: false, message: "GEMINI_MODEL 이름에 쓸 수 없는 글자가 있어요. Vercel의 Environment Variables를 확인해 주세요." }];
  const built = buildPrompt(body || {});
  if (!built) return [400, { ok: false, message: "보낼 옷 정보가 올바르지 않아요." }];
  const wait = tooMany();
  if (wait) return [429, { ok: false, message: wait }];
  let r;
  try {
    r = await fetch(GEMINI_BASE + "/v1beta/models/" + model + ":generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: built.prompt }] }], generationConfig: { temperature: 0.5, maxOutputTokens: 2048 } }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    return [502, { ok: false, message: e.name === "TimeoutError" ? "답이 너무 늦어요. 잠시 뒤에 다시 눌러 주세요." : "AI 서비스에 연결하지 못했어요. 잠시 뒤에 다시 눌러 주세요." }];
  }
  if (!r.ok) {
    // 구글이 알려 주는 이유(영어)를 짧게 덧붙인다. 혹시 키가 들어 있으면 가린다.
    let detail = "";
    try { detail = String(((await r.json()).error || {}).message || "").split(key).join("***").replace(/\s+/g, " ").slice(0, 200); } catch (e) {}
    const why = r.status === 400 ? "요청이 거절됐어요. 키(GEMINI_API_KEY)나 모델 이름(GEMINI_MODEL)이 맞는지 확인해 주세요." + (detail ? " [AI 서비스 안내: " + detail + "]" : "")
      : r.status === 401 || r.status === 403 ? "키가 맞지 않거나 쓸 권한이 없어요. Vercel의 GEMINI_API_KEY를 확인해 주세요."
      : r.status === 404 ? "그 모델을 찾지 못했어요. GEMINI_MODEL 이름을 확인해 주세요."
      : r.status === 429 ? "AI 사용 한도를 넘었어요. 잠시 뒤에 다시 해 주세요."
      : "AI 서비스에 문제가 있어요. (번호 " + r.status + ")";
    return [502, { ok: false, message: why + (r.status !== 400 && detail ? " [AI 서비스 안내: " + detail + "]" : "") }];
  }
  let data;
  try { data = await r.json(); } catch (e) { return [502, { ok: false, message: "AI 답을 읽지 못했어요." }]; }
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.map((x) => x.text || "").join("").trim();
  if (!text) return [502, { ok: false, message: data.promptFeedback && data.promptFeedback.blockReason ? "AI가 이 질문에는 답하지 않았어요." : "AI가 빈 답을 보냈어요. 다시 눌러 주세요." }];
  const shaped = shapeAnswer(text, built.items);
  return [200, shaped ? { ok: true, data: shaped } : { ok: true, text }];   // 정리된 답이면 그림·그래프로, 아니면 글 그대로
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
// 다른 사이트의 화면이 이 주소를 몰래 불러 내 AI 사용량을 쓰지 못하게: 요청이 이 사이트에서 온 것인지(Origin) 본다
function fromThisSite(req) {
  const o = req.headers.origin;
  if (!o) return true;
  let host;
  try { host = new URL(o).host; } catch (e) { return false; }
  return host === req.headers.host || host === req.headers["x-forwarded-host"];
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return send(res, 405, { ok: false, message: "POST만 됩니다" });
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) return send(res, 415, { ok: false, message: "JSON만 받습니다" });
  if (!fromThisSite(req)) return send(res, 403, { ok: false, message: "이 사이트에서 보낸 요청이 아니에요." });
  let body = req.body;                                  // Vercel이 JSON을 미리 읽어 req.body에 둔다
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  if (!body || typeof body !== "object") body = {};
  try {
    const [status, out] = await askGemini(body);
    send(res, status, out);
  } catch (e) {
    send(res, 500, { ok: false, message: "서버에서 문제가 생겼어요." });
  }
};
