// ClueBugle v7: server-side Gemini decisions. The Gemini secret never reaches
// the browser. Deploy separately from the existing multiplayer room function.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

const validWord = (s: unknown): s is string => typeof s === 'string' && /^[A-Z]{2,24}$/.test(s);
const validTeam = (s: unknown) => ['red', 'blue', 'neutral', 'assassin'].includes(String(s));

const MODEL = Deno.env.get('GEMINI_MODEL') || 'gemini-3.8-flash';
const VERIFIER_MODEL = Deno.env.get('GEMINI_VERIFIER_MODEL') || 'gemini-3.5-flash-lite';

const traffic = new Map<string, { minute: number; count: number }>();
const modelPauseUntil = new Map<string, number>();
const quotaDelay = (model: string) => Math.max(0, Math.ceil(((modelPauseUntil.get(model) || 0) - Date.now()) / 1000));

type ThinkTier = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';

function buildGenerationConfig(model: string, maxOutputTokens: number, tier: ThinkTier, temperature: number) {
  const base: Record<string, unknown> = {
    responseMimeType: 'application/json',
    maxOutputTokens,
  };
  if (model.startsWith('gemini-4')) {
    base.thinkingConfig = { thinkingLevel: tier === 'MINIMAL' ? 'LOW' : tier };
    return base;
  }
  if (model.startsWith('gemini-3')) {
    base.thinkingConfig = { thinkingLevel: tier };
    return base;
  }
  const budget = tier === 'MINIMAL' ? 0 : tier === 'LOW' ? 512 : tier === 'MEDIUM' ? 1536 : 3072;
  base.temperature = temperature;
  base.thinkingConfig = { thinkingBudget: budget };
  return base;
}

function parseJson(text: string): Record<string, unknown> {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value = JSON.parse(stripped);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch { /* Fall through to balanced-brace extraction. */ }
  let start = -1, depth = 0, inString = false, escaped = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (start < 0) {
      if (ch !== '{') continue;
      start = i;
      depth = 1;
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          const value = JSON.parse(stripped.slice(start, i + 1));
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value as Record<string, unknown>;
          }
        } catch { /* Reject malformed JSON. */ }
        break;
      }
    }
  }
  throw new Error('Gemini returned invalid JSON');
}

async function askGemini(
  key: string,
  model: string,
  prompt: string,
  options: { tier: ThinkTier; maxOutputTokens: number; deadline: number; temperature?: number; attempts?: number }
) {
  const { tier, maxOutputTokens, deadline, temperature = 0.35 } = options;
  const cooldown = quotaDelay(model);
  if (cooldown > 0) throw Error(`Gemini quota exceeded (429). Retry in ${cooldown}s.`);
  let last: Error = new Error('Gemini temporarily unavailable');
  const maxAttempts = options.attempts ?? 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) throw last;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(16000, remaining - 150)));
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: buildGenerationConfig(model, maxOutputTokens, tier, temperature),
          }),
        }
      );
      if (response.status === 429) {
        const errorBody = await response.text();
        const secondsFromBody = /retry in ([0-9.]+)s/i.exec(errorBody)?.[1];
        const headerSeconds = Number(response.headers.get('retry-after'));
        const pause = Math.min(120, Math.max(10, Number(secondsFromBody) || headerSeconds || 30));
        modelPauseUntil.set(model, Date.now() + pause * 1000);
        console.warn('ClueBugle Gemini quota reached', model, `cooldown ${Math.ceil(pause)}s`, errorBody.slice(0, 350));
        throw Error(`Gemini quota exceeded (429). Retry in ${Math.ceil(pause)}s.`);
      }
      if (response.ok) {
        const raw = await response.json();
        const parts = raw.candidates?.[0]?.content?.parts || [];
        const answer = parts
          .filter((p: { thought?: boolean; text?: string }) => !p.thought && typeof p.text === 'string')
          .map((p: { text: string }) => p.text)
          .join('');
        if (!answer) {
          throw Error(`Gemini returned no text (${raw.candidates?.[0]?.finishReason || raw.promptFeedback?.blockReason || 'unknown'})`);
        }
        try {
          return parseJson(answer);
        } catch {
          const finish = raw.candidates?.[0]?.finishReason || 'unknown';
          console.error('GEMINI INVALID JSON', JSON.stringify({ model, finish, sample: answer.slice(0, 400) }));
          throw new Error(`Gemini returned invalid JSON (${finish})`);
        }
      }
      const upstreamError = await response.text();
      console.error('GEMINI UPSTREAM ERROR', JSON.stringify({
        model,
        status: response.status,
        details: upstreamError.slice(0, 1500),
      }));
      last = new Error(`Gemini request failed (${response.status})`);
      if (![429, 500, 502, 503, 504].includes(response.status)) throw last;
    } catch (e) {
      last = e instanceof Error ? e : new Error(String(e));
      if (last.name !== 'AbortError' && !/Gemini request failed \((429|500|502|503|504)\)/.test(String(last))) {
        throw last;
      }
    } finally {
      clearTimeout(timer);
    }
    if (attempt === 0 && deadline - Date.now() > 1500) {
      await new Promise(r => setTimeout(r, 350));
    }
  }
  throw last;
}

