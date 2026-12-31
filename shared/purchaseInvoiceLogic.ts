// 주류 입고 거래명세서: 검산 규칙과 품목 매칭 (서버·화면 공용, DB/네트워크 접근 없음)

export type InvoiceLine = {
  rawName: string;
  volumeMl: number; // 0 = 모름
  quantity: number;
  quantityText?: string; // 명세서에 인쇄된 수량 그대로 (예: "2.0", "0.2")
  unitPrice: number; // 공급가 기준 단가
  supplyAmount: number;
  vatAmount: number;
  lineTotal: number;
};

export type InvoiceDraft = {
  supplierName: string;
  invoiceDate: string; // YYYY-MM-DD, 모르면 ""
  invoiceNo: string;
  lines: InvoiceLine[];
  supplyTotal: number;
  vatTotal: number;
  grandTotal: number;
};

export type MatchCandidate = { id: number; name: string; score: number };

const won = (n: number) => `${Math.round(n).toLocaleString("ko-KR")}원`;

/** 이름에서 용량(ml)을 뽑는다. 700ml / 0.7L / 1L / 750 ml / 1000cc 등. 없으면 0. */
export function extractVolumeMl(text: string): number {
  const s = String(text || "").toLowerCase().replace(/\s+/g, "");
  const ml = s.match(/(\d{2,4})(?:ml|cc|㎖)/);
  if (ml) return Number(ml[1]);
  const l = s.match(/(\d+(?:\.\d+)?)(?:l|ℓ|리터)(?![a-z])/);
  if (l) return Math.round(Number(l[1]) * 1000);
  return 0;
}

/** 비교용 이름: 소문자, 용량 표기·공백·기호 제거 */
export function normalizeName(text: string): string {
  return String(text || "")
    .toLowerCase()
    // 숙성 연수 표기 통일: 12년 / 12년산 / 12yo / 12 years → 12y
    .replace(/(\d+)\s*(년산|년|yo|years?)/g, "$1y")
    .replace(/\d{2,4}\s*(ml|cc|㎖)/g, "")
    .replace(/\d+(\.\d+)?\s*(l|ℓ|리터)(?![a-z])/g, "")
    .replace(/[()\[\]{}·・.,_\-/\\'"`~!@#$%^&*+=|:;<>?]/g, "")
    .replace(/\s+/g, "")
    .replace(/생맥(?!주)/g, "생맥주")
    // 외래어 표기 차이 통일: 글렌/글랜, 맥켈란/맥캘란
    .replace(/[렌랜]/g, "랜")
    .replace(/[켈캘]/g, "캘");
}

function bigrams(s: string): string[] {
  if (s.length < 2) return s ? [s] : [];
  const out: string[] = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

/** 0~1 유사도 (Dice 계수) */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.length || !B.length) return 0;
  const map = new Map<string, number>();
  for (const g of A) map.set(g, (map.get(g) || 0) + 1);
  let hit = 0;
  for (const g of B) {
    const c = map.get(g) || 0;
    if (c > 0) {
      hit++;
      map.set(g, c - 1);
    }
  }
  return (2 * hit) / (A.length + B.length);
}

function isNonAlcohol(text: string): boolean {
  return /논알콜|논알코올|무알콜|무알코올|0\.0/.test(String(text || "").toLowerCase().replace(/\s+/g, ""));
}

/** 한쪽 이름이 다른 쪽 안에 들어 있으면(예: "한맥" ⊂ "한맥생맥주") 0.6~1 점수 */
function containment(a: string, b: string): number {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 2 || !long.includes(short)) return 0;
  return 0.6 + 0.4 * (short.length / long.length);
}

/** 이름을 "구분 이름(core)"과 "연수 표기(years)"로 나눈다. 예: 글랜피딕12y → core 글랜피딕, years [12y] */
function splitCoreAndYears(norm: string): { core: string; years: string[] } {
  const years = norm.match(/\d+y/g) ?? [];
  return { core: norm.replace(/\d+y/g, ""), years };
}

/**
 * 명세서 품명 → 우리 품목 후보(점수 높은 순, 최대 3개).
 * 1) 구분 이름(core) 전체를 비교한다. "글렌"처럼 여러 품목에 공통인 앞부분만 같으면 후보가 되지 않는다
 *    (글렌피딕 ≠ 글렌리벳).
 * 2) 연수가 양쪽에 있는데 다르면 제외한다(12년 ≠ 15년).
 * 3) 용량이 양쪽에 있는데 다르면 제외한다(500ml ≠ 700ml). 논알콜과 일반 맥주도 섞지 않는다.
 */
export function matchCandidates(
  rawName: string,
  volumeMl: number,
  items: { id: number; name: string }[],
): MatchCandidate[] {
  const raw = splitCoreAndYears(normalizeName(rawName));
  const rawVol = volumeMl || extractVolumeMl(rawName);
  const scored: MatchCandidate[] = [];
  for (const it of items) {
    const itVol = extractVolumeMl(it.name);
    if (rawVol && itVol && rawVol !== itVol) continue;
    if (isNonAlcohol(rawName) !== isNonAlcohol(it.name)) continue;
    const cand = splitCoreAndYears(normalizeName(it.name));
    if (raw.years.length && cand.years.length && !raw.years.some((y) => cand.years.includes(y))) continue;
    let s = Math.max(similarity(raw.core, cand.core), containment(raw.core, cand.core));
    // 한쪽에만 연수가 적혀 있으면 확신이 조금 낮다
    if (raw.years.length !== cand.years.length && (raw.years.length === 0 || cand.years.length === 0)) s *= 0.95;
    if (s >= 0.55) scored.push({ id: it.id, name: it.name, score: Math.round(s * 1000) / 1000 });
  }
  scored.sort((x, y) => y.score - x.score);
  return scored.slice(0, 3);
}

