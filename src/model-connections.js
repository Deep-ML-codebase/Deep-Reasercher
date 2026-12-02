import { createHash, randomBytes } from "node:crypto";

export function localEndpoint(input) {
  const url = new URL(input);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname))
    throw new Error("Enter a local server address ending in /v1, such as http://127.0.0.1:11434/v1.");
  return url.origin + "/v1";
}

export async function localModels(input) {
  const baseUrl = localEndpoint(input);
  let response;
  try { response = await fetch(baseUrl + "/models", { redirect: "error", signal: AbortSignal.timeout(6000) }); }
  catch { throw new Error("Could not reach the local server. Start Ollama or LM Studio and check the address."); }
  if (!response.ok) throw new Error("The local model server returned HTTP " + response.status);
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error("Expected an OpenAI-compatible model list.");
  return data.map(item => item?.id).filter(id => typeof id === "string" && id.length > 0);
}

export function openRouterLogin(request = fetch) {
  let pending;
  return {
    start(origin, chat, model) {
      const state = randomBytes(32).toString("base64url"), verifier = randomBytes(32).toString("base64url");
      const callback = new URL(origin);
      callback.hostname = "localhost";
      pending = { state, verifier, origin, callback: callback.origin, chat, model, expires: Date.now() + 600000 };
      const url = new URL("https://openrouter.ai/auth");
      url.search = new URLSearchParams({ callback_url: callback.origin + "/auth/openrouter", state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256", key_label: "Deep-Reasercher" });
      return url.href;
    },
    reset() { pending = undefined; },
    async finish(origin, query) {
      const attempt = pending;
      if (!attempt || attempt.expires <= Date.now() || origin !== attempt.callback || query.get("state") !== attempt.state)
        throw new Error("This sign-in has expired or does not match. Start again in Settings.");
      pending = undefined;
      const code = query.get("code");
      if (!code) throw new Error("OpenRouter sign-in was cancelled.");
      const response = await request("https://openrouter.ai/api/v1/auth/keys", { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ code, code_verifier: attempt.verifier, code_challenge_method: "S256" }) });
      if (!response.ok) throw new Error("OpenRouter could not complete sign-in. Try again in Settings.");
      const { key } = await response.json();
      if (typeof key !== "string" || !key) throw new Error("OpenRouter did not return a key.");
      return { key, origin: attempt.origin, chat: attempt.chat, model: attempt.model };
    }
  };
}
