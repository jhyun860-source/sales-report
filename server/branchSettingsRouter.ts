import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { router, publicProcedure } from './_core/trpc';
import { getDb } from './db';
import { branchSettings } from '../drizzle/schema';
import { TRPCError } from '@trpc/server';
import { jwtVerify } from 'jose';
import { ENV } from './_core/env';
import { getBusinessDaysInMonth } from './_core/settlementCalculations';
import {
  BASELINE_MONTH, CREATE_SALARY_HISTORY_SQL, dailyFromMonthly, getSalaryRowForMonth, loadSalaryRows,
  monthsBetween, normalizeRows, recalcManagerWageForMonth, shiftMonth,
} from './_core/managerSalary';

const COOKIE_NAME = 'app_session_id';

// Store Account 권한 확인 함수
async function parseStoreCookie(cookieHeader: string | undefined, authHeader?: string) {
  let token: string | undefined;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  }
  if (!token && cookieHeader) {
    const cookies = Object.fromEntries(
      cookieHeader.split(';').map(c => {
        const [k, ...v] = c.trim().split('=');
        return [k.trim(), v.join('=')];
      })
    );
    token = cookies[COOKIE_NAME];
  }
  if (!token) return null;
  try {
    const secret = new TextEncoder().encode(ENV.cookieSecret);
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (payload.type !== 'store') return null;
    return payload as { accountId: number; loginId: string; role: string; type: string };
  } catch {
    return null;
  }
}

