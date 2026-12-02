// The Trivia Room — question writer, fact-checker and answer judge for Mr. Paul's trivia game.
// Parts (POST JSON with "part"):
//   round     { age, level, kind: "warmup"|"pick"|"mystery", categories:[...], count, avoid:[...] }
//               -> { theme?, questions:[{ category, answer, aliases, clues[3], hint, options[4], fact, image }] }
//   lightning { age, level, avoid:[...] } -> { questions:[{ q, options[4], correct }] }
//   judge     { age, answer, aliases, clues, guess }  -> { correct }
//   theme     { theme, guess }                         -> { correct }
//   more      { age, answer, clues, fact, ask }        -> { reply }   (end-of-game "Ask Mr. Paul")
//   topic     { age, topic }                          -> { ok, topic, say }  (Your Own Topic box in Round 2)
// Env: ANTHROPIC_API_KEY (required), CLAUDE_MODEL (writer, default Sonnet), CLAUDE_CHECK_MODEL (quick jobs, default Haiku)
// Nothing about players is stored.

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const FAST = process.env.CLAUDE_CHECK_MODEL || "claude-haiku-5-5";
const HOURLY_LIMIT = 200;
const hits = new Map();

const AGE = {
  junior: { who: "children ages 5 to 10", style: "Very simple words and short sentences. Only things a young child knows or loves: animals, foods, toys, cartoons-style things, simple space and nature, everyday objects. Warm and silly." },
  teen: { who: "kids and teens ages 11 to 17", style: "Middle and high school level. Things a teen knows from school, sports, music, movies, games and the internet. Upbeat and playful." },
  adult: { who: "adults (18+)", style: "Smart pub-trivia level with surprising facts and some nostalgia from the 1930s to today. Witty." }
};
const LEVEL = {
  easy: "EASY: well-known answers most people in this age group would get. Clue 1 is tricky but fair, clue 3 makes it almost obvious.",
  medium: "MEDIUM: a mix of familiar answers and 'huh, I didn't know that' answers. Clue 1 is genuinely hard, clue 3 is easy.",
  hard: "HARD: deeper knowledge. Clue 1 is a real stumper that only an expert gets, clue 2 narrows it a lot, clue 3 is fair for a curious person."
};
const SAFE = "Everything must be family-friendly, true and checkable. Never about current politics, elections, religion debates, tragedies, violence, crime, drugs, or anything mean about groups of people. No private people. Topics are national or worldwide, never just one city or local area. Never quote song lyrics, poems or passages from books.";
const ANGLES = ["origins and firsts", "records and extremes", "surprising science behind it", "famous names", "places", "inventions", "everyday objects", "numbers and dates", "nicknames", "behind the scenes", "how it works", "around the world", "the 1950s and 1960s", "the 1970s and 1980s", "the 1990s and 2000s", "nature", "food connections", "word origins", "unusual facts", "famous moments"];

