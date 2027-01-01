import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SignJWT } from "jose";

vi.hoisted(() => {
  process.env.JWT_SECRET = "test-secret-for-unit-test";
});

// ── 가짜 DB: 실행된 SQL을 기록하고, 월급 이력 표는 메모리에서 흉내 낸다 ──
type Hist = { effectiveMonth: string; managerMonthlySalary: number; deputyMonthlySalary: number };
const state = vi.hoisted(() => ({
  existing: null as any,
  hist: [] as any[],
  tableCreated: false,
  queries: [] as string[],
  settingsUpdates: [] as any[],
}));

function textOf(x: any): string {
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return x.map(textOf).join("");
  if (x && typeof x === "object") {
    if (x.queryChunks) return textOf(x.queryChunks);
    if (x.value !== undefined) return textOf(x.value);
  }
  return "";
}

const fakeDb = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.existing ? [state.existing] : []) }) }) }),
  update: () => ({ set: (v: any) => { state.settingsUpdates.push(v); return { where: async () => ({ ok: true }) }; } }),
  insert: () => ({ values: async () => ({ ok: true }) }),
  execute: async (q: any) => {
    const t = textOf(q);
    state.queries.push(t);
    if (/CREATE TABLE IF NOT EXISTS `branchSalaryHistory`/.test(t)) { state.tableCreated = true; return [[]]; }
    if (/FROM branchSalaryHistory WHERE/.test(t)) {
      if (!state.tableCreated && state.hist.length === 0) return [[]];
      return [state.hist.map((h) => ({ ...h }))];
    }
    const ins = t.match(/INSERT INTO branchSalaryHistory[\s\S]*?VALUES \((\d+), '([^']+)', (\d+), (\d+)\)/);
    if (ins) {
      const row = { effectiveMonth: ins[2], managerMonthlySalary: Number(ins[3]), deputyMonthlySalary: Number(ins[4]) };
      const i = state.hist.findIndex((h) => h.effectiveMonth === row.effectiveMonth);
      if (i >= 0) state.hist[i] = row; else state.hist.push(row);
      return [{ affectedRows: 1 }];
    }
    if (/SELECT d\.id, d\.date, d\.managerWageExpense/.test(t)) {
      // 하루 1명 점장 기준. 기대 금액 = 쿼리에 들어온 점장 일급
      const m = t.match(/'manager' THEN COALESCE\([\s\S]*?\), (\d+)\)\s+WHEN/);
      return [[{ id: 7, date: "2026-12-05", managerWageExpense: "272727", totalExpenses: "1000000", totalRevenue: "2000000", expected: m ? m[1] : "0" }]];
    }
    if (/SELECT id, date FROM tableReports/.test(t)) return [[{ id: 1, date: "2026-12-01" }]];
    return [{ affectedRows: 0 }];
  },
};
vi.mock("./db", () => ({ getDb: async () => fakeDb }));

import { branchSettingsRouter } from "./branchSettingsRouter";
import {
  pickSalaryRow, shiftMonth, monthsBetween, dailyFromMonthly, getSalaryRowForMonth, BASELINE_MONTH,
} from "./_core/managerSalary";

async function adminCtx() {
  const token = await new SignJWT({ accountId: 1, loginId: "admin", role: "admin", type: "store" })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
  return { req: { headers: { cookie: `app_session_id=${token}` } }, user: null } as any;
}

const baseInput = {
  branchId: 2, monthlyRent: 5000000, managerMonthlySalary: 6500000, managerDailyWage: 0,
  deputyMonthlySalary: 0, deputyDailyWage: 0, staffMonthlySalary: 0, staffDailyWage: 100000,
  partTimeHourlyWage: 10320, monthlyFixedExpense: 0, commissionRate: 0.17, workType: "MON_SAT" as const,
};

describe("월급 이력 순수 함수", () => {
  const rows: Hist[] = [
    { effectiveMonth: BASELINE_MONTH, managerMonthlySalary: 6000000, deputyMonthlySalary: 3000000 },
    { effectiveMonth: "2026-12", managerMonthlySalary: 6500000, deputyMonthlySalary: 3200000 },
  ];
  it("그 달보다 같거나 이른 적용 시작 월 중 가장 늦은 행을 고른다", () => {
    expect(pickSalaryRow(rows, "2026-11")!.managerMonthlySalary).toBe(6000000);
    expect(pickSalaryRow(rows, "2026-12")!.managerMonthlySalary).toBe(6500000);
    expect(pickSalaryRow(rows, "2027-05")!.managerMonthlySalary).toBe(6500000);
  });
  it("이력이 없거나 모든 행보다 앞선 달이면 null (지점설정 값을 쓴다)", () => {
    expect(pickSalaryRow([], "2026-12")).toBeNull();
    expect(pickSalaryRow([{ effectiveMonth: "2026-12", managerMonthlySalary: 1, deputyMonthlySalary: 1 }], "2026-11")).toBeNull();
  });
  it("달 더하기/빼기와 범위", () => {
    expect(shiftMonth("2027-01", -1)).toBe("2026-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2027-01", -24)).toBe("2025-01");
    expect(shiftMonth("2027-01", 12)).toBe("2028-01");
    expect(monthsBetween("2026-11", "2027-02")).toEqual(["2026-11", "2026-12", "2027-01", "2027-02"]);
    expect(monthsBetween("2027-03", "2027-01")).toEqual([]);
  });
  it("일급: 월급이 있으면 ÷22, 없으면 직접 입력한 일급", () => {
    expect(dailyFromMonthly(6000000, 1)).toBe(272727);
    expect(dailyFromMonthly(0, 123456)).toBe(123456);
  });
  it("표가 없어서 읽기에 실패하면 null (기존 방식으로 계산)", async () => {
    const r = await getSalaryRowForMonth(async () => { throw new Error("no table"); }, 2, "2026-12");
    expect(r).toBeNull();
  });
});

