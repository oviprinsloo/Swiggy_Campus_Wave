// mcpClient.js
import crypto from "node:crypto";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const SWIGGY_AUTH_BASE = "https://mcp.swiggy.com";
const TOKEN_FILE = "./.swiggy_tokens.json";

let oauthState = {
  clientId: null,
  codeVerifier: null,
  state: null,
  accessToken: null,
  refreshToken: null,
  expiresAt: 0,
};

// Load cached tokens on restart
if (fs.existsSync(TOKEN_FILE)) {
  oauthState = { ...oauthState, ...JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8")) };
}

function saveState() {
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(oauthState, null, 2));
}

function base64Url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 1. Dynamic Client Registration + OAuth 2.1 PKCE Authorization URL
export async function getSwiggyLoginUrl(redirectUri) {
  if (!oauthState.clientId) {
    const regRes = await fetch(`${SWIGGY_AUTH_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Swiggy Campus Wave Prototype",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!regRes.ok) throw new Error(`DCR failed: ${await regRes.text()}`);
    const reg = await regRes.json();
    oauthState.clientId = reg.client_id;
  }

  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(16));

  oauthState.codeVerifier = codeVerifier;
  oauthState.state = state;
  saveState();

  const params = new URLSearchParams({
    response_type: "code",
    client_id: oauthState.clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    scope: "mcp:tools",
  });

  return `${SWIGGY_AUTH_BASE}/auth/authorize?${params.toString()}`;
}

// 2. Exchange Authorization Code for Access + Refresh Tokens
export async function handleSwiggyCallback({ code, state, redirectUri }) {
  if (state !== oauthState.state) throw new Error("OAuth state mismatch");

  const res = await fetch(`${SWIGGY_AUTH_BASE}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: oauthState.clientId,
      code,
      code_verifier: oauthState.codeVerifier,
      redirect_uri: redirectUri,
    }),
  });

  if (!res.ok) throw new Error(`Token exchange failed: ${await res.text()}`);
  const data = await res.json();
  oauthState.accessToken = data.access_token;
  oauthState.refreshToken = data.refresh_token;
  oauthState.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  saveState();
  return true;
}

// 3. Proactive Refresh (tokens expire; refresh when <= 60s left)
async function getValidAccessToken() {
  if (!oauthState.accessToken) return null;
  if (Date.now() < oauthState.expiresAt - 60_000) return oauthState.accessToken;

  if (!oauthState.refreshToken) return null;
  const res = await fetch(`${SWIGGY_AUTH_BASE}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: oauthState.refreshToken,
    }),
  });
  if (!res.ok) return null;

  const data = await res.json();
  oauthState.accessToken = data.access_token;
  oauthState.refreshToken = data.refresh_token || oauthState.refreshToken;
  oauthState.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  saveState();
  return oauthState.accessToken;
}

export function isSwiggyConnected() {
  return Boolean(oauthState.accessToken);
}

// 4. Call any Swiggy MCP tool over Streamable HTTP + capture trace metadata
const clients = {};

async function getMcpClient(serverName) {
  const token = await getValidAccessToken();
  if (!token) throw new Error("NOT_AUTHENTICATED");

  if (!clients[serverName]) {
    const transport = new StreamableHTTPClientTransport(
      new URL(`${SWIGGY_AUTH_BASE}/${serverName}`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${token}` },
        },
      }
    );
    const client = new Client({ name: "campus-wave-concierge", version: "1.0.0" });
    await client.connect(transport);
    clients[serverName] = client;
  }
  return clients[serverName];
}

export async function callSwiggyTool(serverName, toolName, args = {}, traceLog = []) {
  const start = Date.now();
  try {
    const client = await getMcpClient(serverName);
    const result = await client.callTool({ name: toolName, arguments: args });
    // Per Swiggy docs, structured JSON lives in result.structuredContent; text summary in result.content
    const payload = result.structuredContent ?? result.content;

    traceLog.push({
      server: `mcp.swiggy.com/${serverName}`,
      tool: toolName,
      args,
      latencyMs: Date.now() - start,
      status: "LIVE_OK",
    });
    return payload;
  } catch (err) {
    // Reset client on 401/session drop so next request reconnects cleanly
    delete clients[serverName];
    traceLog.push({
      server: `mcp.swiggy.com/${serverName}`,
      tool: toolName,
      args,
      latencyMs: Date.now() - start,
      status: "ERROR",
      error: err.message,
    });
    throw err;
  }
}