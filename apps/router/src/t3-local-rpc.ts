import { T3_SERVICE_PORT, T3_UPSTREAM_PORT } from "./blueprint.ts";

// Embedded on the Sprite. The token and WebSocket ticket never leave loopback.
// Read the first access snapshot or the final response to a single update request.
export const T3_LOCAL_RPC = String.raw`
const { execFileSync } = require("node:child_process");
const auth = (...args) => execFileSync("t3", ["auth", ...args], {
  encoding: "utf8", timeout: 6000, stdio: ["ignore","pipe","pipe"]
});
const {existsSync, readFileSync} = require("node:fs");
const serviceEnv = "/home/sprite/.t3/service.env";
const upstream = existsSync(serviceEnv) && /^T3CODE_PORT=${T3_UPSTREAM_PORT}$/m.test(readFileSync(serviceEnv, "utf8"));
const host = "127.0.0.1:" + (upstream ? ${T3_UPSTREAM_PORT} : ${T3_SERVICE_PORT});

async function localRpc(tag, payload, scope, ttl, label, timeout) {
  if (typeof WebSocket === "undefined") throw Error();
  const reader = JSON.parse(auth("session", "issue", "--scope", scope,
    "--ttl", ttl, "--label", label, "--json"));
  let ws, timer;
  try {
    const res = await fetch("http://" + host + "/api/auth/websocket-ticket/rpc", {
      method: "POST", headers: {authorization: "Bearer " + reader.token},
      signal: AbortSignal.timeout(3500), redirect: "error"
    });
    if (!res.ok) throw Error();
    const {ticket} = await res.json();
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(reject, timeout);
      ws = new WebSocket("ws://" + host + "/ws?orchestrationProtocol=2&wsTicket=" + encodeURIComponent(ticket));
      ws.onerror = ws.onclose = reject;
      ws.onopen = () => ws.send(JSON.stringify({
        _tag:"Request",id:"1",tag,payload,headers:[]
      }));
      ws.onmessage = event => {
        try {
          const data = JSON.parse(event.data);
          if (data.requestId !== "1") return;
          if (data._tag === "Exit") {
            if (data.exit._tag !== "Success") return reject();
            return resolve(data.exit.value);
          }
          const first = data.values?.[0];
          if (first?.type !== "snapshot") return reject();
          resolve(first.payload);
        } catch { reject(); }
      };
    });
    return {result, sessionId: reader.sessionId};
  } finally {
    clearTimeout(timer);
    ws?.close();
    auth("session", "revoke", reader.sessionId);
  }
}
`;
