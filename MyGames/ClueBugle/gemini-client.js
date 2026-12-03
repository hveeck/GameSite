// Solo-mode adapter. Gemini runs exclusively in a Supabase Edge Function;
// no Gemini credential is ever held by this page.
const CB_AI_ENDPOINT = 'https://joqypdrkojtinlflbvur.supabase.co/functions/v1/cluebugle-ai';
let cbLastFallbackToastAt = 0;
let cbCooldownUntil = 0;

function cbNotifyFallback(reason) {
  const now = Date.now();
  if (now - cbLastFallbackToastAt > 8000) {
    cbLastFallbackToastAt = now;
    toast(`Gemini fallback (${reason}); backup bot took this turn.`);
  }
}

function cbAuthHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (typeof serverKey === 'string' && serverKey) {
    headers.apikey = serverKey;
    headers.Authorization = 'Bearer ' + serverKey;
  }
  return headers;
}

async function cbGeminiRequest(g, team, level, role) {
  const waitSec = Math.ceil((cbCooldownUntil - Date.now()) / 1000);
  if (waitSec > 0) {
    const err = new Error(`Gemini cooldown active. Retry in ${waitSec}s.`);
    err.status = 429;
    throw err;
  }
  const other = team === 'red' ? 'blue' : 'red';
  const recentLog = (g.log || []).slice(0, 14).reverse();
  const data = {
    role,
    team,
    difficulty: level,
    board: g.words,
    revealed: g.revealed,
    previous: recentLog,
    ours: remaining(g, team),
    theirs: remaining(g, other),
    strategy: (typeof localStorage !== 'undefined' ? localStorage.getItem('cb_ai_risk') : null) || 'balanced',
    ...(role === 'spymaster'
      ? { keys: g.keys }
      : {
          clue: g.clue,
          priorClues: g.priorClues?.[team] || [],
          carryBonus: g.carryEnabled ? (g.clue?.bonus || 0) : 0,
        }),
  };

  const timeoutMs = role === 'spymaster' ? 45000 : 25000;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(CB_AI_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: cbAuthHeaders(),
        body: JSON.stringify(data),
      });
      const result = await response.json().catch(() => ({ error: 'Invalid response from Gemini service' }));
      if (response.ok && !result.error) return result;
      if (response.status === 429) {
        const m = /retry in (\d+)s/i.exec(result.error || '');
        cbCooldownUntil = Date.now() + (m ? Number(m[1]) : 30) * 1000;
      }
      const error = new Error(result.error || `AI returned ${response.status}`);
      error.status = response.status;
      throw error;
    } catch (error) {
      const retryable =
        error.name === 'AbortError' ||
        error instanceof TypeError ||
        error.status === 422 ||
        error.status === 500 ||
        error.status === 502 ||
        error.status === 503 ||
        error.status === 504;
      if (attempt === 1 || !retryable) throw error;
      console.warn('Gemini temporary failure; retrying once:', error.message);
    } finally {
      clearTimeout(timer);
    }
  }
  throw Error('AI service unavailable');
}

async function cbLiveClue(g, team, level) {
  try {
    const result = await cbGeminiRequest(g, team, level, 'spymaster');
    if (!Number.isInteger(result.n) || result.n < 1 || !cbLegalClue(result.word, new Set(g.words))) {
      throw Error('Client legality rejected clue: ' + result.word);
    }
    return {
      word: result.word,
      n: result.n,
      targets: result.targets,
      reason: result.reason,
      verification: result.verification,
      provider: 'gemini',
    };
  } catch (e) {
    console.warn('Gemini Spymaster unavailable for this turn:', e);
    cbNotifyFallback(e.status ? `HTTP ${e.status}` : e.message || 'error');
    const local = aiClue(g, team, level);
    return { ...local, provider: 'local' };
  }
}

async function cbLiveGuess(g, team, level) {
  const planKey = `${g.round}:${g.clue.word}`;
  if (!g.aiPlan || g.aiPlan.key !== planKey) {
    try {
      const result = await cbGeminiRequest(g, team, level, 'guesser');
      g.aiPlan = { key: planKey, clue: g.clue.word, guesses: result.guesses, stopAfter: result.stopAfter };
    } catch (e) {
      console.warn('Gemini Guesser unavailable for this turn:', e);
      cbNotifyFallback(e.status ? `HTTP ${e.status}` : e.message || 'error');
      g.aiPlan = { key: planKey, fallback: true };
      return { choice: aiGuess(g, team, level), fallback: true };
    }
  }
  if (g.aiPlan.fallback) return { choice: aiGuess(g, team, level), fallback: true };
  if (g.guesses >= g.aiPlan.stopAfter) return { choice: null, fallback: false };
  const next = g.aiPlan.guesses.find((w) => g.words.includes(w) && !g.revealed[g.words.indexOf(w)]);
  return { choice: next ? { i: g.words.indexOf(next), sim: 1, margin: 1 } : null, fallback: false };
}

function cbRememberGeminiGame() {}

async function cbGetPostgameReview(g, role) {
  const rounds = (g.roundReview || []).filter((r) => r.team === 'red').map((r) => ({
    round: r.round,
    clue: r.word,
    n: r.n,
    clueGiver: r.ai ? 'gemini' : 'human',
    guesses: r.guesses.map((z) => ({ word: z.word, color: z.key })),
    predictedMatches: (r.scores || []).slice(0, 6).map((z) => ({ word: z.word, score: Math.round(100 * z.score) })),
  }));
  const redNotes = (g.review || []).filter((r) => r.team === 'red');
  for (const r of rounds) {
    const note = redNotes.find((n) => n.round === r.round && n.word === r.clue);
    if (note) {
      r.intended = note.targets.map((t) => t.word);
      r.originalExplanation = note.reason || '';
    }
  }
  const payload = {
    role: 'review',
    team: 'red',
    humanRole: role,
    board: g.words,
    keys: g.keys,
    revealed: g.revealed,
    winner: g.winner,
    rounds: rounds.slice(0, 22),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const response = await fetch(CB_AI_ENDPOINT, {
      method: 'POST',
      headers: cbAuthHeaders(),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok || data.error) throw Error(data.error || 'Gemini review unavailable');
    if (!Array.isArray(data.rounds)) throw Error('Review response incomplete');
    return data;
  } finally {
    clearTimeout(timer);
  }
}