// ---------- helpers ----------
async function anthropic(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("api_" + r.status + " " + t.slice(0, 200)); }
  return r.json();
}
async function callTool(system, tool, user, maxTokens, check, model) {
  const m = model || MODEL;
  const data = await anthropic({
    model: m, max_tokens: maxTokens, system,
    ...(/haiku/i.test(m) ? { thinking: { type: "disabled" } } : {}),
    tools: [tool], tool_choice: { type: "auto" },
    messages: [{ role: "user", content: user }]
  });
  if (data.stop_reason === "max_tokens") throw new Error("too_long");
  const block = (data.content || []).find(b => b.type === "tool_use");
  if (block && block.input && check(block.input)) return block.input;
  const txt = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
  if (s >= 0 && e > s) { const j = JSON.parse(txt.slice(s, e + 1)); if (check(j)) return j; }
  throw new Error("bad_shape");
}
async function tryTwice(fn, first, second) {
  try { return await fn(first || MODEL); } catch (e) { console.error("retry:", e.message); return await fn(second || FAST); }
}
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
const ageOf = a => AGE[a] ? a : "adult";
const levelOf = l => LEVEL[l] ? l : "medium";
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
// only <b> survives in facts (bold keywords); everything else is plain text
const safeHtml = s => clip(s, 900).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/&lt;(\/?)b&gt;/g, "<$1b>");
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
  const now = Date.now(), hr = 3600e3;
  const list = (hits.get(ip) || []).filter(t => now - t < hr);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > HOURLY_LIMIT;
}
async function wikiImage(title) {
  if (!title) return null;
  try {
    const r = await fetch("https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(String(title).replace(/ /g, "_")), {
      signal: AbortSignal.timeout(5000), headers: { "user-agent": "TheTriviaRoom/1.0 (NuSpark educational game)" }
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (j.type === "disambiguation") return null;
    const src = (j.thumbnail && j.thumbnail.source) || (j.originalimage && j.originalimage.source) || null;
    if (!src || /\.svg/i.test(src) && !/png$/i.test(src)) return null;
    return { src, link: (j.content_urls && j.content_urls.desktop && j.content_urls.desktop.page) || "" };
  } catch (e) { return null; }
}

// ---------- write a round of clue questions ----------
const ROUND_TOOL = {
  name: "trivia_round",
  description: "A round of clue-ladder trivia questions.",
  input_schema: {
    type: "object",
    properties: {
      theme: { type: "string", description: "Mystery round only: the hidden theme that connects every answer, 1-4 words (e.g. 'Things with wings')" },
      theme_aliases: { type: "array", items: { type: "string" }, description: "Mystery round only: 2-5 other ways to say the theme" },
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            category: { type: "string", description: "Which of the given categories this belongs to, exactly as given" },
            answer: { type: "string", description: "The answer, short (1-4 words), the way it is most commonly written" },
            aliases: { type: "array", items: { type: "string" }, description: "2-6 other accepted ways to say the answer (short names, common spellings, with or without 'The')" },
            clues: { type: "array", items: { type: "string" }, description: "Exactly 3 clues, hardest first. Each clue is one sentence that alone points to ONE answer by the end. Never say the answer or a word from it in any clue." },
            hint: { type: "string", description: "A gentle 'Ask Mr. Paul' nudge that does not give the answer or its first letter" },
            options: { type: "array", items: { type: "string" }, description: "Exactly 4 short multiple-choice options; one is the answer, written exactly like 'answer'; the other 3 are believable wrong answers of the same type" },
            fact: { type: "string", description: "A 'Wow...Who Knew?' fact about the answer, 1-2 sentences. Include one plain-English definition of a key term, with that term in <b>bold</b> tags." },
            wiki: { type: "string", description: "The exact English Wikipedia article title for the answer, or '' if none" },
            kind: { type: "string", enum: ["person", "place", "thing", "animal", "event", "other"] }
          },
          required: ["category", "answer", "aliases", "clues", "hint", "options", "fact", "wiki", "kind"]
        }
      }
    },
    required: ["questions"]
  }
};
function goodQ(q) {
  if (!q || !q.answer || !Array.isArray(q.clues) || q.clues.length < 3 || !Array.isArray(q.options) || q.options.length < 4) return false;
  const a = String(q.answer).toLowerCase();
  const words = a.split(/\s+/).filter(w => w.length > 3);
  return !q.clues.slice(0, 3).some(c => words.some(w => String(c).toLowerCase().includes(w)));
}
async function writeRound(body) {
  const age = ageOf(body.age), level = levelOf(body.level);
  const kind = ["warmup", "pick", "mystery"].includes(body.kind) ? body.kind : "warmup";
  const count = Math.min(10, Math.max(4, parseInt(body.count, 10) || 5));
  const cats = (Array.isArray(body.categories) ? body.categories : []).map(c => clip(c, 60)).filter(Boolean).slice(0, 9);
  const avoid = (Array.isArray(body.avoid) ? body.avoid : []).map(a => clip(a, 50)).slice(-150);
  const angles = shuffle(ANGLES).slice(0, 4).join(", ");
  // "Anything Goes": any fun topic for this age group that the other categories don't already cover
  const all = (Array.isArray(body.allCats) ? body.allCats : cats).map(c => clip(c, 60)).filter(Boolean).slice(0, 8);
  const others = all.filter(c => !/anything goes/i.test(c));
  const anyNote = cats.some(c => /anything goes/i.test(c))
    ? ` "Anything Goes" means any fun topic this age group would enjoy that is NOT one of these other categories: ${others.join(", ")}. Pick something different each time (for example hobbies, holidays, colors, weather, jobs, words, toys, cars, famous places, games, gadgets, nature, everyday life), and keep "Anything Goes" as the category name.`
    : "";
  const ask = count + 2; // write extra so the fact-check can drop weak ones
  const how = kind === "mystery"
    ? `MYSTERY THEME ROUND: secretly pick one fun hidden theme. Every answer must fit it, from mixed categories (${cats.join(", ") || "general knowledge"}). Don't hint at the theme in the clues; players guess it at the end of the round.`
    : kind === "pick"
      ? `Split the questions evenly between these categories, alternating: ${cats.join(" | ")}.`
      : `WARM-UP ROUND: spread the questions evenly across these categories (mix them up): ${cats.join(", ")}.`;
  const out = await tryTwice(m => callTool(
    `You write questions for "The Trivia Room", a clue-ladder trivia game hosted by Mr. Paul for ${AGE[age].who}. ${AGE[age].style} ${LEVEL[level]} ${SAFE}
How a question works: 3 clues are shown one at a time, hardest first (worth 3, 2, then 1 points). The player can buzz in at any clue. So clue 1 alone should be answerable by an expert, and every clue must fit only the one answer. Answers are specific (a name, a thing, a place), never yes/no and never a number.
Accuracy matters most: use only facts you are certain of. If unsure, pick a different question.`,
    ROUND_TOOL,
    `${how}${anyNote}
Write ${ask} questions. Vary the angles; this game leans toward: ${angles}.
Do NOT use any of these answers (already played): ${avoid.join("; ") || "none yet"}.`,
    6000, j => Array.isArray(j.questions) && j.questions.length >= Math.min(3, count), m), MODEL, MODEL);

  let qs = out.questions.filter(goodQ).map(q => {
    const opts = q.options.slice(0, 4).map(o => clip(o, 60));
    if (!opts.some(o => o.toLowerCase() === String(q.answer).toLowerCase())) opts[0] = clip(q.answer, 60);
    return {
      category: clip(q.category, 60), answer: clip(q.answer, 60),
      aliases: (q.aliases || []).map(a => clip(a, 60)).slice(0, 8),
      clues: q.clues.slice(0, 3).map(c => clip(c, 260)), hint: clip(q.hint, 200),
      options: shuffle(opts), fact: safeHtml(q.fact), wiki: clip(q.wiki, 120), kind: q.kind
    };
  });

  // fact-check pass: a second reader drops anything wrong, ambiguous or unsafe
  try {
    const chk = await callTool(
      `You are a strict trivia fact-checker for a family game for ${AGE[age].who}. ${SAFE} For each numbered question, decide if it is OK: the answer is correct, every clue is true, the clues point to that one answer, no clue gives the answer away, the fun fact is true, and it suits the age group${kind === "mystery" ? ", and the answer fits the hidden theme" : ""}. When in doubt, mark it not OK.`,
      { name: "check", description: "Fact-check results", input_schema: { type: "object", properties: { bad: { type: "array", items: { type: "integer" }, description: "Numbers of the questions that are NOT OK" } }, required: ["bad"] } },
      (kind === "mystery" ? `Hidden theme: ${out.theme}\n` : "") + qs.map((q, i) => `${i + 1}. Answer: ${q.answer}\n   Clues: ${q.clues.join(" / ")}\n   Fact: ${q.fact.replace(/<\/?b>/g, "")}`).join("\n"),
      1500, j => Array.isArray(j.bad), FAST);
    const bad = new Set(chk.bad.map(n => n - 1));
    const kept = qs.filter((q, i) => !bad.has(i));
    if (kept.length >= Math.min(count, 3)) qs = kept;
  } catch (e) { console.error("check skipped:", e.message); }
  qs = qs.slice(0, count);

  // a picture for each answer (Wikipedia), never photos of real people
  await Promise.all(qs.map(async q => {
    q.image = q.kind === "person" ? null : await wikiImage(q.wiki);
    delete q.wiki; delete q.kind;
  }));
  const res = { questions: qs };
  if (kind === "mystery") { res.theme = clip(out.theme || "", 60); res.theme_aliases = (out.theme_aliases || []).map(a => clip(a, 60)).slice(0, 6); }
  return res;
}