export const branchSettingsRouter = router({
  getAll: publicProcedure
    .query(async ({ ctx }) => {
      // Store Account 권한 확인
      const storePayload = await parseStoreCookie(
        ctx.req.headers.cookie,
        ctx.req.headers.authorization as string | undefined
      );
      
      // Store Account admin 또는 Manus OAuth admin만 허용
      const isStoreAdmin = storePayload?.role === 'admin';
      const isOAuthAdmin = ctx.user?.role === 'admin';
      
      if (!isStoreAdmin && !isOAuthAdmin) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin access required' });
      }

      console.log('[branchSettings.getAll] Admin user accessing:', {
        userId: ctx.user?.id,
        userRole: ctx.user?.role,
        storeLoginId: storePayload?.loginId,
        storeRole: storePayload?.role,
      });

      const db = await getDb();
      if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      const result = await db.select().from(branchSettings).orderBy(branchSettings.branchId);
      console.log('[branchSettings.getAll] Query success, returning', result.length, 'records');
      return result;
    }),

  getByBranch: publicProcedure
    .input(z.object({ branchId: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      const [setting] = await db.select().from(branchSettings)
        .where(eq(branchSettings.branchId, input.branchId)).limit(1);
      return setting ?? null;
    }),

  // 점장·매니저 월급 변경 이력 (관리자만)
  getSalaryHistory: publicProcedure
    .input(z.object({ branchId: z.number() }))
    .query(async ({ ctx, input }) => {
      const storePayload = await parseStoreCookie(
        ctx.req.headers.cookie,
        ctx.req.headers.authorization as string | undefined
      );
      if (storePayload?.role !== 'admin' && ctx.user?.role !== 'admin') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin access required' });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
      const rows = await loadSalaryRows(async (q) => normalizeRows(await db.execute(sql.raw(q))), input.branchId);
      return rows.sort((a, b) => (a.effectiveMonth < b.effectiveMonth ? 1 : -1));
    }),

  upsert: publicProcedure
    .input(z.object({
      branchId: z.number(),
      monthlyRent: z.number().min(0),
      managerMonthlySalary: z.number().min(0),
      managerDailyWage: z.number().min(0),
      deputyMonthlySalary: z.number().min(0).default(0),
      deputyDailyWage: z.number().min(0).default(0),
      staffMonthlySalary: z.number().min(0).default(0),
      staffDailyWage: z.number().min(0),
      partTimeHourlyWage: z.number().min(0),
      monthlyFixedExpense: z.number().min(0).default(0),
      commissionRate: z.number().min(0).max(1).default(0.17),
      workType: z.enum(['MON_FRI', 'MON_SAT']).default('MON_FRI'),
      // 점장·매니저 월급이 바뀔 때 몇 월부터 적용할지 (YYYY-MM). 월급이 안 바뀌면 무시된다.
      salaryEffectiveMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      // Store Account 권한 확인
      const storePayload = await parseStoreCookie(
        ctx.req.headers.cookie,
        ctx.req.headers.authorization as string | undefined
      );
      
      // Store Account admin 또는 Manus OAuth admin만 허용
      const isStoreAdmin = storePayload?.role === 'admin';
      const isOAuthAdmin = ctx.user?.role === 'admin';
      
      if (!isStoreAdmin && !isOAuthAdmin) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin access required' });
      }

      console.log('[branchSettings.upsert] Admin user updating:', {
        userId: ctx.user?.id,
        userRole: ctx.user?.role,
        storeLoginId: storePayload?.loginId,
        storeRole: storePayload?.role,
        branchId: input.branchId,
      });

      const db = await getDb();
      if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });

      const computedDailyWage = input.managerMonthlySalary > 0
        ? Math.round(input.managerMonthlySalary / 22)
        : input.managerDailyWage;
      const computedDeputyDailyWage = input.deputyMonthlySalary > 0
        ? Math.round(input.deputyMonthlySalary / 22)
        : input.deputyDailyWage;
      const computedStaffDailyWage = input.staffMonthlySalary > 0
        ? Math.round(input.staffMonthlySalary / 22)
        : input.staffDailyWage;

      // [적용 시작 월] 잘못된 달이면 아무것도 저장하기 전에 막는다 (최근 24개월 전 ~ 12개월 뒤)
      const kstMonth = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7);
      if (input.salaryEffectiveMonth) {
        const e = input.salaryEffectiveMonth;
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(e) || e < shiftMonth(kstMonth, -24) || e > shiftMonth(kstMonth, 12)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: `적용 시작 월(${e})은 최근 24개월 전부터 12개월 뒤 사이로 골라주세요` });
        }
      }

      const [existing] = await db.select().from(branchSettings)
        .where(eq(branchSettings.branchId, input.branchId)).limit(1);

      if (existing) {
        const result = await db.update(branchSettings).set({
          monthlyRent: String(input.monthlyRent),
          managerMonthlySalary: String(input.managerMonthlySalary),
          managerDailyWage: String(computedDailyWage),
          deputyMonthlySalary: String(input.deputyMonthlySalary),
          deputyDailyWage: String(computedDeputyDailyWage),
          staffMonthlySalary: String(input.staffMonthlySalary),
          staffDailyWage: String(computedStaffDailyWage),
          partTimeHourlyWage: String(input.partTimeHourlyWage),
          monthlyFixedExpense: String(input.monthlyFixedExpense ?? 0),
          commissionRate: String(input.commissionRate),
          workType: input.workType,
        }).where(eq(branchSettings.branchId, input.branchId));
        if (!result) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to update branch settings' });
      } else {
        await db.insert(branchSettings).values({
          branchId: input.branchId,
          monthlyRent: String(input.monthlyRent),
          managerMonthlySalary: String(input.managerMonthlySalary),
          managerDailyWage: String(computedDailyWage),
          deputyMonthlySalary: String(input.deputyMonthlySalary),
          deputyDailyWage: String(computedDeputyDailyWage),
          staffMonthlySalary: String(input.staffMonthlySalary),
          staffDailyWage: String(computedStaffDailyWage),
          partTimeHourlyWage: String(input.partTimeHourlyWage),
          monthlyFixedExpense: String(input.monthlyFixedExpense ?? 0),
          commissionRate: String(input.commissionRate),
          workType: input.workType,
        });
      }
      // [적용 시작 월] 점장·매니저 월급이 바뀌었으면 이력에 남기고, 지점설정에는 "가장 최근 월급"을 둔다.
      //   (월급이 그대로면 아무것도 하지 않는다 → 예전 동작과 같음)
      const salaryExec = async (q: string) => normalizeRows(await db.execute(sql.raw(q)));
      const prevManagerSalary = Number(existing?.managerMonthlySalary ?? 0);
      const prevDeputySalary = Number(existing?.deputyMonthlySalary ?? 0);
      const salaryChanged = !!input.salaryEffectiveMonth
        && (input.managerMonthlySalary !== prevManagerSalary || input.deputyMonthlySalary !== prevDeputySalary);
      const effMonth = input.salaryEffectiveMonth ?? '';
      if (salaryChanged) {
        await salaryExec(CREATE_SALARY_HISTORY_SQL);
        const bid = Number(input.branchId);
        const already = await loadSalaryRows(salaryExec, bid);
        if (already.length === 0) {
          // 처음 이력을 만들 때는 "바꾸기 전 월급"을 기준 행으로 먼저 남긴다 (그 전 달 계산이 바뀌지 않게)
          await salaryExec(`INSERT INTO branchSalaryHistory (branchId, effectiveMonth, managerMonthlySalary, deputyMonthlySalary)
            VALUES (${bid}, '${BASELINE_MONTH}', ${prevManagerSalary}, ${prevDeputySalary})`);
        }
        await salaryExec(`INSERT INTO branchSalaryHistory (branchId, effectiveMonth, managerMonthlySalary, deputyMonthlySalary)
          VALUES (${bid}, '${effMonth}', ${Number(input.managerMonthlySalary)}, ${Number(input.deputyMonthlySalary)})
          ON DUPLICATE KEY UPDATE managerMonthlySalary = VALUES(managerMonthlySalary), deputyMonthlySalary = VALUES(deputyMonthlySalary)`);
        // 지점설정에는 가장 늦은 적용 시작 월의 월급을 둔다 (화면에 "현재 월급"으로 보이는 값)
        const allRows = await loadSalaryRows(salaryExec, bid);
        const latest = allRows.reduce((a, b) => (b.effectiveMonth > a.effectiveMonth ? b : a));
        if (latest.managerMonthlySalary !== input.managerMonthlySalary || latest.deputyMonthlySalary !== input.deputyMonthlySalary) {
          await db.update(branchSettings).set({
            managerMonthlySalary: String(latest.managerMonthlySalary),
            managerDailyWage: String(dailyFromMonthly(latest.managerMonthlySalary, input.managerDailyWage)),
            deputyMonthlySalary: String(latest.deputyMonthlySalary),
            deputyDailyWage: String(dailyFromMonthly(latest.deputyMonthlySalary, input.deputyDailyWage)),
          }).where(eq(branchSettings.branchId, input.branchId));
        }
      }

      // 1단계: tableItems에서 매출 재계산 및 dailySalesRecords 업데이트
      try {
        console.log('[매출 재계산 시작] branchId:', input.branchId);
        
        // 해당 지점의 모든 tableReports 조회
        const tableReportsResult = await db.execute(`
          SELECT id, date FROM tableReports WHERE branchId = ${input.branchId}
        `);
        
        const tableReportIds = (tableReportsResult as any[]).map((tr: any) => tr.id);
        
        if (tableReportIds.length > 0) {
          // 각 tableReport의 tableItems 합계를 계산하고 dailySalesRecords 업데이트
          const updateResult = await db.execute(`
            UPDATE dailySalesRecords d
            SET d.totalRevenue = (
              SELECT COALESCE(SUM(CAST(ti.amount AS SIGNED)), 0)
              FROM tableItems ti
              JOIN tableReports tr ON ti.tableReportId = tr.id
              WHERE tr.branchId = d.branchId AND tr.date = d.date
            )
            WHERE d.branchId = ${input.branchId}
          `);
          console.log('[dailySalesRecords 업데이트] 완료:', updateResult);
        }
        console.log('[매출 재계산 완료] branchId:', input.branchId);
      } catch (e) {
        console.error('[매출 재계산 오류]', e);
      }

      // 2단계: 설정값 변경 후 당월 전체 정산 재계산
      try {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const startDate = `${year}-${month}-01`;
        const endDate = `${year}-${month}-31`;

        console.log('[설정 저장] 재계산 시작:', { branchId: input.branchId, startDate, endDate });

        // 임대료는 항상 그 달 실제 캘린더 기준 월~토 영업일수로 나눔
        // (기존엔 "이미 입력된 날짜 수"로 나눠서 월초엔 임대료가 비정상적으로 커지는 버그가 있었음)
        const rentBusinessDays = getBusinessDaysInMonth(year, Number(month), 'MON_SAT');

        // 점장·매니저 일급: 월급 이력이 있으면 "이번 달에 해당하는 월급"으로 계산한다.
        //   (미래 달부터 적용하기로 한 월급이 이번 달에 들어가지 않게 한다. 이력이 없으면 화면에 입력한 값 그대로)
        let curManagerDaily = computedDailyWage;
        let curDeputyDaily = computedDeputyDailyWage;
        const curHist = await getSalaryRowForMonth(salaryExec, input.branchId, `${year}-${month}`);
        if (curHist) {
          curManagerDaily = dailyFromMonthly(curHist.managerMonthlySalary, input.managerDailyWage);
          curDeputyDaily = dailyFromMonthly(curHist.deputyMonthlySalary, input.deputyDailyWage);
        }

        // 여직원 인건비는 점장과 같은 방식으로, 그날 출근 기록에 있는 여직원을 세서 계산한다.
        // (예전엔 저장된 staffCount 칸을 곱했는데, 그 칸이 0으로 비어 있어 인건비가 0원으로 덮어써졌다)
        const staffCountSql = `(SELECT COUNT(*) FROM staffIncentives si2
            JOIN tableReports tr2 ON si2.tableReportId = tr2.id
            WHERE tr2.branchId = d.branchId AND tr2.date = d.date
              AND si2.staffType = 'staff' AND si2.wageExempt = 0)`;
        // [개인 단가 우선] 직원관리에 단가가 입력된 사람은 그 단가를 쓰고, 없으면 지점 설정값을 쓴다.
        //   (settlementCalculations 의 계산과 같은 규칙. 지점 설정을 저장해도 개인 단가가 덮어써지지 않게 한다.)
        const personalWageSub = (nameExpr: string, branchExpr: string) => `(SELECT bs.personalWage FROM branchStaff bs
            WHERE bs.branchId = ${branchExpr} AND bs.personalWage > 0 AND bs.staffType <> 'parttime'
              AND (REPLACE(${nameExpr}, ' ', '') = CONCAT(REPLACE(bs.alias, ' ', ''), '(', REPLACE(bs.realName, ' ', ''), ')')
                OR SUBSTRING_INDEX(REPLACE(${nameExpr}, ' ', ''), '(', 1) = REPLACE(bs.alias, ' ', ''))
            ORDER BY bs.id DESC LIMIT 1)`;
        const staffWageSql = `(SELECT COALESCE(SUM(COALESCE(${personalWageSub('si2.staffName', 'tr2.branchId')}, ${input.staffDailyWage})), 0)
            FROM staffIncentives si2
            JOIN tableReports tr2 ON si2.tableReportId = tr2.id
            WHERE tr2.branchId = d.branchId AND tr2.date = d.date
              AND si2.staffType = 'staff' AND si2.wageExempt = 0)`;
        const managerWageSql = `(SELECT COALESCE(SUM(CASE
              WHEN si.staffType = 'manager' THEN COALESCE(${personalWageSub('si.staffName', 'tr.branchId')}, ${curManagerDaily})
              WHEN si.staffType = 'deputy' THEN COALESCE(${personalWageSub('si.staffName', 'tr.branchId')}, ${curDeputyDaily})
              ELSE 0 END), 0)
            FROM staffIncentives si JOIN tableReports tr ON si.tableReportId = tr.id
            WHERE tr.branchId = d.branchId AND tr.date = d.date)`;
        
        const result = await db.execute(`
          UPDATE dailySalesRecords d
          SET
            d.staffWageExpense = ${staffWageSql},
            d.managerWageExpense = ${managerWageSql},
            d.commissionExpense = ROUND(d.totalRevenue * ${input.commissionRate}),
            d.rentExpense = ROUND(${input.monthlyRent} / ${rentBusinessDays}),
            d.totalExpenses = d.commissionExpense + d.rentExpense + d.managementFeeExpense
              + ${staffWageSql}
              + ${managerWageSql}
              + d.partTimeWageExpense + d.liquorCostExpense + d.staffDrinkExpense + d.otherExpense,
            d.netProfit = d.totalRevenue - (d.commissionExpense + d.rentExpense + d.managementFeeExpense
              + ${staffWageSql}
              + ${managerWageSql}
              + d.partTimeWageExpense + d.liquorCostExpense + d.staffDrinkExpense + d.otherExpense)
          WHERE d.branchId = ${input.branchId}
          AND d.date BETWEEN '${startDate}' AND '${endDate}'
          AND d.totalRevenue > 0
        `);
        console.log('[설정 저장] 재계산 완료:', result);

        // [적용 시작 월] 이번 달이 아닌 달(적용 시작 월 ~ 지난달)은 점장·매니저 인건비만 다시 계산한다.
        //   (월세·수수료 등 다른 항목은 지난달 기록을 건드리지 않는다)
        if (salaryChanged) {
          const thisMonthKey = `${year}-${month}`;
          const endMonth = kstMonth > thisMonthKey ? kstMonth : thisMonthKey;
          try {
            for (const mm of monthsBetween(effMonth, endMonth)) {
              if (mm === thisMonthKey) continue;
              const h = await getSalaryRowForMonth(salaryExec, input.branchId, mm);
              const mgr = dailyFromMonthly(h ? h.managerMonthlySalary : input.managerMonthlySalary, input.managerDailyWage);
              const dep = dailyFromMonthly(h ? h.deputyMonthlySalary : input.deputyMonthlySalary, input.deputyDailyWage);
              const r = await recalcManagerWageForMonth(salaryExec, input.branchId, mm, mgr, dep, false);
              console.log('[설정 저장] 점장·매니저 인건비 재계산', { branchId: input.branchId, month: mm, 대상: r.total, 변경: r.changes.length });
            }
          } catch (e) {
            console.error('[설정 저장 후 지난달 점장 인건비 재계산 오류]', e);
            throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `월급 기록은 저장됐지만 지난달 점장·매니저 인건비 재계산 중 오류가 났습니다. 관리자에게 알려주세요(관리자 링크 fixmanagerwage 로 다시 계산할 수 있습니다). ${e instanceof Error ? e.message : String(e)}` });
          }
        }
      } catch (e) {
        console.error('[설정 저장 후 재계산 오류]', e);
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `Failed to recalculate settlements: ${e instanceof Error ? e.message : String(e)}` });
      }

      return { success: true, managerDailyWage: computedDailyWage, deputyDailyWage: computedDeputyDailyWage };
    }),
});
