import { describe, it, expect } from "vitest";
import {
  extractVolumeMl,
  normalizeName,
  matchCandidates,
  pickAutoMatch,
  validateInvoice,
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
    expect(normalizeName("글렌피딕 12년 (700ml)")).toBe("글렌피딕12년");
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