/** 자동 선택은 1등이 0.7 이상이고 2등과 0.1 이상 차이날 때만. 아니면 점장이 추천 후보 중에서 고른다. */
export function pickAutoMatch(cands: MatchCandidate[]): MatchCandidate | null {
  if (!cands.length) return null;
  const [first, second] = cands;
  if (first.score < 0.7) return null;
  if (second && first.score - second.score < 0.1) return null;
  return first;
}

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** 검산: 사람이 확인해야 할 점을 한국어 문장으로 돌려준다. 비어 있으면 이상 없음. */
export function validateInvoice(d: InvoiceDraft, todayYmd: string): string[] {
  const w: string[] = [];
  if (!d.lines.length) w.push("읽은 품목이 없습니다. 사진을 다시 찍어주세요.");

  if (!isRealDate(d.invoiceDate)) {
    w.push("거래일을 읽지 못했거나 날짜 형식이 맞지 않습니다. 거래일을 직접 입력해주세요.");
  } else {
    const diff = (Date.parse(`${todayYmd}T00:00:00Z`) - Date.parse(`${d.invoiceDate}T00:00:00Z`)) / 86400000;
    if (diff < -1) w.push(`거래일(${d.invoiceDate})이 오늘보다 뒤 날짜입니다. 확인해주세요.`);
    else if (diff > 60) w.push(`거래일(${d.invoiceDate})이 60일보다 오래됐습니다. 확인해주세요.`);
  }

  d.lines.forEach((l, i) => {
    const n = i + 1;
    if (!(l.quantity > 0)) w.push(`${n}번째 줄(${l.rawName || "이름 없음"}): 수량을 확인해주세요.`);
    if (l.unitPrice > 0 && l.quantity > 0 && Math.abs(l.quantity * l.unitPrice - l.supplyAmount) > 1) {
      w.push(`${n}번째 줄(${l.rawName}): 수량 ${l.quantity} × 단가 ${won(l.unitPrice)} = ${won(l.quantity * l.unitPrice)}인데 공급가액은 ${won(l.supplyAmount)}입니다.`);
    }
    if (l.vatAmount > 0 && Math.abs(l.supplyAmount + l.vatAmount - l.lineTotal) > 1 && l.lineTotal > 0) {
      w.push(`${n}번째 줄(${l.rawName}): 공급가액 + 부가세가 줄 합계와 다릅니다.`);
    }
  });

  const sumSupply = d.lines.reduce((a, l) => a + l.supplyAmount, 0);
  if (d.supplyTotal > 0 && Math.abs(sumSupply - d.supplyTotal) > 1) {
    w.push(`품목 공급가 합계 ${won(sumSupply)}와 명세서 공급가액 합계 ${won(d.supplyTotal)}가 다릅니다. 읽지 못한 줄이나 다음 장이 있을 수 있습니다.`);
  }
  if (d.supplyTotal > 0 && d.grandTotal > 0 && Math.abs(d.supplyTotal + d.vatTotal - d.grandTotal) > 1) {
    w.push(`공급가액 ${won(d.supplyTotal)} + 부가세 ${won(d.vatTotal)} = ${won(d.supplyTotal + d.vatTotal)}인데 합계금액은 ${won(d.grandTotal)}입니다.`);
  }
  if (d.grandTotal <= 0) w.push("합계금액을 읽지 못했습니다. 마지막 장까지 찍었는지 확인해주세요.");
  return w;
}

// ---- 맥주 박스 수량 변환 ----
// 명세서 수량은 박스 기준: "2.0" = 2박스, 소수점 아래 숫자는 낱병 수("0.2" = 2병). 재고는 병 단위.
// 박스당 병 수: 카프리 30, 호가든·기네스·하이네켄·카스 24 (사장님 확인). 그 외 품목은 변환하지 않는다.
const BEER_BOX_SIZES: { test: RegExp; size: number }[] = [
  { test: /카프리/, size: 30 },
  { test: /호가든|기네스|하이네켄|카스/, size: 24 },
];

export function boxSizeFor(itemName: string): number {
  if (isNonAlcohol(itemName)) return 0;
  for (const b of BEER_BOX_SIZES) if (b.test.test(String(itemName || ""))) return b.size;
  return 0;
}

export function convertQuantity(
  quantityText: string | undefined,
  fallbackQty: number,
  itemName: string,
): { quantity: number; note: string; check: boolean } {
  const size = boxSizeFor(itemName);
  if (!size) return { quantity: fallbackQty, note: "", check: false };
  const t = String(quantityText ?? fallbackQty).trim().replace(/,/g, "");
  const m = t.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return { quantity: fallbackQty, note: `수량 "${t}"를 박스 표기로 해석하지 못했습니다. 병 수를 직접 입력해주세요.`, check: true };
  const boxes = Number(m[1]);
  const frac = m[2];
  const bottles = frac === undefined ? 0 : Number(frac);
  const total = boxes * size + bottles;
  const note = `명세서 ${t} → ${boxes}박스 × ${size}병${bottles ? ` + ${bottles}병` : ""} = ${total}병`;
  const check = frac !== undefined && (frac.length > 1 || bottles >= size);
  return { quantity: total, note, check };
}
