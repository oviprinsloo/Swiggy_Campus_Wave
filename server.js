// server.js
import "dotenv/config";
import express from "express";
import { GoogleGenAI } from "@google/genai";
import {
  getSwiggyLoginUrl,
  handleSwiggyCallback,
  isSwiggyConnected,
  callSwiggyTool,
} from "./mcpClient.js";
import { listWaves, joinWave, getBatchManifest } from "./waveStore.js";

const app = express();
app.use(express.json());
app.use(express.static("public"));

const PORT = process.env.PORT || 3001;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const REDIRECT_URI = `${BASE_URL}/auth/callback`;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

function buildFallbackDecision(isSquad, activeWaves) {
  if (!isSquad) {
    return {
      headline: "Solo Spicy Veg Wave Match — ₹173 All-In",
      recommendation:
        "Attached to the active Rolls & Bowls Express wave at Hostel Block B Gate (3/3 joined, ₹0 delivery unlocked). Total stays ₹7 under your ₹180 cap and saves ~₹45 vs. a solo order.",
      cards: [
        {
          type: "solo_wave",
          title: "Active Hostel Wave (₹0 Delivery)",
          restaurant: "Rolls & Bowls Express",
          totalCost: 173,
          perPersonCost: 173,
          deliveryFee: 0,
          savings: 45,
          waveId: activeWaves[0]?.id || "wave_blockB_rolls",
          highlights: [
            "Paneer Tikka Roll (₹155) + packaging/GST (~₹18 est.)",
            "Wave closes soon — single gate drop-rack pickup at Block B",
          ],
        },
      ],
    };
  }

  return {
    headline: "8 Friends (3 Veg / 5 Non-Veg) — Wave vs. Dineout",
    recommendation:
      "Both options stay under ₹350/head. Batched Wave Delivery saves the most cash (₹0 delivery), while Swiggy Dineout turns this into a zero-cleanup sit-down dinner at 8:00 PM.",
    cards: [
      {
        type: "squad_delivery",
        title: "Option A: Batched Hostel Wave",
        restaurant: "Campus Biryani House",
        totalCost: 2280,
        perPersonCost: 285,
        deliveryFee: 0,
        savings: 120,
        waveId: activeWaves[1]?.id || "wave_blockB_biryani",
        highlights: [
          "3 veg + 5 non-veg mini biryani/kebab combos",
          "Individually labeled bags delivered to Block B rack",
        ],
      },
      {
        type: "squad_dineout",
        title: "Option B: Swiggy Dineout (8:00 PM Slot)",
        restaurant: "Urban Spice Kitchen (Simulated Offer)",
        totalCost: 2640,
        perPersonCost: 330,
        deliveryFee: 0,
        savings: 360,
        waveId: null,
        highlights: [
          "Table for 8 near campus (modeled Student Rewards discount)",
          "₹20/head under your ₹350 cap — zero WhatsApp bill chasing",
        ],
      },
    ],
  };
}

// --- OAuth Routes ---
app.get("/auth/status", (_req, res) => {
  res.json({ connected: isSwiggyConnected() });
});

app.get("/auth/login", async (_req, res) => {
  try {
    const url = await getSwiggyLoginUrl(REDIRECT_URI);
    res.redirect(url);
  } catch (err) {
    res.status(500).send(`OAuth init error: ${err.message}`);
  }
});

app.get("/auth/callback", async (req, res) => {
  try {
    const { code, state } = req.query;
    await handleSwiggyCallback({ code, state, redirectUri: REDIRECT_URI });
    res.redirect("/?swiggy=connected");
  } catch (err) {
    res.status(500).send(`OAuth callback error: ${err.message}`);
  }
});

// --- Campus Wave & Ops Routes ---
app.get("/api/waves", (req, res) => {
  res.json({ waves: listWaves(req.query.hostel) });
});

app.post("/api/waves/:id/join", (req, res) => {
  const result = joinWave(req.params.id, req.body || {});
  if (!result) return res.status(404).json({ error: "Wave not found" });
  res.json(result);
});

app.get("/api/ops/batch/:id", (req, res) => {
  res.json(getBatchManifest(req.params.id));
});

