// 이 폴더의 파일을 웹으로 보여 주는 아주 작은 서버 (같은 와이파이의 휴대폰도 접속 가능)
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, exec } = require("child_process");

const PORT = 8080;
const TYPES = {
  ".html": "text/html; charset=utf-8", ".md": "text/plain; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
};
// 웹으로 보여 주는 파일은 모두 public 폴더 안에 있다(Vercel에 올릴 때도 이 폴더만 공개된다). 그중 아래 파일 + 옷이미지 폴더의 사진만 공개 (.env 등은 절대 안 보임).
// lib/leaflet은 지도를 그리는 프로그램(Leaflet 1.9.4)이다.
const PUB = path.join(__dirname, "public");
const ALLOWED = ["/index.html", "/옷차림_구간표.md", "/lib/leaflet/leaflet.js", "/lib/leaflet/leaflet.css", "/pay/mockpg.html", "/pay/result.html"];
const pay = require("./pay");   // 연습용 가짜 결제(PG사 흉내) — 실제 결제 아님. 자세한 설명은 pay.js 맨 위
const IMG_DIR = path.join(PUB, "옷이미지");
const IMG_EXT = [".png", ".jpg", ".jpeg", ".webp"];

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

// ---- AI 옷 정보 (Gemini) ----
// 키는 .env에서만 읽는다. 화면(index.html)으로 보내거나 콘솔에 찍지 않는다. 열 때마다 읽으므로 키를 넣고 서버를 다시 켤 필요가 없다.
function readEnv() {
  const env = {};
  try {
    const text = fs.readFileSync(path.join(__dirname, ".env"), "utf8").replace(/^﻿/, "");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch (e) {}
  return env;
}
const GEMINI_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com"; // (확인용으로만 바꾼다)
const askLog = [];                                  // 최근 요청 시각 (키 한도를 지키려는 간단한 제한)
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
  const env = readEnv();
  const key = env.GEMINI_API_KEY || "", model = (env.GEMINI_MODEL || "").replace(/^models\//, "");
  if (!key) return [503, { ok: false, message: "GEMINI_API_KEY가 비어 있어요. 02_오늘_외출_체크 폴더의 .env 파일에 키를 넣어 주세요." }];
  if (!model) return [503, { ok: false, message: "GEMINI_MODEL이 비어 있어요. .env 파일에 쓸 모델 이름을 넣어 주세요." }];
  if (!/^[\w.\-]+$/.test(model)) return [503, { ok: false, message: "GEMINI_MODEL 이름에 쓸 수 없는 글자가 있어요. .env 파일을 확인해 주세요." }];
  const built = buildPrompt(body || {});
  if (!built) return [400, { ok: false, message: "보낼 옷 정보가 올바르지 않아요." }];
  const prompt = built.prompt;
  const wait = tooMany();
  if (wait) return [429, { ok: false, message: wait }];
  let r;
  try {
    r = await fetch(GEMINI_BASE + "/v1beta/models/" + model + ":generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.5, maxOutputTokens: 2048 } }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    return [502, { ok: false, message: e.name === "TimeoutError" ? "답이 너무 늦어요. 잠시 뒤에 다시 눌러 주세요." : "AI 서비스에 연결하지 못했어요. 인터넷 연결을 확인해 주세요." }];
  }
  if (!r.ok) {
    // 구글이 알려 주는 이유(영어)를 짧게 덧붙인다. 혹시 키가 들어 있으면 가린다.
    let detail = "";
    try { detail = String(((await r.json()).error || {}).message || "").split(key).join("***").replace(/\s+/g, " ").slice(0, 200); } catch (e) {}
    const why = r.status === 400 ? "요청이 거절됐어요. 키(GEMINI_API_KEY)나 모델 이름(GEMINI_MODEL)이 맞는지 확인해 주세요." + (detail ? " [AI 서비스 안내: " + detail + "]" : "")
      : r.status === 401 || r.status === 403 ? "키가 맞지 않거나 쓸 권한이 없어요. .env의 GEMINI_API_KEY를 확인해 주세요."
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
function handleAsk(req, res) {
  if (req.method !== "POST") return send(res, 405, "text/plain; charset=utf-8", "POST만 됩니다");
  // 다른 사이트가 몰래 부르지 못하게 JSON으로 보낸 것만 받는다
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) return send(res, 415, "text/plain; charset=utf-8", "JSON만 받습니다");
  let raw = "";
  req.on("data", (c) => { raw += c; if (raw.length > 2048) req.destroy(); });
  req.on("end", async () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (e) {}
    try {
      const [status, out] = await askGemini(body);
      send(res, status, "application/json; charset=utf-8", JSON.stringify(out));
    } catch (e) {
      send(res, 500, "application/json; charset=utf-8", JSON.stringify({ ok: false, message: "서버에서 문제가 생겼어요." }));
    }
  });
}

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split("?")[0]);
  if (p === "/") p = "/index.html";
  if (p === "/api/outfit-info") return handleAsk(req, res);
  if (p.startsWith("/api/pay/")) return pay.handle(req, res, p, new URL(req.url, "http://localhost").searchParams);

  // 옷이미지 폴더 안의 사진 목록 (파일 이름이 옷 이름: 반팔.jpg, 코트.png …)
  // 같은 내용을 옷이미지/목록.json 파일에도 적어 둔다 → Vercel 같은 곳(서버 프로그램 없이 파일만 보여 주는 곳)은 이 파일을 읽는다.
  if (p === "/옷이미지/목록.json") {
    let files = [];
    try { files = fs.readdirSync(IMG_DIR).filter((f) => IMG_EXT.includes(path.extname(f).toLowerCase())); } catch (e) {}
    const json = JSON.stringify(files);
    try {
      const listFile = path.join(IMG_DIR, "목록.json");
      let old = ""; try { old = fs.readFileSync(listFile, "utf8"); } catch (e) {}
      if (old !== json) fs.writeFileSync(listFile, json);
    } catch (e) {}
    return send(res, 200, "application/json; charset=utf-8", json);
  }

  let file;
  if (ALLOWED.includes(p)) {
    file = path.join(PUB, p);
  } else if (p.startsWith("/옷이미지/") && IMG_EXT.includes(path.extname(p).toLowerCase())) {
    file = path.join(IMG_DIR, path.basename(p)); // 폴더 밖으로 나가지 못하게 파일 이름만 사용
  } else {
    return send(res, 404, "text/plain; charset=utf-8", "없는 페이지");
  }

  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, "text/plain; charset=utf-8", "없는 파일");
    send(res, 200, TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", data);
  });
});

