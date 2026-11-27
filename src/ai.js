import { GoogleGenAI } from "@google/genai";

// OpenRouter first (free vision models), then Gemini as the backup.
// OpenRouter tries the models in this list in order within a single request.
const OPENROUTER_MODELS = ["nvidia/nemotron-3.5-super-vl:free", "google/gemma-4-31b-it:free"];
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_FALLBACK_MODEL = "gemini-3.6-flash";
const TIMEOUT_MS = 35000;

const SYSTEM = `You estimate the calories and protein of food for a personal calorie log.
The user gives a short description, which may include a weight, and optionally a photo.
Use the weight when given; otherwise infer a typical portion from the photo or description.
Account for visible cooking oil, sauces, dressings and drinks.
Give a single best-estimate number of kilocalories, and of grams of protein, for everything described or shown, not a range.
Keep "name" short (a few words) and "notes" to one or two sentences explaining the main assumptions.
Answer with only a JSON object with the keys "name", "kcal", "protein" and "notes".`;

const SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "Short name of the food or meal" },
    kcal: { type: "integer", description: "Best estimate of total kilocalories" },
    protein: { type: "integer", description: "Best estimate of total grams of protein" },
    notes: { type: "string", description: "Brief explanation of the assumptions" },
  },
  required: ["name", "kcal", "protein", "notes"],
};

// Downscale the photo before sending: smaller upload, faster response, and the
// model does not need more than ~1568px on the long edge.
export async function prepareImage(file, maxEdge = 1568, quality = 0.85) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  return { base64: dataUrl.split(",")[1], dataUrl };
}

// The SDK's error message is generic; the useful text is in the JSON body,
// which Google sends as either {error:{message}} or [{error:{message}}].
function apiMessage(err) {
  try {
    const body = JSON.parse(err.body);
    const message = (Array.isArray(body) ? body[0] : body)?.error?.message;
    if (message) return message;
  } catch {}
  return String(err?.message ?? "");
}

// An error the user sees; `fallback` marks failures worth retrying on another model.
function fail(message, fallback = false) {
  const err = new Error(message);
  err.fallback = fallback;
  return err;
}

// One request to OpenRouter. Resolves to the answer text, or throws a `fail` error.
async function callOpenRouter(apiKey, text, imageBase64) {
  const content = [{ type: "text", text }];
  if (imageBase64) content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res, body;
  try {
    res = await fetch(OPENROUTER_URL, {
      method: "POST",
      signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-Title": "Calorie Counter" },
      body: JSON.stringify({
        models: OPENROUTER_MODELS,
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content }],
        // Models that don't support schemas ignore this; the answer is checked either way.
        response_format: { type: "json_schema", json_schema: { name: "estimate", strict: true, schema: { ...SCHEMA, additionalProperties: false } } },
        reasoning: { effort: "low" },
      }),
    });
    body = await res.json().catch(() => null);
  } catch (err) {
    console.error("OpenRouter call failed", err);
    if (controller.signal.aborted) throw fail(`No answer from OpenRouter after ${TIMEOUT_MS / 1000}s. Try again.`, true);
    throw fail("Couldn't reach the API. Are you online?");
  } finally {
    clearTimeout(timer);
  }

  // Errors can come as a non-2xx status, or as a 200 with an error in the body or the choice.
  const choice = body?.choices?.[0];
  const error = body?.error ?? choice?.error;
  if (!res.ok || error) {
    console.error("OpenRouter error", res.status, body);
    const status = error?.code ?? res.status;
    const msg = error?.message ?? `HTTP ${res.status}`;
    if (status === 401) throw fail("Invalid OpenRouter API key. Check it in Settings.");
    // Everything else (rate limit, daily free quota, busy or missing model) is worth handing to Gemini.
    throw fail(`OpenRouter error ${status}: ${msg}`, true);
  }
  const answer = choice?.message?.content;
  if (!answer) throw fail("The model didn't return an estimate. Try again.", true);
  console.info(`Estimate from OpenRouter (${body.model})`);
  return answer;
}