// --- Swiggy MCP Concierge Route ---
app.post("/api/concierge", async (req, res) => {
  const { prompt = "", mode = "auto", hostel = "Hostel Block B Gate" } = req.body || {};
  const safePrompt = String(prompt).trim();
  const activeWaves = listWaves(hostel);
  const traceLog = [];
  const isSquadQuery =
    mode === "squad" ||
    /\b(\d+\s*(friends|people|us|of us)|dineout|table|squad|group)\b/i.test(safePrompt);

  let mcpContext = { mode: isSquadQuery ? "squad" : "solo", live: false, data: null };

  // Step 1: Query live Swiggy MCP tools when authenticated
  if (isSwiggyConnected()) {
    try {
      const addrRes = await callSwiggyTool("food", "get_addresses", {}, traceLog);
      const savedAddressId = addrRes?.addresses?.[0]?.id;
      const locArgs = savedAddressId
        ? { addressId: savedAddressId }
        : { latitude: Number(process.env.CAMPUS_LAT), longitude: Number(process.env.CAMPUS_LNG) };

      if (!isSquadQuery) {
        const vegOnly = /\bveg\b/i.test(safePrompt) && !/\bnon-?veg\b/i.test(safePrompt) ? 1 : 0;
        const dishQuery = /biryani/i.test(safePrompt)
          ? "biryani"
          : /spicy|roll|noodle|paneer/i.test(safePrompt)
          ? "spicy paneer roll"
          : "combo meal";

        const menuRes = await callSwiggyTool(
          "food",
          "search_menu",
          { query: dishQuery, veg: vegOnly, ...locArgs },
          traceLog
        );
        mcpContext = { mode: "solo", live: true, data: { menuRes } };
      } else {
        const [foodRestaurants, dineoutRestaurants] = await Promise.all([
          callSwiggyTool("food", "search_restaurants", { query: "north indian biryani", ...locArgs }, traceLog),
          callSwiggyTool("dineout", "search_restaurants_dineout", { query: "casual dining", ...locArgs }, traceLog),
        ]);

        const topDineoutId = dineoutRestaurants?.restaurants?.[0]?.id;
        let slots = null;
        if (topDineoutId) {
          slots = await callSwiggyTool(
            "dineout",
            "get_available_slots",
            { restaurantId: topDineoutId, guestCount: 8 },
            traceLog
          );
        }
        mcpContext = {
          mode: "squad",
          live: true,
          data: { foodRestaurants, dineoutRestaurants, slots },
        };
      }
    } catch (err) {
      mcpContext.fallbackReason = err.message;
    }
  } else {
    traceLog.push({
      server: "local-simulator",
      tool: "fallback_mode",
      args: { hint: "Visit /auth/login to enable live Swiggy MCP calls" },
      latencyMs: 4,
      status: "SIMULATED",
    });
  }

  // Step 2: Synthesize decision cards via Gemini, falling back cleanly on error/quota limits
  const sysPrompt = `You are Swiggy Campus Wave MCP Concierge.
Return ONLY valid JSON with:
{
  "headline": "short punchy title",
  "recommendation": "2-sentence student-friendly explanation",
  "cards": [
    {
      "type": "solo_wave" | "squad_delivery" | "squad_dineout",
      "title": "Option title",
      "restaurant": "Restaurant name",
      "totalCost": 173,
      "perPersonCost": 173,
      "deliveryFee": 0,
      "savings": 45,
      "waveId": "matching wave id or null",
      "highlights": ["bullet 1", "bullet 2"]
    }
  ]
}
Strictly respect the user's INR budget cap. Zero out deliveryFee when attaching to an active wave with >=3 orders.`;

  let parsed = null;
  try {
    if (!ai) throw new Error("Missing GEMINI_API_KEY env var");

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: JSON.stringify({
                userPrompt: safePrompt,
                activeHostelWaves: activeWaves,
                swiggyMcpResult: mcpContext,
              }),
            },
          ],
        },
      ],
      config: {
        systemInstruction: sysPrompt,
        responseMimeType: "application/json",
      },
    });

    const rawText = String(response.text || "")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    const candidate = JSON.parse(rawText);

    if (!candidate?.recommendation || !Array.isArray(candidate?.cards)) {
      throw new Error("Unexpected Gemini JSON shape");
    }
    parsed = candidate;
  } catch (err) {
    console.error("Gemini error — using simulated fallback:", err.status || "", err.message);
    traceLog.push({
      server: "local-simulator",
      tool: "concierge_fallback",
      args: { model: GEMINI_MODEL, reason: err.message },
      latencyMs: 2,
      status: "SIMULATED",
    });
    parsed = buildFallbackDecision(isSquadQuery, activeWaves);
  }

  res.json({
    liveMcp: mcpContext.live,
    traceLog,
    result: parsed,
    headline: parsed.headline,
    recommendation: parsed.recommendation,
    cards: parsed.cards,
  });
});

// --- Optional Cart Sync (requires explicit user confirmation) ---
app.post("/api/cart/sync", async (req, res) => {
  const { confirmed, items = [], waveId } = req.body || {};
  if (confirmed !== true) {
    return res.status(400).json({ error: "Explicit user confirmation required before cart mutation" });
  }
  if (!isSwiggyConnected()) {
    return res.status(409).json({ error: "Swiggy MCP is not connected" });
  }

  const traceLog = [];
  try {
    const result = await callSwiggyTool(
      "food",
      "update_food_cart",
      { items, waveId: waveId || null },
      traceLog
    );
    res.json({ liveMcp: true, traceLog, result });
  } catch (err) {
    res.status(502).json({ error: err.message, traceLog });
  }
});

app.listen(PORT, () => {
  console.log(`Campus Wave server running at ${BASE_URL}`);
  console.log(`Connect Swiggy MCP OAuth: ${BASE_URL}/auth/login`);
});