async function askWithFallback(
  key: string,
  models: string[],
  prompt: string,
  options: { tier: ThinkTier; maxOutputTokens: number; deadline: number; temperature?: number }
) {
  const unique = [...new Set(models.filter(Boolean))];
  let lastErr: unknown = new Error('Gemini unavailable');
  for (let i = 0; i < unique.length; i++) {
    try {
      const tier = unique[i].includes('flash-lite') && options.tier === 'MEDIUM' ? 'LOW' : options.tier;
      return await askGemini(key, unique[i], prompt, { ...options, tier, attempts: 1 });
    } catch (e) {
      lastErr = e;
      const msg = String(e);
      const canFallback = i < unique.length - 1 && (
        /(429|500|502|503|504|404|invalid JSON|returned no text)/i.test(msg) || (e instanceof Error && e.name === 'AbortError')
      );
      if (!canFallback) throw e;
      console.warn(`ClueBugle failing over from ${unique[i]} to ${unique[i + 1]}:`, msg);
    }
  }
  throw lastErr;
}

const CLUE_RULES = `STRICT CODENAMES CLUE RULES:
1. Exactly ONE ordinary English word: letters A-Z only. No spaces, hyphens, numbers, or abbreviations.
2. Must NOT be any word on the 25-card board (revealed OR unrevealed), nor a plural/inflection of one.
3. Must NOT contain a board word (4+ letters) as a prefix/suffix, and no board word may contain the clue (4+ letters) as a prefix/suffix (e.g., RAIN and RAINBOW block each other).
4. Must NOT reuse any clue already given in this match.
5. Meaning-based associations only—never spelling, starting letters, or board position.
6. Every listed target must be a distinct, UNREVEALED friendly word.
7. Never give a clue that strongly points to the ASSASSIN.`;

function singularize(s: string): string {
  if (s.endsWith('IES') && s.length > 4) return s.slice(0, -3) + 'Y';
  if (s.endsWith('ES') && s.length > 4) return s.slice(0, -2);
  if (s.endsWith('S') && s.length > 3) return s.slice(0, -1);
  return s;
}

function extractUsedClues(history: string[]): Set<string> {
  const used = new Set<string>();
  for (const line of history) {
    const match = /\bclue:\s+([A-Z]+)\b/i.exec(line);
    if (match) used.add(match[1].toUpperCase());
  }
  return used;
}

function isLegalClueWord(word: string, board: string[], usedClues: Set<string>): boolean {
  if (!validWord(word) || word === 'SERVO' || usedClues.has(word)) return false;
  const wSing = singularize(word);
  return !board.some((b) => {
    if (b === word || singularize(b) === wSing) return true;
    if (b.length >= 4 && (word.startsWith(b) || word.endsWith(b))) return true;
    if (word.length >= 4 && (b.startsWith(word) || b.endsWith(word))) return true;
    return false;
  });
}

