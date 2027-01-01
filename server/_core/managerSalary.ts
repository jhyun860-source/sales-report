/**
 * 점장·매니저 월급 "적용 시작 월" 이력
 *
 * - 지점설정(branchSettings)의 월급은 "가장 최근 월급"으로 그대로 둔다.
 * - 월급이 바뀐 이력은 branchSalaryHistory 에 (지점, 적용 시작 월, 점장월급, 매니저월급)으로 남긴다.
 * - 어떤 달의 월급 = 그 달보다 같거나 이전인 적용 시작 월 중 가장 늦은 것.
 * - 이력이 하나도 없으면(표가 없거나 비어 있으면) 예전과 똑같이 지점설정 값을 쓴다.
 * - 날짜 계산은 YYYY-MM 문자열 비교만 쓴다(시간대 영향 없음).
 */

export type SalaryRow = {
  effectiveMonth: string; // 'YYYY-MM' (가장 처음 값은 BASELINE_MONTH)
  managerMonthlySalary: number;
  deputyMonthlySalary: number; // 화면의 "매니저"
};

// 이력을 처음 만들 때 "그 전 월급"을 담는 기준 행. 어떤 달보다도 앞선다.
export const BASELINE_MONTH = '0000-00';

// 쿼리를 실행해 행 배열을 돌려주는 함수 (drizzle / mysql2 양쪽에서 감싸서 쓴다)
export type Exec = (query: string) => Promise<any[]>;

export const CREATE_SALARY_HISTORY_SQL = `CREATE TABLE IF NOT EXISTS \`branchSalaryHistory\` (
  \`id\` int AUTO_INCREMENT NOT NULL,
  \`branchId\` int NOT NULL,
  \`effectiveMonth\` varchar(7) NOT NULL,
  \`managerMonthlySalary\` decimal(15,0) NOT NULL DEFAULT 0,
  \`deputyMonthlySalary\` decimal(15,0) NOT NULL DEFAULT 0,
  \`createdAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_branch_month\` (\`branchId\`, \`effectiveMonth\`)
)`;

const MONTH_RE = /^\d{4}-\d{2}$/;

export function isMonth(v: unknown): v is string {
  return typeof v === 'string' && MONTH_RE.test(v);
}

// drizzle(mysql2)은 [rows, fields] 로, 다른 드라이버는 rows 로 돌려준다
export function normalizeRows(result: any): any[] {
  if (Array.isArray(result)) return Array.isArray(result[0]) ? result[0] : result;
  return Array.isArray(result?.rows) ? result.rows : [];
}

/** month 에 적용되는 이력 행. 없으면 null (= 지점설정 값을 그대로 쓴다) */
export function pickSalaryRow(rows: SalaryRow[], month: string): SalaryRow | null {
  let best: SalaryRow | null = null;
  for (const r of rows) {
    if (r.effectiveMonth <= month && (!best || r.effectiveMonth > best.effectiveMonth)) best = r;
  }
  return best;
}

/** 지점의 월급 이력 전체 (표가 아직 없으면 빈 배열) */
export async function loadSalaryRows(exec: Exec, branchId: number): Promise<SalaryRow[]> {
  if (!Number.isInteger(branchId)) return [];
  try {
    const rows = await exec(
      `SELECT effectiveMonth, managerMonthlySalary, deputyMonthlySalary FROM branchSalaryHistory WHERE branchId = ${branchId}`
    );
    return rows
      .filter((r: any) => isMonth(r.effectiveMonth) || r.effectiveMonth === BASELINE_MONTH)
      .map((r: any) => ({
        effectiveMonth: String(r.effectiveMonth),
        managerMonthlySalary: Number(r.managerMonthlySalary || 0),
        deputyMonthlySalary: Number(r.deputyMonthlySalary || 0),
      }));
  } catch {
    return []; // 표가 없거나 읽지 못하면 예전 방식(지점설정 값)으로 계산한다
  }
}

/** month 에 적용되는 월급 행. 이력이 없으면 null */
export async function getSalaryRowForMonth(exec: Exec, branchId: number, month: string): Promise<SalaryRow | null> {
  if (!isMonth(month)) return null;
  return pickSalaryRow(await loadSalaryRows(exec, branchId), month);
}

