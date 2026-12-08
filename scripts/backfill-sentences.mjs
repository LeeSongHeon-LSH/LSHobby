// 예문 백필 배치 — Tatoeba 원문 우선, 부족분만 Gemini 번역·생성 (결정: grill 세션 2026-08-21)
// 실행: node --env-file=.env scripts/backfill-sentences.mjs [es|en] [--budget N] [--limit N]
//
// 정책:
// - 예문 0개인 단어만 처리 (재실행 안전 — 완료 단어는 건너뜀)
// - Tatoeba 수집(단어당 최대 3개, 표층형 정확 일치·70자 이하 — src/modules/language/tatoeba.ts와 동일 필터)
//   · es: 한국어 번역 우선, 부족하면 영어 번역 보충 (기존 transLangs와 동일)
//   · en: 한국어 번역 우선, 부족하면 번역 없는 원문도 수용 (ko_text는 Gemini가 번역)
// - ko_text 없는 예문만 Gemini 번역, Tatoeba에 아예 없는 단어만 Gemini 예문 생성
// - 무료 한도가 짜서(실측 일 ~20회) 호출을 묶는다: 번역은 16단어 1호출, 생성은 8단어 1호출
// - 429는 1분 대기 후 1회 재시도로 분당/일일 한도를 구분, 일일 한도면 중단 후 다음 날 재개
// - 5xx·연결 실패는 30초 간격 2회 재시도 후 Gemini만 끈다 — Tatoeba 원문으로 되는 단어는 계속 채운다
// - 남은 일이 있는데 하나도 처리 못 한 실행은 exit 2 — 타이머 실패 알림이 "멈춤"을 잡게
// - 성공(예문 1개 이상 확보)한 단어만 *_sentence_fetch에 마킹 → 퀴즈 lazy 경로는 캐시 히트
import { createClient } from "@supabase/supabase-js";

const MAX_SENTENCES = 3;
const MAX_LEN = 70;
const MODEL = "gemini-3.6-flash"; // 2.5는 신규 사용자에게 404 — 신규 키로 확인된 모델
const GEMINI_INTERVAL_MS = 13000;
const TATOEBA_INTERVAL_MS = 700;
const GROUP = 16; // 그룹당 Gemini 호출 최대 2회 (번역 1 + 생성 1~2)
const GEN_CHUNK = 8;

const LANGS = {
  es: {
    label: "스페인어",
    wordTable: "es_words",
    sentenceTable: "es_sentences",
    fetchTable: "es_sentence_fetch",
    tatoebaLang: "spa",
    passes: [{ trans: "kor" }, { trans: "eng" }],
    langName: "Spanish",
  },
  en: {
    label: "영어",
    wordTable: "en_words",
    sentenceTable: "en_sentences",
    fetchTable: "en_sentence_fetch",
    tatoebaLang: "eng",
    passes: [{ trans: "kor" }, { raw: true }],
    langName: "English",
  },
};

const args = process.argv.slice(2);
const langFilter = args.find((a) => !a.startsWith("--"));
const budgetArg = args.indexOf("--budget");
const BUDGET = budgetArg >= 0 ? Number(args[budgetArg + 1]) : 230;
// 한 실행에서 언어당 다루는 단어 수 상한 (2026-12-08, TSL로 en 대상 ~1,300) — Tatoeba·Gemini 장애일엔
// 429로 일찍 끝나지 않고 대상 전체를 돈다. 단어당 Tatoeba 2패스 × 타임아웃 5초라 200이면 언어당 ~35분,
// 두 언어여도 유닛의 TimeoutStartSec=2h 안에 든다
const limitArg = args.indexOf("--limit");
const LIMIT = limitArg >= 0 ? Number(args[limitArg + 1]) : 200;
if (langFilter && !LANGS[langFilter]) {
  console.error(`알 수 없는 언어: ${langFilter} (es | en)`);
  process.exit(1);
}
if (!Number.isFinite(BUDGET) || BUDGET <= 0) {
  console.error("--budget 값이 올바르지 않습니다");
  process.exit(1);
}
if (!Number.isInteger(LIMIT) || LIMIT <= 0) {
  console.error("--limit 값이 올바르지 않습니다");
  process.exit(1);
}
if (!process.env.GEMINI_API_KEY) {
  console.error("GEMINI_API_KEY가 없습니다 — .env에 추가하세요 (https://aistudio.google.com/apikey)");
  process.exit(1);
}

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// PostgREST는 한 응답을 max_rows(1000, supabase/config.toml)로 자른다 — 잘린 줄 모르면
// "예문 있음" 집합에 구멍이 나 이미 채운 단어를 다시 대상으로 잡는다. 유일 키가 없고
// plain insert라 같은 문장이 매 실행 중복 적재되고 Gemini·Tatoeba 예산도 다시 탄다
const PAGE = 1000;
async function selectAll(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...data);
    if (data.length < PAGE) return out;
  }
}
const wordPattern = (word) => {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 경계는 유니코드 글자·숫자 — tatoeba.ts·display.ts와 같은 식이어야 한다.
  // ASCII \w면 "Compré estaño"가 esta의 예문으로 뽑히는데 퀴즈는 거기서 빈칸을 못 뚫는다
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
};