// ---- 뒤에서 켜 두기 (창 없이 계속 켜져 있는 서버) ----
// node server.js --start : 서버(--daemon)를 창 없이 따로 켜고, 이 명령은 바로 끝난다. (Claude 채팅창에서 「서버 켜 줘」라고 하면 이걸로 켠다)
// node server.js --stop  : 뒤에서 켜진 서버를 끈다.
// 켜진 서버의 프로세스 번호·접속 번호는 server.pid에, 안내 글은 server.log에 적는다 (둘 다 Git에 저장하지 않는다).
const PID_FILE = path.join(__dirname, "server.pid");
const LOG_FILE = path.join(__dirname, "server.log");
const isDaemon = process.argv.includes("--daemon");
if (isDaemon) {
  try { fs.writeFileSync(LOG_FILE, ""); } catch (e) {}
  console.log = (...a) => { try { fs.appendFileSync(LOG_FILE, a.join(" ") + "\n"); } catch (e) {} };
}
function readPid() { try { return JSON.parse(fs.readFileSync(PID_FILE, "utf8")); } catch (e) { return null; } }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
function ping(p) {    // 그 번호에서 우리 서버가 대답하는지 (다른 프로그램의 번호를 잘못 끄지 않으려고 확인한다)
  return new Promise((ok) => {
    const rq = http.get({ host: "127.0.0.1", port: p, path: "/index.html", timeout: 1500 }, (rs) => { rs.resume(); ok(rs.statusCode === 200); });
    rq.on("timeout", () => { rq.destroy(); ok(false); });
    rq.on("error", () => ok(false));
  });
}
async function runningInfo() {
  const i = readPid();
  if (!i || !alive(i.pid) || !(await ping(i.port))) return null;
  return i;
}
const openBrowser = (p) => { if (process.argv.includes("--open")) exec('start "" http://localhost:' + p); };

