// Vercel용: /api/pay/ready · pg-decide · confirm · cancel · order 로 오는 요청을 모두 받는다.
// 실제 일은 pay.js가 한다 (내 컴퓨터의 server.js도 같은 pay.js를 쓴다).
const pay = require("../../pay");

module.exports = (req, res) => {
  const action = String((req.query && req.query.action) || "");
  pay.handle(req, res, "/api/pay/" + action, new URL(req.url, "http://localhost").searchParams);
};