// ---------- Tatoeba (tatoeba.ts 이식 + raw 패스 추가) ----------
/** complete = 물어보려던 만큼 실제로 답을 받았는지 — 타임아웃·비2xx가 한 번이라도 있으면 false.
 *  없으면 Tatoeba 장애 중에 그 단어가 Gemini 생성문 + 마커로 굳는다 (src/modules/language/tatoeba.ts #94와 같은 구분) */
async function fetchTatoeba(word, cfg) {
  const found = [];
  let complete = true;
  for (const pass of cfg.passes) {
    if (found.length >= MAX_SENTENCES) break;
    const params = new URLSearchParams({
      from: cfg.tatoebaLang,
      query: word,
      sort: "words",
      limit: "10",
    });
    if (pass.trans) {
      params.set("to", pass.trans);
      params.set("trans_filter", "limit");
      params.set("trans_to", pass.trans);
    }
    try {
      const res = await fetch(`https://tatoeba.org/en/api_v0/search?${params}`, {
        headers: { "User-Agent": "LSHobby (personal study app)" },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        complete = false;
        continue;
      }
      const data = await res.json();
      const pattern = wordPattern(word);
      for (const r of data.results ?? []) {
        const text = r.text ?? "";
        if (text.length > MAX_LEN || !pattern.test(text)) continue;
        if (found.some((f) => f.text === text)) continue;
        let trans = null;
        outer: for (const group of r.translations ?? []) {
          for (const tr of group) {
            if (tr.lang === pass.trans) {
              trans = tr.text ?? null;
              break outer;
            }
          }
        }
        found.push({
          text,
          ko_text: pass.trans === "kor" ? trans : null,
          en_text: pass.trans === "eng" ? trans : null,
          source_url: r.id ? `https://tatoeba.org/en/sentences/show/${r.id}` : null,
        });
        if (found.length >= MAX_SENTENCES) break;
      }
    } catch {
      complete = false;
      continue;
    }
    await sleep(TATOEBA_INTERVAL_MS);
  }
  return { drafts: found, complete };
}

// ---------- Gemini (무료 등급, REST 직접 호출) ----------
let geminiCalls = 0;
let budgetExhausted = false; // 429/예산 소진 — 오늘은 더 못 부른다, 배치 전체 중단
let geminiDown = false; // 5xx·연결 실패 — Gemini만 끈다, Tatoeba 경로는 계속

async function gemini(prompt) {
  if (budgetExhausted || geminiDown) return null;
  if (geminiCalls >= BUDGET) {
    budgetExhausted = true;
    return null;
  }
  if (geminiCalls > 0) await sleep(GEMINI_INTERVAL_MS);
  geminiCalls++;
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.4 },
          }),
          signal: AbortSignal.timeout(120000),
        },
      );
    } catch (e) {
      // 전송 계층 실패(ETIMEDOUT·ENETUNREACH 등)는 상태 코드가 없어 아래 5xx 분기에 닿지 못한다
      // — 잡지 않으면 프로세스가 죽고 그 그룹이 Tatoeba에서 모아둔 예문까지 저장 전에 날아간다
      if (attempt < 2) {
        await sleep(30000);
        continue;
      }
      geminiDown = true;
      console.log(
        `\nGemini 연결 실패(${e.cause?.code ?? e.message}) 지속 — 이후 Gemini는 건너뛰고 Tatoeba 원문만으로 계속합니다.`,
      );
      return null;
    }
    if (res.status === 429 && attempt < 1) {
      console.log("  … 429 — 분당 한도일 수 있어 65초 대기 후 재시도");
      await sleep(65000);
      continue;
    }
    if (res.status >= 500 && attempt < 2) {
      await sleep(30000); // 일시 과부하(503 등) — 30초 후 재시도
      continue;
    }
    break;
  }
  if (res.status === 429) {
    budgetExhausted = true;
    console.log("\nGemini 일일 한도 도달(429 지속) — 여기서 중단, 내일 재실행하면 이어서 진행됩니다.");
    return null;
  }
  if (res.status >= 500) {
    geminiDown = true;
    console.log(
      `\nGemini 서버 오류(${res.status}) 지속 — 이후 Gemini는 건너뛰고 Tatoeba 원문만으로 계속합니다.`,
    );
    return null;
  }
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 여러 단어의 예문을 한 호출로 번역 — items: [{word, text}], 실패 시 null */
async function translateBatch(cfg, items) {
  const prompt = [
    `Translate the following ${cfg.langName} sentences into natural Korean.`,
    `Each line is "<n>. (<study word>) <sentence>" — the sentence is a study example for that word.`,
    `Return ONLY a JSON array of strings: the Korean translation of each sentence, same order, same length (${items.length}).`,
    ...items.map((x, i) => `${i + 1}. (${x.word}) ${x.text}`),
  ].join("\n");
  const out = await gemini(prompt);
  if (!Array.isArray(out) || out.length !== items.length) return null;
  return out.map((s) => (typeof s === "string" ? s.trim() : null));
}

