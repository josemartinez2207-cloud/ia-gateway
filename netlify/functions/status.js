// Netlify Function: GET /api/status
const { status } = require("../../core");
exports.default = async () =>
  new Response(JSON.stringify(status()), { headers: { "Content-Type": "application/json; charset=utf-8" } });
exports.config = { path: "/api/status" };