async function startBackground() {
  const cur = await runningInfo();
  if (cur) {
    console.log("이미 켜져 있어요: http://localhost:" + cur.port);
    openBrowser(cur.port);
    return process.exit(0);
  }
  try { fs.unlinkSync(PID_FILE); } catch (e) {}
  spawn(process.execPath, [__filename, "--daemon"], { cwd: __dirname, detached: true, stdio: "ignore", windowsHide: true }).unref();
  for (let k = 0; k < 40; k++) {                      // 최대 8초 기다린다
    await new Promise((r) => setTimeout(r, 200));
    const i = readPid();
    if (i && (await ping(i.port))) {
      console.log("서버를 뒤에서 켰어요. 이 창은 닫아도 돼요.");
      try { console.log(fs.readFileSync(LOG_FILE, "utf8").split(/\r?\n/).filter((l) => /http/.test(l)).join("\n")); } catch (e) {}
      console.log("끄려면 node server.js --stop (또는 Claude에게 「서버 꺼 줘」).");
      openBrowser(i.port);
      return process.exit(0);
    }
  }
  console.log("서버를 켜지 못했어요. server.log 파일의 안내를 확인해 주세요.");
  process.exit(1);
}
async function stopBackground() {
  const i = readPid();
  if (!i) { console.log("뒤에서 켜진 서버가 없어요."); return process.exit(0); }
  if (alive(i.pid) && (await ping(i.port))) {
    try { process.kill(i.pid); console.log("서버를 껐어요."); } catch (e) { console.log("서버를 끄지 못했어요: " + e.message); }
  } else {
    console.log("뒤에서 켜진 서버가 없어요. (예전 기록만 남아 있어 정리했어요)");
  }
  try { fs.unlinkSync(PID_FILE); } catch (e) {}
  process.exit(0);
}

if (process.argv.includes("--stop")) {
  stopBackground();
} else if (process.argv.includes("--start")) {
  startBackground();
} else {
  // 8080번이 이미 쓰이고 있으면(예전에 켠 서버 등) 꺼지지 않고 8081, 8082 … 순서로 빈 번호를 찾는다
  let port = PORT;
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE" && port < PORT + 9) {
      console.log(port + "번은 이미 사용 중이라 " + (port + 1) + "번으로 켭니다.");
      port += 1;
      server.listen(port, "0.0.0.0");
    } else {
      console.log("서버를 켜지 못했어요: " + e.message);
      process.exit(1);
    }
  });
  server.on("listening", () => {
    console.log("");
    console.log("PC에서 열기:     http://localhost:" + port);
    for (const list of Object.values(os.networkInterfaces()))
      for (const i of list)
        if (i.family === "IPv4" && !i.internal) console.log("휴대폰에서 열기: http://" + i.address + ":" + port + "  (같은 와이파이일 때)");
    console.log("");
    if (isDaemon) {
      fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port }));
      process.on("exit", () => { const i = readPid(); if (i && i.pid === process.pid) { try { fs.unlinkSync(PID_FILE); } catch (e) {} } });
      for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(sig, () => process.exit(0));
      console.log("※ 뒤에서 켜져 있어요. 끄려면 node server.js --stop (또는 Claude에게 「서버 꺼 줘」).");
    } else {
      console.log("※ 이 검정 창을 닫으면 화면이 멈춥니다. 쓰는 동안 켜 두세요. (끄려면 Ctrl+C)");
      openBrowser(port);   // 이 방식(node server.js)으로 켰을 때만, --open이면 브라우저를 자동으로 연다
    }
  });
  server.listen(port, "0.0.0.0");
}
