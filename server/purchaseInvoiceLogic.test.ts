import { describe, it, expect } from "vitest";
import {
  extractVolumeMl,
  normalizeName,
  matchCandidates,
  pickAutoMatch,
  validateInvoice,
  convertQuantity,
  type InvoiceDraft,
} from "../shared/purchaseInvoiceLogic";

const items = [
  { id: 1, name: "글렌피딕 12년 (700ml)" },
  { id: 2, name: "글렌피딕 12년 (500ml)" },
  { id: 3, name: "발렌타인 17년" },
  { id: 4, name: "카스 맥주" },
];

describe("용량 추출", () => {
  it("여러 표기를 ml로 바꾼다", () => {
    expect(extractVolumeMl("글렌피딕 12년 700ml")).toBe(700);
    expect(extractVolumeMl("진 0.75L")).toBe(750);
    expect(extractVolumeMl("버번 1L")).toBe(1000);
    expect(extractVolumeMl("발렌타인 17년")).toBe(0);
  });
  it("비교용 이름에서 용량·기호를 뺀다", () => {
    expect(normalizeName("글렌피딕 12년 (700ml)")).toBe("글랜피딕12y");
  });
});

describe("품목 매칭", () => {
  it("용량이 다르면 같은 이름이라도 섞지 않는다", () => {
    const c = matchCandidates("글렌피딕 12년", 700, items);
    expect(c.map((x) => x.id)).toEqual([1]);
    expect(pickAutoMatch(c)?.id).toBe(1);
  });
  it("용량을 모르면 후보가 2개라 자동 선택하지 않는다", () => {
    const c = matchCandidates("글렌피딕 12년", 0, items);
    expect(c.length).toBe(2);
    expect(pickAutoMatch(c)).toBeNull();
  });
  it("전혀 다른 이름은 후보가 없다", () => {
    expect(matchCandidates("토닉워터", 0, items)).toEqual([]);
  });
});

const ok: InvoiceDraft = {
  supplierName: "가상주류상사",
  invoiceDate: "2026-12-28",
  invoiceNo: "A-1001",
  lines: [
    { rawName: "A", volumeMl: 700, quantity: 6, unitPrice: 68000, supplyAmount: 408000, vatAmount: 0, lineTotal: 0 },
    { rawName: "B", volumeMl: 700, quantity: 12, unitPrice: 31000, supplyAmount: 372000, vatAmount: 0, lineTotal: 0 },
  ],
  supplyTotal: 780000,
  vatTotal: 78000,
  grandTotal: 858000,
};

describe("맥주 이름 맞추기 (실제 품목 이름 기준)", () => {
  const beer = [
    { id: 10, name: "한맥 (생맥주)" },
    { id: 11, name: "한맥 생맥주" },
    { id: 12, name: "켈리(생맥주)" },
    { id: 13, name: "켈리" },
    { id: 14, name: "버드와이저(생맥주)" },
    { id: 15, name: "카스 논알콜맥주" },
    { id: 16, name: "하이네켄" },
  ];
  it("'생맥'처럼 줄여 적어도 생맥주로 맞춘다", () => {
    expect(pickAutoMatch(matchCandidates("켈리 생맥 20L", 20000, beer))?.id).toBe(12);
  });
  it("브랜드만 적혀 있으면 후보를 보여주되, 같은 이름이 둘이면 자동 선택하지 않는다", () => {
    const c = matchCandidates("한맥 20L", 20000, beer);
    expect(c.map((x) => x.id).sort()).toEqual([10, 11]);
    expect(pickAutoMatch(c)).toBeNull();
  });
  it("논알콜 맥주와 일반 맥주를 섞지 않는다", () => {
    expect(matchCandidates("카스 생맥주 20L", 20000, beer).some((x) => x.id === 15)).toBe(false);
    expect(matchCandidates("카스 논알콜", 0, beer).map((x) => x.id)).toEqual([15]);
  });
  it("브랜드가 다르면 자동 선택하지 않는다", () => {
    expect(pickAutoMatch(matchCandidates("카스 생맥주 20L", 20000, beer))).toBeNull();
  });
});

describe("위스키 이름 맞추기 (실제 품목 표기: 글랜피딕 12y)", () => {
  const w = [
    { id: 9, name: "글랜피딕 12y (500ml)" },
    { id: 11, name: "글랜피딕 12y (700ml)" },
    { id: 12, name: "글랜피딕 15y (700ml)" },
    { id: 15, name: "글랜모렌지 시그넷" },
    { id: 16, name: "글랜모렌지 오리지널" },
    { id: 30, name: "맥켈란 12y (700ml)" },
  ];
  it("글렌/글랜, 12년/12y 표기가 달라도 같은 품목으로 맞춘다", () => {
    expect(pickAutoMatch(matchCandidates("글렌피딕 12년 700ml", 700, w))?.id).toBe(11);
    expect(pickAutoMatch(matchCandidates("글렌피딕 12년", 500, w))?.id).toBe(9);
  });
  it("시그넷만 적혀 있어도 글랜모렌지 시그넷을 찾는다", () => {
    expect(pickAutoMatch(matchCandidates("글렌모렌지 시그넷 700ml", 700, w))?.id).toBe(15);
    expect(matchCandidates("시그넷", 0, w)[0]?.id).toBe(15);
  });
  it("맥캘란/맥켈란 표기 차이도 맞춘다", () => {
    expect(pickAutoMatch(matchCandidates("맥캘란 12년 700ml", 700, w))?.id).toBe(30);
  });
  it("용량을 모르면 500/700을 자동으로 고르지 않고 후보로 보여준다", () => {
    const c = matchCandidates("글렌피딕 12년", 0, w);
    expect(c.slice(0, 2).map((x) => x.id).sort((p, q) => p - q)).toEqual([9, 11]);
    expect(pickAutoMatch(c)).toBeNull();
  });
});

