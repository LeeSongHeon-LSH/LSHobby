// TOEIC Service List 1.2 단어를 en_words에 덧붙인다 (2026-12-08) — 이미 있는 norm은 건너뛴다
// 실행: node --env-file=.env scripts/import-en-tsl.mjs
//
// seed-en-words.mjs는 빈 테이블에만 넣는다. 이 스크립트는 기존 단어·학습 기록을 건드리지 않고
// 없는 단어만 넣으므로 재실행해도 안전하다. 예문은 매일 도는 백필 타이머가 채운다.
// 새 DB라면 **seed-en-words.mjs를 먼저** — 이것부터 돌리면 표가 비지 않아 시드 300단어가 건너뛰어진다.
// 데이터 출처·라이선스(CC BY-SA 4.0)는 supabase/seed/TSL-LICENSE.md
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

const rows = JSON.parse(readFileSync(new URL("../supabase/seed/en_tsl_words.json", import.meta.url)));

// PostgREST max_rows(1000)에 잘리지 않게 페이지로 끝까지 읽는다 (words.ts listWords와 같은 모양)
const existing = new Set();
for (let from = 0; ; from += 1000) {
  const { data, error } = await supabase.from("en_words").select("norm").order("id").range(from, from + 999);
  if (error) throw error;
  data.forEach((d) => existing.add(d.norm));
  if (data.length < 1000) break;
}

const fresh = rows.filter((r) => !existing.has(r.norm));
for (let i = 0; i < fresh.length; i += 500) {
  const { error } = await supabase.from("en_words").insert(fresh.slice(i, i + 500));
  if (error) throw error;
}
console.log(`TSL ${rows.length}단어 중 새로 넣음 ${fresh.length}, 이미 있음 ${rows.length - fresh.length}`);