/** 여러 단어의 예문을 한 호출로 생성 — words: [{word, meaning}], 반환: word → drafts */
async function generateBatch(cfg, words) {
  const prompt = [
    `For each ${cfg.langName} word below, write ${MAX_SENTENCES} simple example sentences for a beginner-intermediate learner.`,
    `Rules: each sentence must contain the exact surface form of its word (no conjugation/inflection of it), be at most 60 characters, and be natural everyday ${cfg.langName}.`,
    `Return ONLY a JSON array, one item per word in order: {"word": "<word>", "sentences": [{"text": "<${cfg.langName} sentence>", "ko": "<natural Korean translation>"}]}`,
    ...words.map((w, i) => `${i + 1}. ${w.word} — Korean meaning: ${w.meaning}`),
  ].join("\n");
  const out = await gemini(prompt);
  const map = new Map();
  if (!Array.isArray(out)) return map;
  for (const w of words) {
    const item = out.find((o) => o && o.word === w.word);
    if (!item || !Array.isArray(item.sentences)) continue;
    const pattern = wordPattern(w.word);
    const drafts = item.sentences
      .filter(
        (s) =>
          s &&
          typeof s.text === "string" &&
          typeof s.ko === "string" &&
          s.text.length <= MAX_LEN &&
          pattern.test(s.text),
      )
      .slice(0, MAX_SENTENCES)
      .map((s) => ({
        text: s.text.trim(),
        ko_text: s.ko.trim(),
        en_text: null,
        source_url: `llm:${MODEL}`,
      }));
    if (drafts.length > 0) map.set(w.word, drafts);
  }
  return map;
}