// One request to one Gemini model. Resolves to the answer text, or throws a `fail` error.
async function callGemini(client, model, timeoutMs, input) {
  // Our own deadline: abort the fetch and stop waiting, since the SDK's
  // timeout option doesn't reliably end a stalled request in the browser.
  const timeoutMessage = `No answer from Gemini after ${timeoutMs / 1000}s. Try again.`;
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(fail(timeoutMessage, true));
    }, timeoutMs);
  });

  let interaction;
  try {
    interaction = await Promise.race([deadline, client.interactions.create(
      {
        model,
        system_instruction: SYSTEM,
        input,
        // A calorie estimate doesn't need deep reasoning; low thinking keeps it fast.
        generation_config: { thinking_level: "low" },
        response_format: { type: "text", mime_type: "application/json", schema: SCHEMA },
      },
      // One quick retry at most, so a rate limit surfaces as an error instead of a long wait.
      { fetch_options: { signal: controller.signal }, retries: { strategy: "attempt-count-backoff", maxRetries: 1, backoff: { initialInterval: 1000, maxInterval: 4000, exponent: 2, maxElapsedTime: 10000 }, retryConnectionErrors: true } },
    )]);
  } catch (err) {
    console.error(`Gemini call failed (${model})`, err);
    if (controller.signal.aborted) throw fail(timeoutMessage, true);
    // The interactions client throws its own error class, so match on status rather than type.
    const status = err?.status;
    const msg = apiMessage(err);
    if (status === 401 || status === 403 || /api key/i.test(msg)) throw fail("Invalid Gemini API key. Check it in Settings.");
    // Each model has its own quota, so a rate limit is worth trying elsewhere.
    if (status === 429) throw fail("Rate limited. Try again in a moment.", true);
    if (!status && (err instanceof TypeError || /failed to fetch|unable to make request|network/i.test(msg))) throw fail("Couldn't reach the API. Are you online?");
    // Server errors and an unavailable model are the other cases another model may get past.
    throw fail(status ? `API error ${status}: ${msg}` : msg || "Something went wrong. Try again.", status === 404 || status >= 500);
  } finally {
    clearTimeout(timer);
  }

  if (interaction.status && interaction.status !== "completed") {
    console.error(`Gemini interaction not completed (${model})`, interaction);
    throw fail(`Gemini stopped early (${interaction.status}). Try again.`, true);
  }
  const text = interaction.output_text;
  if (!text) throw fail("The model didn't return an estimate. Try again.", true);
  return text;
}

// Models sometimes wrap the JSON in a code fence or add a sentence around it.
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {}
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch {}
  }
  throw new Error("Couldn't read the model's answer. Try again.");
}

export async function estimateCalories({ openrouterKey, geminiKey, description, imageBase64 }) {
  const lines = [];
  if (description) lines.push(`Description: ${description}`);
  if (!description) lines.push("Estimate the calories of the food in the photo.");
  const prompt = lines.join("\n");

  // Each provider that has a key gets a turn, in order. A failure that another
  // model may get past (timeout, overload, rate limit) moves on to the next;
  // one it can't fix (bad key, offline) stops here.
  const attempts = [];
  if (openrouterKey) attempts.push(["OpenRouter", () => callOpenRouter(openrouterKey, prompt, imageBase64)]);
  if (geminiKey) {
    const client = new GoogleGenAI({ apiKey: geminiKey });
    // Text before the image, as the Gemini docs recommend for a single image.
    const input = [{ type: "text", text: prompt }];
    if (imageBase64) input.push({ type: "image", data: imageBase64, mime_type: "image/jpeg" });
    attempts.push([GEMINI_MODEL, () => callGemini(client, GEMINI_MODEL, TIMEOUT_MS, input)]);
    attempts.push([GEMINI_FALLBACK_MODEL, () => callGemini(client, GEMINI_FALLBACK_MODEL, TIMEOUT_MS, input)]);
  }
  if (!attempts.length) throw new Error("Add an OpenRouter or Gemini API key in Settings first.");

  let text;
  for (const [i, [label, attempt]] of attempts.entries()) {
    try {
      text = await attempt();
      break;
    } catch (err) {
      if (!err.fallback || i === attempts.length - 1) throw err;
      console.warn(`${label} failed, trying ${attempts[i + 1][0]}:`, err.message);
    }
  }
  const result = parseJson(text);
  // The schema isn't strictly enforced, so check the fields before using them.
  const kcal = Number(result.kcal);
  if (!Number.isFinite(kcal)) throw new Error("The model didn't return a calorie number. Try again.");
  // Protein is a bonus: a missing or odd value leaves the field blank rather than failing the estimate.
  const protein = Number(result.protein);
  return {
    name: String(result.name ?? ""),
    kcal: Math.round(kcal),
    protein: result.protein != null && Number.isFinite(protein) && protein >= 0 ? Math.round(protein) : null,
    notes: String(result.notes ?? ""),
  };
}
