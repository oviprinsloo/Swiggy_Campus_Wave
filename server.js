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
const REDIRECT_URI = `${process.env.BASE_URL || `http://localhost:${PORT}`}/auth/callback`;
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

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
  const result = joinWave(req.params.id, req.body);
  if (!result) return res.status(404).json({ error: "Wave not found" });
  res.json(result);
});

app.get("/api/ops/batch/:id", (req, res) => {
  res.json(getBatchManifest(req.params.id));
});

// --- Swiggy MCP Concierge Route ---
app.post("/api/concierge", async (req, res) => {
  const { prompt, mode = "auto", hostel = "Hostel Block B Gate" } = req.body;
  const activeWaves = listWaves(hostel);
  const traceLog = [];
  const isSquadQuery =
    mode === "squad" || /\b(\d+\s*(friends|people|us|of us)|dineout|table|squad|group)\b/i.test(prompt);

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
        // Solo Budget-First Flow: search live Food menu with veg filter if mentioned
        const vegOnly = /\bveg\b/i.test(prompt) && !/\bnon-?veg\b/i.test(prompt) ? 1 : 0;
        const dishQuery = /biryani/i.test(prompt)
          ? "biryani"
          : /spicy|roll|noodle|paneer/i.test(prompt)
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
        // Squad Arbitrage Flow: run Food + Dineout MCP calls in parallel
        const [foodRestaurants, dineoutRestaurants] = await Promise.all([
          callSwiggyTool("food", "search_restaurants", { query: "north indian biryani", ...locArgs }, traceLog),
          callSwiggyTool("dineout", "search_restaurants_dineout", { query: "casual dining", ...locArgs }, traceLog),
        ]);

        // Fetch real table slots for top Dineout match if returned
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
      // Fall through gracefully to simulated mode so a live demo never breaks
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

  // Step 2: Use Gemini to synthesize the budget/wave/Dineout decision card
  try {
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
      "totalCost": 165,
      "perPersonCost": 165,
      "deliveryFee": 0,
      "savings": 48,
      "waveId": "matching wave id or null",
      "highlights": ["bullet 1", "bullet 2"]
    }
  ]
}
Strictly respect the user's INR budget cap. Zero out deliveryFee when attaching to an active wave with >=3 orders.`;

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            {
              text: JSON.stringify({
                userPrompt: prompt,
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

    const parsed = JSON.parse(response.text);
    res.json({
      liveMcp: mcpContext.live,
      traceLog,
      result: parsed,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, traceLog });
  }
});

app.post("/api/cart/sync", async (req, res) => {
  const { confirmed, items = [], waveId } = req.body;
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
  console.log(`Campus Wave server running at http://localhost:${PORT}`);
  console.log(`Connect Swiggy MCP OAuth: http://localhost:${PORT}/auth/login`);
});