describe("글렌 계열 구분 (앞 글렌 + 뒤 구분 단어 + 연수)", () => {
  const g = [
    { id: 1, name: "글랜피딕 12y (700ml)" },
    { id: 2, name: "글랜피딕 15y (700ml)" },
    { id: 3, name: "글랜리벳 12y (700ml)" },
    { id: 4, name: "글랜버기 12y (700ml)" },
    { id: 5, name: "글랜모렌지 시그넷" },
  ];
  it("글렌 뒤의 피딕/리벳으로 구분한다", () => {
    expect(pickAutoMatch(matchCandidates("글렌피딕 12년 700ml", 700, g))?.id).toBe(1);
    expect(pickAutoMatch(matchCandidates("글렌리벳 12년 700ml", 700, g))?.id).toBe(3);
    expect(pickAutoMatch(matchCandidates("글렌버기 12년", 700, g))?.id).toBe(4);
  });
  it("글렌만 같고 뒤가 다른 품목은 후보에도 올리지 않는다", () => {
    const c = matchCandidates("글렌리벳 12년", 700, g);
    expect(c.map((x) => x.id)).toEqual([3]);
  });
  it("연수가 다르면(12년 vs 15년) 제외한다", () => {
    const c = matchCandidates("글렌피딕 12년", 700, g);
    expect(c.map((x) => x.id)).toEqual([1]);
    expect(matchCandidates("글렌피딕 15년", 700, g).map((x) => x.id)).toEqual([2]);
  });
  it("목록에 없는 글렌 품목은 비슷한 글렌 품목으로 억지로 맞추지 않는다", () => {
    expect(matchCandidates("글렌알라키 12년", 700, g)).toEqual([]);
  });
  it("연수가 안 적혀 있으면 연수별 후보를 보여주고 자동 선택은 하지 않는다", () => {
    const c = matchCandidates("글렌피딕", 700, g);
    expect(c.map((x) => x.id).sort((p, q) => p - q)).toEqual([1, 2]);
    expect(pickAutoMatch(c)).toBeNull();
  });
});

describe("맥주 박스 수량 변환", () => {
  it("2.0 = 2박스 = 48병 (호가든·기네스·하이네켄·카스 24병)", () => {
    expect(convertQuantity("2.0", 2, "호가든").quantity).toBe(48);
    expect(convertQuantity("1.0", 1, "하이네켄").quantity).toBe(24);
    expect(convertQuantity("1.0", 1, "카스 맥주").quantity).toBe(24);
  });
  it("카프리는 박스당 30병", () => {
    expect(convertQuantity("1.0", 1, "카프리").quantity).toBe(30);
    expect(convertQuantity("2.0", 2, "카프리").quantity).toBe(60);
  });
  it("0.2 = 2병", () => {
    const r = convertQuantity("0.2", 0.2, "기네스");
    expect(r.quantity).toBe(2);
    expect(r.check).toBe(false);
  });
  it("소수점 아래가 두 자리 이상이면 확인 표시", () => {
    const r = convertQuantity("1.12", 1.12, "호가든");
    expect(r.quantity).toBe(36);
    expect(r.check).toBe(true);
  });
  it("대상이 아닌 품목·논알콜은 변환하지 않는다", () => {
    expect(convertQuantity("2.0", 2, "글렌피딕 12년").quantity).toBe(2);
    expect(convertQuantity("2.0", 2, "카스 논알콜맥주").quantity).toBe(2);
    expect(convertQuantity("2.0", 2, "버드와이저(생맥주)").quantity).toBe(2);
  });
});

describe("검산", () => {
  it("맞는 명세서는 경고가 없다", () => {
    expect(validateInvoice(ok, "2026-12-31")).toEqual([]);
  });
  it("줄 계산이 틀리면 알려준다", () => {
    const bad = { ...ok, lines: [{ ...ok.lines[0], supplyAmount: 400000 }, ok.lines[1]] };
    const w = validateInvoice(bad, "2026-12-31");
    expect(w.some((x) => x.includes("1번째 줄"))).toBe(true);
    expect(w.some((x) => x.includes("합계가 다릅니다") || x.includes("다릅니다"))).toBe(true);
  });
  it("합계 불일치(페이지 누락 가능)를 알려준다", () => {
    const w = validateInvoice({ ...ok, supplyTotal: 2382000, vatTotal: 238200, grandTotal: 2620200 }, "2026-12-31");
    expect(w.some((x) => x.includes("다음 장"))).toBe(true);
  });
  it("날짜가 없거나 미래·너무 오래된 날짜를 알려준다", () => {
    expect(validateInvoice({ ...ok, invoiceDate: "" }, "2026-12-31").length).toBeGreaterThan(0);
    expect(validateInvoice({ ...ok, invoiceDate: "2027-02-01" }, "2026-12-31").some((x) => x.includes("뒤 날짜"))).toBe(true);
    expect(validateInvoice({ ...ok, invoiceDate: "2026-09-01" }, "2026-12-31").some((x) => x.includes("60일"))).toBe(true);
  });
  it("합계를 못 읽으면 알려준다", () => {
    const w = validateInvoice({ ...ok, supplyTotal: 0, vatTotal: 0, grandTotal: 0 }, "2026-12-31");
    expect(w.some((x) => x.includes("합계금액을 읽지 못했습니다"))).toBe(true);
  });
});
