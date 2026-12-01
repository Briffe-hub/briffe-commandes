const { frAnthropicError } = require("../lib/anthropic-errors.js");
// Modèle imposé côté serveur (un seul endroit à changer quand Anthropic retire un modèle) :
// variable Netlify CLAUDE_MODEL si définie, sinon le modèle par défaut ci-dessous.
const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
function withModel(raw) { let b = {}; try { b = JSON.parse(raw || "{}"); } catch (e) {} b.model = MODEL; return b; }
exports.handler = async function(event) {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify(withModel(event.body))
    });
    const data = await response.json();
    // erreur API (crédit épuisé, clé refusée…) : message en clair, relu par les briques via data.error.message
    if (!response.ok && data && data.error) {
      const fr = frAnthropicError(response.status, data.error);
      if (fr) { data.error.original = data.error.message; data.error.message = fr; }
    }
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify(data)
    };
  } catch(e) {
    return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
  }
};