// ---------- lightning round: quick multiple choice ----------
const LIGHT_TOOL = {
  name: "lightning",
  description: "Quick-fire multiple-choice questions",
  input_schema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            q: { type: "string", description: "A short question, max 14 words" },
            options: { type: "array", items: { type: "string" }, description: "Exactly 4 short options (1-4 words each)" },
            correct: { type: "integer", description: "Index 0-3 of the correct option" }
          },
          required: ["q", "options", "correct"]
        }
      }
    },
    required: ["questions"]
  }
};
async function lightning(body) {
  const age = ageOf(body.age), level = levelOf(body.level);
  const avoid = (Array.isArray(body.avoid) ? body.avoid : []).map(a => clip(a, 50)).slice(-150);
  const out = await tryTwice(m => callTool(
    `You write the Lightning Round for "The Trivia Room", a trivia game for ${AGE[age].who}. ${AGE[age].style} ${LEVEL[level].split(":")[0]} difficulty. ${SAFE} Quick, fun, mixed categories, questions readable in 3 seconds. Only facts you are certain of; exactly one option is right.`,
    LIGHT_TOOL,
    `Write 30 lightning questions, spread across these categories: ${(Array.isArray(body.categories) && body.categories.length ? body.categories : ["general knowledge"]).map(c => clip(c, 60)).slice(0, 9).join(", ")}.${(body.categories || []).some(c => /anything goes/i.test(c)) ? ` "Anything Goes" means any fun topic NOT in: ${(body.allCats || []).filter(c => !/anything goes/i.test(c)).map(c => clip(c, 60)).join(", ")}.` : ""} Mix up which position (0-3) holds the right answer. Avoid these topics/answers already played: ${avoid.join("; ") || "none"}.`,
    4000, j => Array.isArray(j.questions) && j.questions.length >= 10, m), FAST, MODEL);
  const qs = out.questions.filter(q => q && q.q && Array.isArray(q.options) && q.options.length >= 4 && q.correct >= 0 && q.correct <= 3)
    .map(q => ({ q: clip(q.q, 160), options: q.options.slice(0, 4).map(o => clip(o, 50)), correct: q.correct }));
  return { questions: shuffle(qs) };
}

