import { describe, it, expect, vi, beforeEach } from "vitest";
import { SignJWT } from "jose";

const { llm } = vi.hoisted(() => {
  process.env.JWT_SECRET = "test-secret-for-unit-test";
  return { llm: vi.fn() };
});

const accounts: Record<number, any> = {
  1: { id: 1, role: "user", branchId: 3 }, // 삼성점 점장
  2: { id: 2, role: "user", branchId: 2 }, // 대치점 점장
  3: { id: 3, role: "admin", branchId: null }, // 관리자
};
vi.mock("./db", () => ({ getDb: async () => null, getStoreAccountById: async (id: number) => accounts[id] }));
vi.mock("./_core/llm", () => ({ invokeLLM: llm }));

import { purchaseInvoiceRouter } from "./purchaseInvoiceRouter";

async function ctxFor(accountId: number) {
  const token = await new SignJWT({ accountId, loginId: "t", role: "x", type: "store" })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
  return { req: { headers: { cookie: `app_session_id=${token}` } } } as any;
}
const aiReply = {
  supplierName: "가상주류상사", invoiceDate: "2026-12-28", invoiceNo: "A-1001", priceIncludesVat: false,
  lines: [{ rawName: "가상 버번 1L", volumeMl: 1000, quantity: 6, unitPrice: 27500, supplyAmount: 165000, vatAmount: 0, lineTotal: 0 }],
  supplyTotal: 165000, vatTotal: 16500, grandTotal: 181500, confidence: "high", note: "",
};
const img = { base64: "A".repeat(200), mimeType: "image/jpeg" };

beforeEach(() => {
  llm.mockReset();
  llm.mockResolvedValue({ choices: [{ message: { content: JSON.stringify(aiReply) } }] });
  delete process.env.PURCHASE_INVOICE_BRANCHES;
  process.env.PURCHASE_INVOICE_ENABLED = "1";
  process.env.PURCHASE_INVOICE_ADMIN_ONLY = "0"; // 기존 시험은 점장 사용을 전제로 하므로 끔
});

describe("기본값: 관리자 계정만", () => {
  it("관리자 전용 값이 없으면 삼성점 점장도 막히고 관리자만 쓴다", async () => {
    delete process.env.PURCHASE_INVOICE_ADMIN_ONLY;
    const mgr = purchaseInvoiceRouter.createCaller(await ctxFor(1));
    expect((await mgr.status()).enabled).toBe(false);
    await expect(mgr.recognize({ images: [img] })).rejects.toThrow("아직 사용할 수 없는");
    expect(llm).not.toHaveBeenCalled();
    const admin = purchaseInvoiceRouter.createCaller(await ctxFor(3));
    expect((await admin.status({ branchId: 3 })).enabled).toBe(true);
    expect((await admin.status({ branchId: 2 })).enabled).toBe(false);
    expect((await admin.recognize({ branchId: 3, images: [img] })).saved).toBe(false);
  });
});

describe("명세서 인식 (1단계: 저장 없음)", () => {
  it("스위치가 꺼져 있으면 AI를 부르지 않고 막는다", async () => {
    process.env.PURCHASE_INVOICE_ENABLED = "0";
    const c = purchaseInvoiceRouter.createCaller(await ctxFor(1));
    expect((await c.status()).enabled).toBe(false);
    await expect(c.recognize({ images: [img] })).rejects.toThrow("아직 사용할 수 없는");
    expect(llm).not.toHaveBeenCalled();
  });
  it("삼성점 점장은 사용 가능, 결과는 저장되지 않음 표시", async () => {
    const c = purchaseInvoiceRouter.createCaller(await ctxFor(1));
    expect((await c.status()).enabled).toBe(true);
    const r = await c.recognize({ images: [img, img] });
    expect(r.saved).toBe(false);
    expect(r.draft.lines[0].rawName).toBe("가상 버번 1L");
    expect(r.warnings).toEqual(expect.arrayContaining([expect.stringContaining("자동으로 맞추지 못한")]));
    expect(llm).toHaveBeenCalledTimes(1);
  });
  it("다른 지점 점장은 화면이 3번 지점을 보내도 세션 지점(대치)으로 판단해 막는다", async () => {
    const c = purchaseInvoiceRouter.createCaller(await ctxFor(2));
    expect((await c.status({ branchId: 3 })).enabled).toBe(false);
    await expect(c.recognize({ branchId: 3, images: [img] })).rejects.toThrow("이 지점에서는");
    expect(llm).not.toHaveBeenCalled();
  });
  it("관리자는 허용 지점만 가능", async () => {
    const c = purchaseInvoiceRouter.createCaller(await ctxFor(3));
    await expect(c.recognize({ branchId: 2, images: [img] })).rejects.toThrow("이 지점에서는");
    await expect(c.recognize({ images: [img] })).rejects.toThrow("지점을 선택");
    expect((await c.recognize({ branchId: 3, images: [img] })).saved).toBe(false);
  });
  it("로그인 없이는 쓸 수 없고, 6장 이상·이상한 형식은 거부", async () => {
    const anon = purchaseInvoiceRouter.createCaller({ req: { headers: {} } } as any);
    await expect(anon.recognize({ images: [img] })).rejects.toThrow("로그인");
    const c = purchaseInvoiceRouter.createCaller(await ctxFor(1));
    await expect(c.recognize({ images: Array(6).fill(img) })).rejects.toThrow();
    await expect(c.recognize({ images: [{ base64: "A".repeat(200), mimeType: "application/pdf" }] })).rejects.toThrow("JPG");
  });
  it("지점 허용 목록은 환경변수로 넓힐 수 있다", async () => {
    process.env.PURCHASE_INVOICE_BRANCHES = "3,2";
    const c = purchaseInvoiceRouter.createCaller(await ctxFor(2));
    expect((await c.status()).enabled).toBe(true);
  });
});