describe("설정 저장: 점장·매니저 월급 적용 시작 월", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T05:00:00Z")); // 한국 2027-01-01 14:00
    state.existing = { branchId: 2, managerMonthlySalary: "6000000", deputyMonthlySalary: "0" };
    state.hist = [];
    state.tableCreated = false;
    state.queries = [];
    state.settingsUpdates = [];
  });
  afterEach(() => vi.useRealTimers());

  const recalcUpdates = () => state.queries.filter((q) => /UPDATE dailySalesRecords SET managerWageExpense/.test(q));

  it("12월부터 적용: 바꾸기 전 월급을 기준 행으로 남기고, 12월 기록만 새 월급으로 다시 계산한다", async () => {
    const c = branchSettingsRouter.createCaller(await adminCtx());
    await c.upsert({ ...baseInput, salaryEffectiveMonth: "2026-12" });

    expect(state.tableCreated).toBe(true);
    expect(state.hist).toEqual([
      { effectiveMonth: BASELINE_MONTH, managerMonthlySalary: 6000000, deputyMonthlySalary: 0 },
      { effectiveMonth: "2026-12", managerMonthlySalary: 6500000, deputyMonthlySalary: 0 },
    ]);
    // 12월 기록: 272,727 → 295,455 (=6,500,000÷22), 총지출은 바뀐 만큼만 보정
    const ups = recalcUpdates();
    expect(ups.length).toBe(1);
    expect(ups[0]).toContain("managerWageExpense = 295455");
    expect(ups[0]).toContain("totalExpenses = 1022728"); // 1,000,000 - 272,727 + 295,455
    expect(ups[0]).toContain("netProfit = 977272");      // 2,000,000 - 1,022,728
    // 이번 달(1월) 전체 다시 계산 SQL에도 새 일급이 들어간다
    expect(state.queries.some((q) => q.includes("d.managerWageExpense =") && q.includes("295455"))).toBe(true);
    // 지점설정에 적은 값과 최근 이력이 같으므로 별도 덮어쓰기는 없다 (저장 자체 1번만)
    expect(state.settingsUpdates.length).toBe(1);
  });

  it("월급이 그대로면 이력·지난달 재계산을 하지 않는다 (예전 동작과 같음)", async () => {
    const c = branchSettingsRouter.createCaller(await adminCtx());
    await c.upsert({ ...baseInput, managerMonthlySalary: 6000000, salaryEffectiveMonth: "2026-12" });
    expect(state.tableCreated).toBe(false);
    expect(state.hist).toEqual([]);
    expect(recalcUpdates().length).toBe(0);
  });

  it("적용 월을 안 보내면 예전과 똑같이 동작한다", async () => {
    const c = branchSettingsRouter.createCaller(await adminCtx());
    await c.upsert({ ...baseInput });
    expect(state.hist).toEqual([]);
    expect(recalcUpdates().length).toBe(0);
  });

  it("미래 달(3월)부터 적용하면 이번 달(1월)에는 옛 월급이 그대로 쓰인다", async () => {
    const c = branchSettingsRouter.createCaller(await adminCtx());
    await c.upsert({ ...baseInput, salaryEffectiveMonth: "2027-03" });
    expect(state.hist.map((h) => h.effectiveMonth)).toEqual([BASELINE_MONTH, "2027-03"]);
    const mainSql = state.queries.find((q) => q.includes("d.managerWageExpense ="))!;
    expect(mainSql).toContain("272727");     // 옛 월급 ÷22
    expect(mainSql).not.toContain("295455"); // 새 월급은 아직 아님
    expect(recalcUpdates().length).toBe(0);  // 지난달 재계산 없음
  });

  it("너무 옛날이거나 형식이 틀린 달은 아무것도 저장하기 전에 막는다", async () => {
    const c = branchSettingsRouter.createCaller(await adminCtx());
    await expect(c.upsert({ ...baseInput, salaryEffectiveMonth: "2020-01" })).rejects.toThrow("적용 시작 월");
    await expect(c.upsert({ ...baseInput, salaryEffectiveMonth: "2026-13" })).rejects.toThrow("적용 시작 월");
    expect(state.settingsUpdates.length).toBe(0);
    expect(state.queries.length).toBe(0);
  });

  it("이미 이력이 있으면 기준 행을 또 만들지 않고, 같은 달은 덮어쓴다", async () => {
    state.hist = [
      { effectiveMonth: BASELINE_MONTH, managerMonthlySalary: 6000000, deputyMonthlySalary: 0 },
      { effectiveMonth: "2026-12", managerMonthlySalary: 6500000, deputyMonthlySalary: 0 },
    ];
    state.tableCreated = true;
    state.existing = { branchId: 2, managerMonthlySalary: "6500000", deputyMonthlySalary: "0" };
    const c = branchSettingsRouter.createCaller(await adminCtx());
    await c.upsert({ ...baseInput, managerMonthlySalary: 7000000, salaryEffectiveMonth: "2026-12" });
    expect(state.hist.length).toBe(2);
    expect(state.hist.find((h) => h.effectiveMonth === "2026-12")!.managerMonthlySalary).toBe(7000000);
  });

  it("관리자가 아니면 이력 조회가 막힌다", async () => {
    const token = await new SignJWT({ accountId: 2, loginId: "s1", role: "user", type: "store" })
      .setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(process.env.JWT_SECRET!));
    const c = branchSettingsRouter.createCaller({ req: { headers: { cookie: `app_session_id=${token}` } }, user: null } as any);
    await expect(c.getSalaryHistory({ branchId: 2 })).rejects.toThrow("Admin");
  });
});