// ---------- a topic the player typed in: family-friendly check ----------
async function topic(body) {
  const age = ageOf(body.age), raw = clip(body.topic, 80);
  const out = await callTool(
    `You screen topics typed by players of "The Trivia Room", a family trivia game for ${AGE[age].who}. ${SAFE} A topic is OK if it is family-friendly for that age group and has plenty of well-known, checkable facts (a hobby, animal, place, sport, band, era, invention, food, book series, etc.). Not OK: anything adult, violent, hateful, about current politics, about a private person, or nonsense.`,
    { name: "topic_check", description: "Decide if a typed topic is OK for the trivia game", input_schema: { type: "object", properties: {
      ok: { type: "boolean" },
      topic: { type: "string", description: "If ok: the topic cleaned up (fixed spelling, short, title case), e.g. 'The Beatles'" },
      say: { type: "string", description: "If not ok: one friendly sentence from Mr. Paul suggesting a fun topic instead, without repeating the typed topic" }
    }, required: ["ok"] } },
    `Typed topic: ${raw}`, 300, j => typeof j.ok === "boolean", FAST);
  return { ok: !!out.ok, topic: clip(out.topic || raw, 50), say: clip(out.say || "Let's pick a different topic. How about animals or space?", 200) };
}

// ---------- judging typed answers (only when the page's own spelling check isn't sure) ----------
async function judge(body) {
  const out = await callTool(
    `You judge answers in a family trivia game. Be fair and friendly: accept misspellings, missing or extra 'the', last names alone for well-known people, and the same thing said another common way. Reject a different thing, something too vague, or a wrong person/place.`,
    { name: "verdict", description: "Is the guess correct?", input_schema: { type: "object", properties: { correct: { type: "boolean" } }, required: ["correct"] } },
    `Correct answer: ${clip(body.answer, 80)} (also accepted: ${(body.aliases || []).map(a => clip(a, 60)).join(", ")})\nClues: ${(body.clues || []).map(c => clip(c, 200)).join(" / ")}\nPlayer's guess: ${clip(body.guess, 80)}`,
    200, j => typeof j.correct === "boolean", FAST);
  return { correct: out.correct };
}
async function theme(body) {
  const out = await callTool(
    `You judge a guess of the hidden theme in a trivia round. Accept it if it means the same thing or is close enough that a fair host would give the points.`,
    { name: "verdict", description: "Is the theme guess correct?", input_schema: { type: "object", properties: { correct: { type: "boolean" } }, required: ["correct"] } },
    `Hidden theme: ${clip(body.theme, 80)} (also: ${(body.aliases || []).map(a => clip(a, 60)).join(", ")})\nThe answers were: ${(body.answers || []).map(a => clip(a, 60)).join(", ")}\nPlayer's guess: ${clip(body.guess, 100)}`,
    200, j => typeof j.correct === "boolean", FAST);
  return { correct: out.correct };
}
async function more(body) {
  const age = ageOf(body.age);
  const data = await anthropic({
    model: MODEL, max_tokens: 900,
    system: `You are Mr. Paul, the warm, witty host of The Trivia Room, answering a follow-up question about a trivia answer for ${AGE[age].who}. ${SAFE} Answer in 2 short paragraphs of plain English. Put 2-3 key terms in <b>bold</b> with a quick plain-English definition. Only facts you are sure of; if something isn't known, say so. If the question isn't about the answer, gently steer back.`,
    messages: [{ role: "user", content: `The trivia answer was: ${clip(body.answer, 80)}\nClues: ${(body.clues || []).map(c => clip(c, 200)).join(" / ")}\nFun fact shown: ${clip(String(body.fact || "").replace(/<\/?b>/g, ""), 400)}\nPlayer asks: ${clip(body.ask, 400)}` }]
  });
  const txt = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
  return { reply: safeHtml(txt.slice(0, 2400)).replace(/\n{2,}/g, "<br><br>") };
}