function legalCandidate(c: any, board: string[], available: string[], own: string[], usedClues: Set<string>) {
  const word = String(c?.word || '').trim().toUpperCase();
  const targets = Array.isArray(c?.targets)
    ? [...new Set<string>(c.targets.map((x: unknown) => String(x).trim().toUpperCase()))]
        .filter((w) => own.includes(w) && available.includes(w))
    : [];
  const n = targets.length;
  if (!isLegalClueWord(word, board, usedClues)) return null;
  if (n < 1 || n > Math.min(9, own.length)) return null;
  return { word, n, targets, reason: String(c?.reason || '').slice(0, 300) };
}

async function verifyClues(
  key: string,
  fallbackModel: string,
  available: string[],
  candidates: { word: string }[],
  deadline: number
) {
  const clueWords = candidates.map((x) => x.word);
  const prompt = `You are a human Codenames Guesser with NO knowledge of card colors or intended counts.
VISIBLE UNREVEALED WORDS: ${JSON.stringify(available)}
CLUES TO EVALUATE: ${JSON.stringify(clueWords)}

For EACH clue, list the 6 board words a typical human would most instinctively associate with that clue, strictly ordered from strongest association (#1) to weakest (#6).
Think of direct everyday pairings, idioms, shared categories, and cultural links—not abstract stretches.
Use ONLY words from VISIBLE UNREVEALED WORDS.
Return compact JSON ONLY:
{"rankings":[{"word":"CLUE","guesses":["W1","W2","W3","W4","W5","W6"]}]}`;

  let result: Record<string, unknown>;
  try {
    result = await askGemini(key, VERIFIER_MODEL, prompt, {
      tier: 'LOW',
      maxOutputTokens: 4096,
      deadline,
      temperature: 0.1,
    });
  } catch (e) {
    const why = String(e);
    if (!/(404|400|429)/.test(why) || fallbackModel === VERIFIER_MODEL) throw e;
    result = await askGemini(key, fallbackModel, prompt, {
      tier: 'LOW',
      maxOutputTokens: 4096,
      deadline,
      temperature: 0.1,
    });
  }

  const rows = Array.isArray(result.rankings) ? result.rankings : [];
  return new Map<string, string[]>(
    rows.map((x: any) => [
      String(x?.word || '').trim().toUpperCase(),
      Array.isArray(x?.guesses)
        ? [...new Set<string>(x.guesses.map((w: unknown) => String(w).trim().toUpperCase()))]
            .filter((w) => available.includes(w))
            .slice(0, 6)
        : [],
    ])
  );
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST required' }, 405);

  const caller = req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || 'unknown';
  const minute = Math.floor(Date.now() / 60000);
  const prior = traffic.get(caller);
  const count = prior?.minute === minute ? prior.count + 1 : 1;
  traffic.set(caller, { minute, count });
  if (count > 30) return json({ error: 'Too many requests. Wait a minute.' }, 429);

  const key = Deno.env.get('GEMINI_API_KEY');
  if (!key) return json({ error: 'Gemini has not been configured' }, 503);

  try {
    const body = await req.text();
    if (body.length > 16000) return json({ error: 'Request too large' }, 413);
    const data = JSON.parse(body);
    const { role, board, revealed, team, clue, previous, difficulty } = data;

    if (role === 'review') {
      if (
        team !== 'red' ||
        !['spymaster', 'guesser'].includes(data.humanRole) ||
        !['red', 'blue'].includes(data.winner) ||
        !Array.isArray(board) || board.length !== 25 || !board.every(validWord) ||
        new Set(board).size !== 25 || !Array.isArray(data.keys) ||
        data.keys.length !== 25 || !data.keys.every(validTeam) ||
        !Array.isArray(revealed) || revealed.length !== 25 ||
        !revealed.every((x: unknown) => typeof x === 'boolean') ||
        !Array.isArray(data.rounds) || data.rounds.length > 22
      ) {
        return json({ error: 'Invalid postgame review' }, 400);
      }
      const filtered = data.rounds.map((r: any) => ({
        round: Number(r.round),
        clue: String(r.clue || '').slice(0, 25),
        n: Number(r.n),
        clueGiver: r.clueGiver === 'human' ? 'human' : 'gemini',
        intended: Array.isArray(r.intended)
          ? r.intended.filter((w: unknown) => validWord(w) && board.includes(w)).slice(0, 9)
          : [],
        originalExplanation: String(r.originalExplanation || '').slice(0, 300),
        guesses: Array.isArray(r.guesses)
          ? r.guesses
              .filter((v: any) => validWord(v.word) && board.includes(v.word))
              .slice(0, 10)
              .map((v: any) => ({ word: v.word, color: data.keys[board.indexOf(v.word)] }))
          : [],
      })).filter((r: any) => Number.isInteger(r.round) && r.round > 0 && r.round <= 60 && validWord(r.clue) && Number.isInteger(r.n) && r.n >= 0 && r.n <= 9);

      if (!filtered.length) return json({ error: 'No complete turns to review' }, 400);

      const coloredBoard = board.map((word: string, i: number) => ({ word, color: data.keys[i], revealed: revealed[i] }));
      const roleInstruction = data.humanRole === 'spymaster'
        ? 'Human gave the clues; intended targets may be inferred, not known.'
        : 'Human guessed; AI targets are recorded where supplied.';
      const brief = filtered.map((r: any) => ({ clue: r.clue, n: r.n, intended: r.intended, guesses: r.guesses }));
      const prompt = `You are a sharp Codenames coach. Write EXACTLY FIVE short, specific sentences reviewing this finished match.
Mention actual clues and board words: which links worked, which trap was tempting, any assassin risk, and one concrete takeaway. ${roleInstruction}
BOARD: ${JSON.stringify(coloredBoard)}
HUMAN ROLE: ${data.humanRole}. WINNER: ${data.winner}.
OUR TURNS: ${JSON.stringify(brief)}
Never invent guesses or words. Keep it direct and under 125 words.
JSON ONLY: {"overview":"Five sentences."}`;

      let result: Record<string, unknown>;
      try {
        result = await askGemini(key, VERIFIER_MODEL, prompt, {
          tier: 'LOW',
          maxOutputTokens: 2048,
          deadline: Date.now() + 14000,
          temperature: 0.2,
        });
      } catch (e) {
        if (!/(404|429)/.test(String(e))) throw e;
        result = await askGemini(key, MODEL, prompt, {
          tier: 'LOW',
          maxOutputTokens: 2048,
          deadline: Date.now() + 14000,
          temperature: 0.2,
        });
      }
      const overview = String(result.overview || '').trim();
      if (!overview) throw Error('Review summary missing');
      return json({ provider: 'gemini', overview: overview.slice(0, 950), rounds: [] });
    }

    if (
      !['spymaster', 'guesser'].includes(role) ||
      !['red', 'blue'].includes(team) ||
      !Array.isArray(board) || board.length !== 25 || !board.every(validWord) ||
      new Set(board).size !== 25 ||
      !Array.isArray(revealed) || revealed.length !== 25 ||
      !revealed.every((x: unknown) => typeof x === 'boolean')
    ) {
      return json({ error: 'Invalid board or role' }, 400);
    }

    const strategy = ['safe', 'balanced', 'aggressive'].includes(data.strategy) ? data.strategy : 'balanced';
    const level = ['easy', 'medium', 'hard'].includes(difficulty) ? difficulty : 'medium';
    const history = Array.isArray(previous)
      ? previous.slice(-14).filter((x: unknown): x is string => typeof x === 'string').map((x) => x.slice(0, 100))
      : [];
    const usedClues = extractUsedClues(history);
    const available = board.filter((_: string, i: number) => !revealed[i]);
    const revealedWords = board.filter((_: string, i: number) => revealed[i]);

    if (role === 'spymaster') {
      const keys = data.keys;
      if (!Array.isArray(keys) || keys.length !== 25 || !keys.every(validTeam)) {
        return json({ error: 'Missing spymaster key' }, 400);
      }
      const enemyTeam = team === 'red' ? 'blue' : 'red';
      const own = available.filter((w) => keys[board.indexOf(w)] === team);
      const enemy = available.filter((w) => keys[board.indexOf(w)] === enemyTeam);
      const neutral = available.filter((w) => keys[board.indexOf(w)] === 'neutral');
      const assassin = available.find((w) => keys[board.indexOf(w)] === 'assassin') || '';
      const lastChance = enemy.length === 1 && own.length > 1;

      if (!own.length) return json({ error: 'No friendly words remaining' }, 400);

      if (own.length === 1) {
        const target = own[0];
        const distractors = available.filter((w) => w !== target);
        const quick = `You are a Codenames Spymaster. You need ONE unmistakable clue for your final friendly word: ${target}.
${CLUE_RULES}
ASSASSIN (INSTANT LOSS): ${assassin || 'none'}
OTHER UNREVEALED WORDS TO AVOID: ${JSON.stringify(distractors)}
REVEALED WORDS (forbidden as clues): ${JSON.stringify(revealedWords)}
ALREADY USED CLUES: ${JSON.stringify([...usedClues])}
Return 2 distinct safe options as JSON ONLY: {"candidates":[{"word":"CLUE","targets":["${target}"],"reason":"short link"}]}`;

        const deadline = Date.now() + 14000;
        const resp = await askWithFallback(key, [MODEL, VERIFIER_MODEL], quick, {
          tier: 'LOW',
          maxOutputTokens: 2048,
          deadline,
          temperature: 0.2,
        });
        const raw = Array.isArray(resp.candidates) ? resp.candidates : [resp];
        const legal = raw.map((c: any) => legalCandidate(c, board, available, own, usedClues)).find(Boolean);
        if (legal) {
          return json({
            ...legal,
            provider: 'gemini',
            verification: { predicted: [target], risks: [], score: 100, note: 'Final-card fast path' },
          });
        }
        return json({ error: 'No legal final-card clue', code: 'CLUE_VALIDATION_FAILED' }, 422);
      }

      const deadline = Date.now() + 32000;
      const candidateTarget = level === 'easy' ? 4 : level === 'medium' ? 5 : 6;
      const quotaLine = lastChance
        ? `CRITICAL ENDGAME: Opponent needs ONLY 1 word to win. You MUST try to connect ALL ${own.length} of YOUR TARGETS (or at least ${Math.min(own.length, 3)}) in your candidates—a 1-word clue loses the game.`
        : own.length >= 3
          ? `Generate ${candidateTarget} DISTINCT candidates targeting DIFFERENT subsets of YOUR TARGETS: at least TWO 3-word clues, THREE 2-word clues, and at most ONE 1-word fallback ONLY if a board is brutal. Strongly prefer crisp 2-word and 3-word bridges.`
          : `Generate ${candidateTarget} DISTINCT candidates: at least THREE different 2-word clues attempting to win this turn, plus 1-2 ultra-clean 1-word backups.`;

      const riskNote = strategy === 'safe'
        ? 'CONSERVATIVE: avoid any clue that strongly overlaps with opponent words or the assassin.'
        : strategy === 'aggressive'
          ? 'AGGRESSIVE: push for ambitious 3-word and 4-word links as long as the assassin is clearly unrelated.'
          : 'BALANCED: aim for clean, intuitive 2-word and 3-word clues where your targets clearly outrank traps.';

      const spyPrompt = `You are a tournament-level Codenames Spymaster for ${team.toUpperCase()}.
${CLUE_RULES}

SCORE: Your team has ${own.length} words left; Opponent has ${enemy.length} words left.
STRATEGY: ${riskNote}

YOUR TARGETS (pick subsets from here): ${JSON.stringify(own)}
OPPONENT WORDS (avoid): ${JSON.stringify(enemy)}
NEUTRAL BYSTANDERS (avoid): ${JSON.stringify(neutral)}
ASSASSIN (INSTANT LOSS - NEVER BAIT): ${assassin || 'none'}
REVEALED WORDS (forbidden as clues): ${JSON.stringify(revealedWords)}
ALREADY USED CLUES: ${JSON.stringify([...usedClues])}

${quotaLine}
Look for clever polysemy, shared domains, famous pairings, idioms, and concrete concepts that link 2-3 of YOUR TARGETS cleanly without lighting up OPPONENT WORDS or the ASSASSIN.
Reject weak/vague umbrella words (like OBJECT, THING, STUFF, LIFE, NATURE, ENERGY).
Return compact JSON ONLY:
{"candidates":[{"word":"CLUE","targets":["T1","T2"],"reason":"brief link"}]}`;

      const spyTier: ThinkTier = level === 'easy' ? 'LOW' : 'MEDIUM';
      const output = await askWithFallback(key, [MODEL, VERIFIER_MODEL], spyPrompt, {
        tier: spyTier,
        maxOutputTokens: 8192,
        deadline,
        temperature: level === 'easy' ? 0.55 : 0.4,
      });

      const normalize = (result: Record<string, unknown>) => {
        const raw = Array.isArray(result.candidates) ? result.candidates : [result];
        const seen = new Set<string>();
        const valid = [];
        for (const item of raw) {
          const parsed = legalCandidate(item, board, available, own, usedClues);
          if (parsed && !seen.has(parsed.word)) {
            seen.add(parsed.word);
            valid.push(parsed);
          }
        }
        return valid.slice(0, candidateTarget);
      };

      let candidates = normalize(output);
      if (!candidates.length && deadline - Date.now() > 4000) {
        const reprompt = `${CLUE_RULES}
YOUR TARGETS: ${JSON.stringify(own)}
FORBIDDEN BOARD WORDS: ${JSON.stringify(board)}
USED CLUES: ${JSON.stringify([...usedClues])}
ASSASSIN: ${assassin || 'none'}
Return 3 NEW legal one-word clues (preferring 2-word links) as JSON ONLY:
{"candidates":[{"word":"CLUE","targets":["T1","T2"],"reason":"brief link"}]}`;
        candidates = normalize(await askWithFallback(key, [MODEL, VERIFIER_MODEL], reprompt, {
          tier: 'LOW',
          maxOutputTokens: 4096,
          deadline,
          temperature: 0.25,
        }));
      }

      if (!candidates.length) {
        return json({ error: 'No legal Gemini clue candidates', code: 'CLUE_VALIDATION_FAILED' }, 422);
      }

      let rankings: Map<string, string[]>;
      try {
        rankings = await verifyClues(key, MODEL, available, candidates, deadline);
      } catch (e) {
        console.warn('Verifier unavailable; using top legal Gemini candidate directly:', String(e));
        const fallbackPick = candidates.find((c) => c.n >= 2) || candidates[0];
        return json({
          word: fallbackPick.word,
          n: fallbackPick.n,
          targets: fallbackPick.targets,
          reason: fallbackPick.reason,
          provider: 'gemini',
          verification: { predicted: fallbackPick.targets, risks: [], score: 0, note: 'Verifier skipped under rate limit' },
        });
      }

      const assessments = candidates.map((c) => {
        const predicted = rankings.get(c.word) || [];
        let safePrefix = 0;
        for (const w of predicted) {
          if (!own.includes(w)) break;
          safePrefix++;
        }
        const assassinIdx = assassin ? predicted.indexOf(assassin) : -1;
        const guardLimit = safePrefix >= own.length ? safePrefix : safePrefix + 1;
        const assassinDanger = assassinIdx >= 0 && assassinIdx < guardLimit;
        const assassinNearby = assassinIdx === guardLimit;

        const advertisedN = Math.min(safePrefix, own.length);
        const advertisedTargets = predicted.slice(0, advertisedN);
        const nextCard = predicted[advertisedN] || '';
        const nextIsEnemy = nextCard ? enemy.includes(nextCard) : false;
        const nextIsNeutral = nextCard ? neutral.includes(nextCard) : false;
        const matchedIntended = c.targets.filter((w) => advertisedTargets.includes(w)).length;

        const enemyRiskPenalty = strategy === 'safe' ? 24 : strategy === 'aggressive' ? 6 : 14;
        const neutralRiskPenalty = strategy === 'safe' ? 8 : 3;
        const multiCardBonus =
          advertisedN >= 4 ? 155 :
          advertisedN === 3 ? 115 :
          advertisedN === 2 ? 65 :
          (own.length >= 3 ? -55 : -15);

        const score =
          advertisedN * 30 +
          multiCardBonus +
          matchedIntended * 8 -
          (nextIsEnemy ? enemyRiskPenalty : 0) -
          (nextIsNeutral ? neutralRiskPenalty : 0) -
          (assassinNearby ? 30 : 0) -
          (assassinDanger ? 500 : 0);

        return {
          ...c,
          advertisedN,
          advertisedTargets,
          predicted,
          safePrefix,
          assassinIdx,
          assassinDanger,
          nextCard,
          risks: nextCard ? [nextCard] : [],
          score,
        };
      });

      const qualified = assessments.filter((a) => a.advertisedN >= 1 && !a.assassinDanger);
      qualified.sort((a, b) => b.score - a.score);
      let best = qualified[0];
      if (level === 'easy' && qualified.length > 1 && Math.random() < 0.4) {
        best = qualified[1];
      }

      if (lastChance && (!best || best.advertisedN < 2)) {
        const hailMary = assessments
          .filter((a) => {
            const window = a.predicted.slice(0, Math.min(own.length, a.predicted.length));
            return !assassin || !window.includes(assassin);
          })
          .map((a) => {
            const window = a.predicted.slice(0, Math.min(own.length, a.predicted.length));
            const hits = window.filter((w) => own.includes(w)).length;
            return { ...a, hmScore: hits * 40 + a.safePrefix * 25 };
          })
          .sort((a, b) => b.hmScore - a.hmScore)[0];
        if (hailMary) {
          const n = Math.min(own.length, Math.max(hailMary.n, hailMary.advertisedN, 2));
          return json({
            word: hailMary.word,
            n,
            targets: hailMary.targets.length >= n ? hailMary.targets.slice(0, n) : hailMary.targets,
            reason: hailMary.reason || 'Endgame comeback push',
            provider: 'gemini',
            verification: {
              predicted: hailMary.predicted,
              risks: hailMary.risks,
              score: hailMary.hmScore,
              alternatives: assessments.slice(0, 3).map((x) => ({ word: x.word, n: x.advertisedN || x.n, score: x.score })),
            },
          });
        }
      }

      if (!best && assessments.length > 0) {
        const assassinList = typeof assassin === 'string'
          ? [assassin]
          : Array.isArray(assassin) ? assassin : [];
        const soft = assessments
          .filter((a) => !a.predicted.slice(0, Math.min(3, a.predicted.length)).some((w) => assassinList.includes(w)))
          .map((a) => {
            const top3 = a.predicted.slice(0, Math.min(3, a.predicted.length));
            const hits = top3.filter((w) => own.includes(w)).length;
            return { ...a, softScore: hits * 45 + a.safePrefix * 30 + (a.score || 0) };
          })
          .sort((a, b) => b.softScore - a.softScore)[0];
        if (soft) {
          const n = Math.max(1, Math.min(own.length, soft.advertisedN || Math.min(soft.n || 1, 2)));
          return json({
            word: soft.word,
            n,
            targets: soft.targets.length >= n ? soft.targets.slice(0, n) : soft.targets,
            reason: soft.reason || 'Best non-assassin Gemini clue',
            provider: 'gemini',
            verification: {
              predicted: soft.predicted,
              risks: soft.risks,
              score: soft.softScore,
              note: 'Relaxed safety fallback (verifier disagreed on #1)',
              alternatives: assessments
                .filter((x) => x.word !== soft.word)
                .slice(0, 3)
                .map((x) => ({ word: x.word, n: x.advertisedN || x.n, score: x.score })),
            },
          });
        }
      }

      if (!best) {
        return json({ error: 'No clue passed the independent safety check', code: 'NO_SAFE_CLUE' }, 422);
      }

      return json({
        word: best.word,
        n: best.advertisedN,
        targets: best.advertisedTargets,
        reason: best.reason,
        provider: 'gemini',
        verification: {
          predicted: best.predicted,
          risks: best.risks,
          score: best.score,
          alternatives: assessments
            .filter((x) => x.word !== best.word)
            .slice(0, 3)
            .map((x) => ({ word: x.word, n: x.advertisedN, score: x.score })),
        },
      });
    }

    if (!clue || !validWord(clue.word) || !Number.isInteger(clue.n) || clue.n < 0 || clue.n > 9) {
      return json({ error: 'Invalid clue' }, 400);
    }

    const ours = Number.isInteger(data.ours) && data.ours > 0 ? data.ours : 9;
    const theirs = Number.isInteger(data.theirs) && data.theirs > 0 ? data.theirs : 9;
    const carryBonus = Number.isInteger(data.carryBonus) && data.carryBonus > 0 ? Math.min(8, data.carryBonus) : 0;
    const priorClues = Array.isArray(data.priorClues)
      ? data.priorClues.slice(0, 4).map((x: any) => ({
          word: String(x?.word || '').slice(0, 24),
          missed: Number(x?.missed) || 1,
        }))
      : [];

    const maxAllowed = clue.n === 0
      ? Math.min(ours, available.length)
      : Math.min(available.length, clue.n + 1 + carryBonus);

    const zeroNote = clue.n === 0
      ? 'Clue number is 0: NONE of your words relate to this clue—use it to avoid traps and guess remaining targets from earlier clues instead.'
      : `Your Spymaster thinks ${clue.n} unrevealed word(s) connect to "${clue.word}". You may also take up to ${1 + carryBonus} bonus guess(es) if you are confident about earlier missed clues.`;

    const urgencyNote = theirs === 1
      ? 'URGENT: Opponent only needs 1 card to win. Keep guessing aggressively (high stopAfter) to try to finish this turn.'
      : 'Stop as soon as your remaining candidates feel like low-confidence guesses.';

    const guessPrompt = `You are a smart Codenames Guesser. You CANNOT see card colors.
CURRENT CLUE: ${clue.word} ${clue.n}
SKILL LEVEL: ${level}
SCORE: Your team needs ${ours} more cards; Opponent needs ${theirs} more cards.
${zeroNote}
${urgencyNote}
UNREVEALED WORDS: ${JSON.stringify(available)}
EARLIER MISSED CLUES FROM YOUR TEAM: ${JSON.stringify(priorClues)}
RECENT GAME LOG (chronological): ${JSON.stringify(history)}

Rank the best candidate board words in exact order you would click them (up to ${Math.min(8, available.length)} words).
Set "stopAfter" to how many guesses you should attempt before voluntarily ending your turn (between 1 and ${maxAllowed}).
Never invent words not in UNREVEALED WORDS.
Return compact JSON ONLY: {"guesses":["WORD1","WORD2"],"stopAfter":2,"reason":"brief reasoning"}`;

    const guessOutput = await askWithFallback(key, [MODEL, VERIFIER_MODEL], guessPrompt, {
      tier: level === 'hard' ? 'MEDIUM' : 'LOW',
      maxOutputTokens: 4096,
      deadline: Date.now() + 18000,
      temperature: level === 'easy' ? 0.5 : 0.2,
    });

    const guesses = Array.isArray(guessOutput.guesses)
      ? guessOutput.guesses.map((w: unknown) => String(w).trim().toUpperCase())
      : [];
    const clean = [...new Set(guesses)].filter((w) => available.includes(w));
    if (!clean.length) return json({ error: 'Gemini returned no legal guesses' }, 422);

    const defaultStop = clue.n === 0 ? Math.min(2, clean.length) : clue.n;
    const rawStop = Number(guessOutput.stopAfter);
    const stopAfter = Math.max(
      1,
      Math.min(maxAllowed, clean.length, Number.isFinite(rawStop) && rawStop > 0 ? Math.round(rawStop) : defaultStop)
    );

    return json({
      guesses: clean,
      stopAfter,
      reason: String(guessOutput.reason || '').slice(0, 350),
      provider: 'gemini',
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'AI unavailable';
    return json(
      { error: message, code: message.includes('(429)') ? 'GEMINI_RATE_LIMIT' : 'GEMINI_UNAVAILABLE' },
      message.includes('(429)') ? 429 : 503
    );
  }
});