/** 월급 → 일급 (지점설정 저장 때와 같은 규칙: 월급이 있으면 ÷22, 없으면 직접 입력한 일급) */
export function dailyFromMonthly(monthly: number, fallbackDaily: number): number {
  return monthly > 0 ? Math.round(monthly / 22) : fallbackDaily;
}

/** 'YYYY-MM' 에서 delta 개월 뒤(음수면 앞) 달 */
export function shiftMonth(month: string, delta: number): string {
  const [y0, m0] = month.split('-').map(Number);
  const idx = y0 * 12 + (m0 - 1) + delta;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

/** 'YYYY-MM' 부터 'YYYY-MM' 까지 (양 끝 포함) */
export function monthsBetween(from: string, to: string): string[] {
  if (!isMonth(from) || !isMonth(to) || from > to) return [];
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

// 직원관리(branchStaff)에 개인 단가가 있으면 그 단가를 우선 (지점설정 저장·정산 계산과 같은 규칙)
const personalWageSql = `(SELECT bs2.personalWage FROM branchStaff bs2
    WHERE bs2.branchId = tr.branchId AND bs2.personalWage > 0 AND bs2.staffType <> 'parttime'
      AND (REPLACE(si.staffName, ' ', '') = CONCAT(REPLACE(bs2.alias, ' ', ''), '(', REPLACE(bs2.realName, ' ', ''), ')')
        OR SUBSTRING_INDEX(REPLACE(si.staffName, ' ', ''), '(', 1) = REPLACE(bs2.alias, ' ', ''))
    ORDER BY bs2.id DESC LIMIT 1)`;

export type WageChange = { date: string; before: number; after: number; netBefore: number; netAfter: number };

/**
 * 한 달치 점장/매니저 인건비만 다시 계산한다. (총지출·순이익은 바뀐 금액만큼만 보정)
 * 매출이 0원인 날은 건드리지 않는다(지점설정 저장 때와 같은 규칙).
 * dryrun=true 면 계산만 하고 저장하지 않는다.
 */
export async function recalcManagerWageForMonth(
  exec: Exec,
  branchId: number,
  month: string,
  managerDaily: number,
  deputyDaily: number,
  dryrun: boolean
): Promise<{ total: number; changes: WageChange[] }> {
  if (!Number.isInteger(branchId) || !isMonth(month)) throw new Error('branchId/month 형식 오류');
  const m = Math.round(Number(managerDaily));
  const dp = Math.round(Number(deputyDaily));
  if (!Number.isFinite(m) || !Number.isFinite(dp)) throw new Error('일급 숫자 오류');

  const rows = await exec(
    `SELECT d.id, d.date, d.managerWageExpense, d.totalExpenses, d.totalRevenue,
            (SELECT COALESCE(SUM(CASE
                WHEN si.staffType = 'manager' THEN COALESCE(${personalWageSql}, ${m})
                WHEN si.staffType = 'deputy' THEN COALESCE(${personalWageSql}, ${dp})
                ELSE 0 END), 0)
               FROM staffIncentives si JOIN tableReports tr ON si.tableReportId = tr.id
              WHERE tr.branchId = d.branchId AND tr.date = d.date) AS expected
       FROM dailySalesRecords d
      WHERE d.branchId = ${branchId} AND d.date BETWEEN '${month}-01' AND '${month}-31' AND d.totalRevenue > 0
      ORDER BY d.date`
  );

  const changes: WageChange[] = [];
  for (const r of rows) {
    const current = Number(r.managerWageExpense || 0);
    const expected = Number(r.expected || 0);
    if (expected === current) continue;
    const revenue = Number(r.totalRevenue || 0);
    const oldTotal = Number(r.totalExpenses || 0);
    const newTotal = oldTotal - current + expected;
    const newNet = revenue - newTotal;
    if (!dryrun) {
      await exec(
        `UPDATE dailySalesRecords SET managerWageExpense = ${expected}, totalExpenses = ${newTotal}, netProfit = ${newNet} WHERE id = ${Number(r.id)}`
      );
    }
    changes.push({ date: String(r.date), before: current, after: expected, netBefore: revenue - oldTotal, netAfter: newNet });
  }
  return { total: rows.length, changes };
}