module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "trivia-room"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  if (req.method === "GET") return res.json({ ok: true, anthropic_key_set: !!process.env.ANTHROPIC_API_KEY, model: MODEL, fast_model: FAST });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "missing_key", message: "The game isn't set up yet." });
  if (limited(req)) return res.status(429).json({ error: "slow_down", message: "That's a lot of trivia! Take a short break and come back soon." });
  const body = req.body || {};
  try {
    if (body.part === "round") return res.json(await writeRound(body));
    if (body.part === "lightning") return res.json(await lightning(body));
    if (body.part === "topic") return res.json(await topic(body));
    if (body.part === "judge") return res.json(await judge(body));
    if (body.part === "theme") return res.json(await theme(body));
    if (body.part === "more") return res.json(await more(body));
    return res.status(400).json({ error: "unknown_part" });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: "failed", message: "Mr. Paul dropped his question cards. Please try again." });
  }
};

// ---------- website lock ----------
// Only answer this tool's own pages and Paul's websites, so nobody else can run the tool on his credits.
// Add more sites in Vercel with an ALLOWED_SITES setting (comma separated); set LOCK_OFF to 1 to switch the lock off.
function allowedRequest(req) {
  if (String(process.env.LOCK_OFF || "") === "1") return true;
  const sites = ["nusparkpublishing.com", "nusparkmarketing.com", "nusparklearnwow.com"]
    .concat(String(process.env.ALLOWED_SITES || "").split(",").map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  const ok = u => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === host || h === "localhost" || h === "127.0.0.1" || sites.some(d => h === d || h.endsWith("." + d));
    } catch (e) { return false; }
  };
  const origin = req.headers.origin, ref = req.headers.referer || req.headers.referrer;
  if (origin && origin !== "null") return ok(origin);
  if (ref) return ok(ref);
  return req.method === "GET";
}
function blockRequest(res) {
  res.statusCode = 403;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: "not_allowed", message: "This tool only works on NuSpark websites." }));
}