// ---------- 백필 본체 ----------
// 할 일이 있었는데 하나도 못 했으면 0이 아닌 코드로 끝낸다 — 타이머(lshobby-backfill)에서 429·장애를
// 0으로 넘기면 알림도 성공 도장도 "잘 돈다"가 되어 백필이 몇 달씩 멈춰도 모른다
const total = { pending: 0, progress: 0 };
async function backfillLang(code) {
  const cfg = LANGS[code];
  console.log(`\n=== ${cfg.label} (${code}) ===`);

  // 0. 기존 예문 중 ko_text 없는 것 번역 (es에 eng 보충분 등)
  const untranslated = await selectAll(() =>
    supabase.from(cfg.sentenceTable).select("id, word_id, text").is("ko_text", null).order("id"),
  );
  let translatedExisting = 0;
  // 아래 생성 경로와 같이 GROUP 단위로 나눠 부른다 — translateBatch는 응답 길이가
  // 요청과 다르면 통째로 버리므로(out.length !== items.length), 수백 줄을 한 번에 보내면
  // 거의 매번 버려져 하루 ~20회뿐인 무료 호출을 헛되이 태운다
  for (let i = 0; i < untranslated.length; i += GROUP) {
    if (budgetExhausted) break;
    const chunk = untranslated.slice(i, i + GROUP);
    const kos = await translateBatch(
      cfg,
      chunk.map((r) => ({ word: "(unknown)", text: r.text })),
    );
    if (!kos) continue;
    for (let j = 0; j < chunk.length; j++) {
      if (!kos[j]) continue;
      const { error } = await supabase
        .from(cfg.sentenceTable)
        .update({ ko_text: kos[j] })
        .eq("id", chunk[j].id);
      if (error) throw error;
      translatedExisting++;
    }
  }

  // 1. 예문 0개인 단어 목록
  const words = await selectAll(() =>
    supabase.from(cfg.wordTable).select("id, word, meaning").order("id"),
  );
  // id(PK) 순으로 페이지를 넘긴다 — word_id는 단어당 최대 3행이라 경계가 흔들린다
  const haveRows = await selectAll(() =>
    supabase.from(cfg.sentenceTable).select("word_id").order("id"),
  );
  const have = new Set(haveRows.map((r) => r.word_id));
  const missing = words.filter((w) => !have.has(w.id));
  const targets = missing.slice(0, LIMIT);
  console.log(
    `대상: ${targets.length}단어 (예문 없음 ${missing.length} 중 상한 ${LIMIT}, 전체 ${words.length}, 예문 보유 ${have.size})`,
  );

  const stat = { tatoeba: 0, generated: 0, failed: 0, unreached: 0, done: 0 };
  for (let g = 0; g < targets.length; g += GROUP) {
    if (budgetExhausted) break;
    const group = targets.slice(g, g + GROUP);

    // 1a. 그룹 전체 Tatoeba 수집 — 못 물어본 단어는 이번 실행에서 빼고(생성·마킹 없음) 다음에 다시
    const fetched = [];
    for (const w of group) {
      const { drafts, complete } = await fetchTatoeba(w.word, cfg);
      if (!complete && drafts.length < MAX_SENTENCES) {
        stat.unreached++;
        console.log(`  … ${w.word} — Tatoeba 미응답, 다음 실행에서 재시도`);
        continue;
      }
      fetched.push({ w, drafts });
    }

    // 1b. ko_text 없는 문장 전부 모아 한 호출로 번역
    const needT = [];
    for (const f of fetched) for (const d of f.drafts) if (!d.ko_text) needT.push({ f, d });
    if (needT.length > 0) {
      const kos = await translateBatch(
        cfg,
        needT.map((x) => ({ word: x.f.w.word, text: x.d.text })),
      );
      if (kos) needT.forEach((x, i) => {
        if (kos[i]) x.d.ko_text = kos[i];
      });
    }
    for (const f of fetched) f.drafts = f.drafts.filter((d) => d.ko_text || d.en_text);

    // 1c. 예문 확보 못한 단어들만 모아 생성 (8단어씩 한 호출)
    const empty = fetched.filter((f) => f.drafts.length === 0);
    for (let c = 0; c < empty.length; c += GEN_CHUNK) {
      if (budgetExhausted) break;
      const chunk = empty.slice(c, c + GEN_CHUNK);
      const gen = await generateBatch(cfg, chunk.map((f) => f.w));
      for (const f of chunk) {
        const drafts = gen.get(f.w.word);
        if (drafts) {
          f.drafts = drafts;
          f.generated = true;
        }
      }
    }

    // 1d. 단어별 저장 + 마킹
    for (const f of fetched) {
      if (f.drafts.length === 0) {
        if (!budgetExhausted && !geminiDown) {
          stat.failed++;
          console.log(`  ✗ ${f.w.word} — 예문 확보 실패`);
        }
        continue; // fetch 마킹 안 함 → 다음 실행에서 재시도
      }
      const rows = f.drafts.map((d) => ({ word_id: f.w.id, ...d }));
      const { error: iErr } = await supabase.from(cfg.sentenceTable).insert(rows);
      if (iErr) throw iErr;
      const { error: fErr } = await supabase
        .from(cfg.fetchTable)
        .upsert({ word_id: f.w.id }, { onConflict: "word_id" });
      if (fErr) throw fErr;
      stat[f.generated ? "generated" : "tatoeba"]++;
      stat.done++;
      console.log(`  ✓ ${f.w.word} — ${rows.length}개 (${f.generated ? "llm" : "tatoeba"})`);
    }
  }

  total.pending += untranslated.length + targets.length;
  total.progress += translatedExisting + stat.done;
  console.log(
    `${cfg.label} 완료: tatoeba ${stat.tatoeba} · 생성 ${stat.generated} · 실패 ${stat.failed} · Tatoeba 미응답 ${stat.unreached} · 잔여 ${targets.length - stat.done - stat.failed}` +
      (translatedExisting ? ` · 기존 예문 번역 ${translatedExisting}` : ""),
  );
}

for (const code of langFilter ? [langFilter] : Object.keys(LANGS)) {
  await backfillLang(code);
  if (budgetExhausted) break;
}
console.log(`\nGemini 호출 ${geminiCalls}/${BUDGET}회 사용.`);
if (budgetExhausted) console.log("한도로 중단됨 — 내일 같은 명령으로 재실행하면 이어서 진행됩니다.");
else if (geminiDown)
  console.log("Gemini 장애로 번역·생성이 필요한 단어는 건너뛰었습니다 — 재실행하면 그 단어부터 이어서 진행됩니다.");
if (total.pending > 0 && total.progress === 0) {
  console.error(`진척 없음: 남은 ${total.pending}건 중 하나도 처리하지 못했습니다 (사유는 위 로그).`);
  process.exit(2);
}
