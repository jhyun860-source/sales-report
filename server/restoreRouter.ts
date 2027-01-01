/**
 * [일회성] DB 이전 복원 라우트
 * - GET /admin/restore-db?key=...&mode=schema|data|status
 * - 새 MySQL에 테이블 생성 후 GitHub 백업 JSON을 부어넣는다.
 * - 이전 완료 후 이 파일과 라우트 등록을 제거할 것.
 */
import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import mysql from "mysql2/promise";
import { runDailyBackup, getBackupStatus } from "./backup-scheduler";
import { cascadeUpdatePosAmounts } from "./db";

const RESTORE_KEY = "mwt-restore-20260711-xK4";
const BACKUP_FILE = "backups/backup-2026-06-05-before-manager-wage.json";
const SCHEMA_FILE = "drizzle-full/0000_zippy_carlie_cooper.sql";

// 스키마 파일에 없는 수동 생성 테이블 2개
const EXTRA_DDL = [
  `CREATE TABLE IF NOT EXISTS \`liquorSeedMeta\` (
    \`seedKey\` varchar(191) NOT NULL,
    \`appliedAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`seedKey\`)
  )`,
  `CREATE TABLE IF NOT EXISTS \`liquorStockAudit\` (
    \`id\` int AUTO_INCREMENT NOT NULL,
    \`branchId\` int NOT NULL,
    \`liquorItemId\` int NOT NULL,
    \`prevStock\` decimal(10,2),
    \`nextStock\` decimal(10,2),
    \`source\` varchar(100),
    \`accountId\` int,
    \`createdAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (\`id\`)
  )`,
];

function toMysqlValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    // ISO 날짜 문자열 → MySQL DATETIME 형식
    const m = v.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?$/);
    if (m) return `${m[1]} ${m[2]}`;
    return v;
  }
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

async function getConn() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL not set");
  return mysql.createConnection({ uri: url, multipleStatements: true });
}

export function registerRestoreRoutes(app: Express) {
  // [백업 경고 배너용] 마지막 백업 성공 시각/실패 사유만 반환 (민감정보 없음)
  app.get("/api/backup-status", async (_req, res) => {
    try {
      const st = await getBackupStatus();
      return res.json({ ...st, stale: st.hoursSinceSuccess === null || st.hoursSinceSuccess > 4 });
    } catch (e: any) {
      return res.json({ lastAttemptAt: null, lastSuccessAt: null, lastError: (e?.message || String(e)).slice(0, 200), hoursSinceSuccess: null, stale: true });
    }
  });

  // [정산표 앱 연동] 직원 1명의 월 인센 개수 합계(읽기 전용). 헤더 x-sync-key가 환경변수 INCENTIVE_SYNC_KEY와 같아야 함.
  // 사용: GET /api/incentive-sync?branchId=2&year=2026&month=11&names=도정민,수정
  app.get("/api/incentive-sync", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const secret = process.env.INCENTIVE_SYNC_KEY || "";
    if (secret.length < 16) return res.status(503).json({ error: "연동 키가 설정되지 않았습니다." });
    const given = String(req.headers["x-sync-key"] || "");
    const a = Buffer.from(given), b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(403).json({ error: "invalid key" });
    const branchId = Number(req.query.branchId);
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    const names = String(req.query.names || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!Number.isInteger(branchId) || !Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || !names.length) {
      return res.status(400).json({ error: "branchId, year, month, names 필요" });
    }
    const prefix = `${year}-${String(month).padStart(2, "0")}-%`;
    let conn: mysql.Connection | null = null;
    try {
      conn = await getConn();
      const [rows]: any = await conn.query(
        `SELECT s.staffName, SUM(s.glassCount) AS glass, SUM(s.bottleCount) AS bottle, SUM(s.beerBottleCount) AS beer,
                SUM(CAST(NULLIF(s.salesIncentive, '') AS DECIMAL(15,0))) AS sales, COUNT(*) AS days
         FROM staffIncentives s JOIN tableReports r ON r.id = s.tableReportId
         WHERE r.branchId = ? AND r.date LIKE ? GROUP BY s.staffName`,
        [branchId, prefix]
      );
      // staffName 형식: 가명(본명). 본명 또는 가명이 받은 이름과 정확히 같은 줄만 선택
      const matched = rows.filter((r: any) => {
        const m = String(r.staffName).match(/^(.*?)\((.*)\)$/);
        const alias = m ? m[1].trim() : String(r.staffName).trim();
        const real = m ? m[2].trim() : "";
        return names.includes(alias) || (real !== "" && names.includes(real));
      });
      return res.json({
        branchId, year, month,
        matches: matched.map((r: any) => ({
          staffName: r.staffName, glassCount: Number(r.glass || 0), bottleCount: Number(r.bottle || 0),
          beerBottleCount: Number(r.beer || 0), salesIncentive: Number(r.sales || 0), days: Number(r.days || 0),
        })),
      });
    } catch (e: any) {
      return res.status(500).json({ error: "조회 실패" });
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  });

  app.get("/admin/restore-db", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.query.key !== RESTORE_KEY) {
      return res.status(403).json({ error: "invalid key" });
    }
    const mode = String(req.query.mode || "status");
    let conn: mysql.Connection | null = null;
    try {
      conn = await getConn();

      if (mode === "schema" || mode === "data") {
        // [보안] 이전 완료 후 위험한 전체 삭제/재삽입 기능을 영구 비활성화.
        //   GET 요청만으로 실행되는 구조라, 실수로 링크를 다시 열거나 브라우저가
        //   백그라운드에서 미리 불러오기만 해도 DB 전체가 백업 시점으로 되돌아가는
        //   심각한 위험이 있었음(실제로 이 문제로 최근 데이터가 유실된 것으로 추정됨).
        return res.status(410).json({
          error: "이 기능은 안전을 위해 비활성화되었습니다. 데이터를 다시 복원해야 하면 코드로 직접 요청하세요.",
        });
      }

      if (mode === "verify") {
        const [rows] = await conn.query(`
          SELECT b.name,
            (SELECT COUNT(*) FROM dailySalesRecords s WHERE s.branchId = b.id) AS sales,
            (SELECT MAX(s.date) FROM dailySalesRecords s WHERE s.branchId = b.id) AS latestSale,
            (SELECT COUNT(*) FROM liquorInventories li WHERE li.branchId = b.id) AS inventories,
            (SELECT COUNT(*) FROM tableReports tr WHERE tr.branchId = b.id) AS reports
          FROM branches b ORDER BY b.id`);
        return res.json({ mode, branches: rows });
      }

      if (mode === "status") {
        const [rows] = await conn.query(
          "SELECT TABLE_NAME, TABLE_ROWS FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()"
        );
        return res.json({ mode, tables: rows });
      }

      if (mode === "schema") {
        const sqlPath = path.resolve(process.cwd(), SCHEMA_FILE);
        const raw = fs.readFileSync(sqlPath, "utf-8");
        // drizzle 구분자 제거 후 문장 단위 실행
        const statements = raw
          .split("--> statement-breakpoint")
          .map((s) => s.trim())
          .filter(Boolean);
        const results: string[] = [];
        await conn.query("SET FOREIGN_KEY_CHECKS=0");
        for (const stmt of statements) {
          try {
            await conn.query(stmt);
            const name = stmt.match(/`([^`]+)`/)?.[1] ?? "?";
            results.push(`ok: ${name}`);
          } catch (e: any) {
            results.push(`skip: ${(e?.message || "").slice(0, 120)}`);
          }
        }
        for (const ddl of EXTRA_DDL) {
          try {
            await conn.query(ddl);
            results.push("ok: extra");
          } catch (e: any) {
            results.push(`skip extra: ${(e?.message || "").slice(0, 120)}`);
          }
        }
        await conn.query("SET FOREIGN_KEY_CHECKS=1");
        return res.json({ mode, results });
      }

      if (mode === "data") {
        const backupPath = path.resolve(process.cwd(), BACKUP_FILE);
        const backup = JSON.parse(fs.readFileSync(backupPath, "utf-8"));
        const report: Record<string, string> = {};
        await conn.query("SET FOREIGN_KEY_CHECKS=0");
        for (const [table, rows] of Object.entries(backup)) {
          if (table === "__drizzle_migrations") continue;
          if (!Array.isArray(rows) || rows.length === 0) {
            report[table] = "0행 (건너뜀)";
            continue;
          }
          try {
            await conn.query(`TRUNCATE TABLE \`${table}\``);
            // 대상 테이블의 실제 컬럼 목록 조회 → 백업의 잉여 컬럼 제거
            const [colRows] = await conn.query(
              "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?",
              [table]
            );
            const tableCols = new Set(
              (colRows as any[]).map((r) => r.COLUMN_NAME)
            );
            const cols = Object.keys(rows[0] as object).filter((c) =>
              tableCols.has(c)
            );
            if (cols.length === 0) {
              report[table] = "실패: 일치하는 컬럼 없음";
              continue;
            }
            const colSql = cols.map((c) => `\`${c}\``).join(",");
            const CHUNK = 300;
            let inserted = 0;
            for (let i = 0; i < rows.length; i += CHUNK) {
              const chunk = (rows as any[]).slice(i, i + CHUNK);
              const values = chunk.map((r) =>
                cols.map((c) => toMysqlValue(r[c]))
              );
              const [result]: any = await conn.query(
                `INSERT IGNORE INTO \`${table}\` (${colSql}) VALUES ?`,
                [values]
              );
              inserted += result?.affectedRows ?? chunk.length;
            }
            report[table] = `${inserted}행 복원 (원본 ${rows.length}행)`;
          } catch (e: any) {
            report[table] = `실패: ${(e?.message || "").slice(0, 150)}`;
          }
        }
        await conn.query("SET FOREIGN_KEY_CHECKS=1");
        return res.json({ mode, report });
      }

      if (mode === "bangicheck") {
        const [rows] = await conn.query(
          `SELECT si.staffName, si.staffType, si.workStart, si.workEnd, tr.date
           FROM staffIncentives si
           JOIN tableReports tr ON tr.id = si.tableReportId
           WHERE tr.branchId = 6 AND tr.date >= '2026-06-29'
           ORDER BY si.staffName, tr.date`
        );
        return res.json({ mode, rows });
      }

      if (mode === "datecoverage") {
        const [rows] = await conn.query(
          `SELECT date, branchId, b.name AS branchName, COUNT(*) AS cnt
           FROM tableReports tr
           LEFT JOIN branches b ON b.id = tr.branchId
           WHERE date >= '2026-07-05'
           GROUP BY date, branchId
           ORDER BY date, branchId`
        );
        return res.json({ mode, rows });
      }

      if (mode === "staffcheck2") {
        const branchIdParam = Number(req.query.branchId || 2);
        const date = String(req.query.date || "2026-07-25");
        const staffName = String(req.query.staffName || "");
        const [rows]: any = await conn.query(
          `SELECT si.id, si.staffName, si.staffType, si.workStart, si.workEnd, si.glassCount, si.bottleCount, si.beerBottleCount, si.salesIncentive, tr.date, tr.branchId
           FROM staffIncentives si
           JOIN tableReports tr ON tr.id = si.tableReportId
           WHERE tr.branchId=? AND tr.date=? AND si.staffName LIKE ?`,
          [branchIdParam, date, `%${staffName}%`]
        );
        return res.json({ mode, branchId: branchIdParam, date, staffName, rows });
      }

      if (mode === "settlementcheck") {
        const branchIdParam = Number(req.query.branchId || 2);
        const date = String(req.query.date || "2026-07-25");
        const [rows]: any = await conn.query(
          `SELECT date, branchId, totalRevenue, staffWageExpense, managerWageExpense, partTimeWageExpense, staffDrinkExpense, salesIncentiveExpense, liquorCostExpense, totalExpenses, netProfit
           FROM dailySalesRecords WHERE branchId=? AND date=?`,
          [branchIdParam, date]
        );
        return res.json({ mode, branchId: branchIdParam, date, rows });
      }

      if (mode === "staffwagecheck") {
        // [점검 전용/읽기만] 여직원 인건비가 실제 출근 인원과 맞는지 확인
        // 사용: &mode=staffwagecheck&branchId=2&month=2026-09&key=...
        const branchIdParam = Number(req.query.branchId || 0);
        const month = String(req.query.month || "");
        if (!branchIdParam || !/^\d{4}-\d{2}$/.test(month)) {
          return res.status(400).json({ error: "branchId, month(YYYY-MM) 필요" });
        }
        const [bsRows]: any = await conn.query(
          `SELECT staffMonthlySalary, staffDailyWage FROM branchSettings WHERE branchId=? LIMIT 1`,
          [branchIdParam]
        );
        const bs = bsRows[0];
        const dailyWage = bs
          ? (Number(bs.staffMonthlySalary || 0) > 0
              ? Math.round(Number(bs.staffMonthlySalary) / 22)
              : Number(bs.staffDailyWage || 0))
          : 0;
        const [rows]: any = await conn.query(
          `SELECT d.id, d.date, d.staffWageExpense,
                  (SELECT COUNT(*) FROM staffIncentives si JOIN tableReports tr ON si.tableReportId = tr.id
                    WHERE tr.branchId = d.branchId AND tr.date = d.date
                      AND si.staffType = 'staff' AND si.wageExempt = 0) AS realStaffCount
             FROM dailySalesRecords d
            WHERE d.branchId = ? AND d.date BETWEEN ? AND ?
            ORDER BY d.date`,
          [branchIdParam, `${month}-01`, `${month}-31`]
        );
        const list = rows.map((r: any) => {
          const realCount = Number(r.realStaffCount || 0);
          const current = Number(r.staffWageExpense || 0);
          const expected = realCount * dailyWage;
          return {
            date: r.date,
            출근한여직원수: realCount,
            현재금액: current,
            정상금액: expected,
            차이: expected - current,
            고쳐야함: expected !== current,
          };
        });
        return res.json({
          mode, branchId: branchIdParam, month, 여직원일급: dailyWage,
          전체건수: list.length,
          고쳐야할건수: list.filter((x: any) => x.고쳐야함).length,
          rows: list,
        });
      }

      if (mode === "fixstaffwage") {
        // 여직원 인건비를 실제 출근 인원 기준으로 복구
        // 사용: &mode=fixstaffwage&branchId=2&month=2026-09&dryrun=1&key=...
        // dryrun=1 이면 실제로 고치지 않고 바뀔 내용만 보여준다.
        const branchIdParam = Number(req.query.branchId || 0);
        const month = String(req.query.month || "");
        const dryrun = String(req.query.dryrun || "") === "1";
        if (!branchIdParam || !/^\d{4}-\d{2}$/.test(month)) {
          return res.status(400).json({ error: "branchId, month(YYYY-MM) 필요" });
        }
        const [bsRows]: any = await conn.query(
          `SELECT staffMonthlySalary, staffDailyWage FROM branchSettings WHERE branchId=? LIMIT 1`,
          [branchIdParam]
        );
        const bs = bsRows[0];
        if (!bs) return res.json({ mode, result: "branchSettings 없음", branchId: branchIdParam });
        const dailyWage = Number(bs.staffMonthlySalary || 0) > 0
          ? Math.round(Number(bs.staffMonthlySalary) / 22)
          : Number(bs.staffDailyWage || 0);
        if (dailyWage <= 0) {
          return res.status(400).json({ error: "여직원 일급이 0원이라 복구할 수 없음. 지점설정의 여직원 월급/일급을 먼저 확인할 것", branchId: branchIdParam });
        }
        const [rows]: any = await conn.query(
          `SELECT d.id, d.date, d.staffWageExpense, d.totalExpenses, d.totalRevenue,
                  (SELECT COUNT(*) FROM staffIncentives si JOIN tableReports tr ON si.tableReportId = tr.id
                    WHERE tr.branchId = d.branchId AND tr.date = d.date
                      AND si.staffType = 'staff' AND si.wageExempt = 0) AS realStaffCount
             FROM dailySalesRecords d
            WHERE d.branchId = ? AND d.date BETWEEN ? AND ?
            ORDER BY d.date`,
          [branchIdParam, `${month}-01`, `${month}-31`]
        );
        const changed: any[] = [];
        for (const r of rows) {
          const realCount = Number(r.realStaffCount || 0);
          const current = Number(r.staffWageExpense || 0);
          const expected = realCount * dailyWage;
          if (expected === current) continue;
          const totalExpenses = Number(r.totalExpenses || 0) - current + expected;
          const netProfit = Number(r.totalRevenue || 0) - totalExpenses;
          if (!dryrun) {
            await conn.query(
              `UPDATE dailySalesRecords SET staffWageExpense=?, totalExpenses=?, netProfit=? WHERE id=?`,
              [String(expected), String(totalExpenses), String(netProfit), r.id]
            );
          }
          changed.push({
            date: r.date,
            출근한여직원수: realCount,
            여직원인건비: `${current} → ${expected}`,
            총지출: `${Number(r.totalExpenses || 0)} → ${totalExpenses}`,
          });
        }
        return res.json({
          mode, dryrun, branchId: branchIdParam, month, 여직원일급: dailyWage,
          전체건수: rows.length, 고친건수: changed.length, rows: changed,
        });
      }

      if (mode === "fixmanagerwage") {
        // 점장/부점장 인건비를 "지금 저장된 지점설정" 기준으로 특정 월 전체 다시 계산
        // 사용: &mode=fixmanagerwage&month=2026-12&branchId=2&key=...   (branchId 생략 시 1~6 전체)
        // 기본은 미리보기. 실제로 고치려면 &dryrun=0 을 붙인다.
        // 개인 단가(직원관리)가 있는 사람은 그 단가가 우선 (지점설정 저장 시 계산과 같은 규칙)
        const month = String(req.query.month || "");
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        const branchIdParam = Number(req.query.branchId || 0);
        if (!/^\d{4}-\d{2}$/.test(month)) {
          return res.status(400).json({ error: "month(YYYY-MM) 필요" });
        }
        const branchIds = branchIdParam ? [branchIdParam] : [1, 2, 3, 4, 5, 6];
        const report: any[] = [];
        for (const bid of branchIds) {
          const [bsRows]: any = await conn.query(
            `SELECT managerMonthlySalary, managerDailyWage, deputyMonthlySalary, deputyDailyWage FROM branchSettings WHERE branchId=? LIMIT 1`,
            [bid]
          );
          const bs = bsRows[0];
          if (!bs) { report.push({ branchId: bid, result: "branchSettings 없음" }); continue; }
          const managerDaily = Number(bs.managerMonthlySalary || 0) > 0
            ? Math.round(Number(bs.managerMonthlySalary) / 22) : Number(bs.managerDailyWage || 0);
          const deputyDaily = Number(bs.deputyMonthlySalary || 0) > 0
            ? Math.round(Number(bs.deputyMonthlySalary) / 22) : Number(bs.deputyDailyWage || 0);
          if (managerDaily <= 0) {
            report.push({ branchId: bid, result: "점장 일급이 0원이라 건너뜀(지점설정 확인 필요)" });
            continue;
          }
          const personalWage = `(SELECT bs2.personalWage FROM branchStaff bs2
              WHERE bs2.branchId = tr.branchId AND bs2.personalWage > 0 AND bs2.staffType <> 'parttime'
                AND (REPLACE(si.staffName, ' ', '') = CONCAT(REPLACE(bs2.alias, ' ', ''), '(', REPLACE(bs2.realName, ' ', ''), ')')
                  OR SUBSTRING_INDEX(REPLACE(si.staffName, ' ', ''), '(', 1) = REPLACE(bs2.alias, ' ', ''))
              ORDER BY bs2.id DESC LIMIT 1)`;
          const [rows]: any = await conn.query(
            `SELECT d.id, d.date, d.managerWageExpense, d.totalExpenses, d.totalRevenue,
                    (SELECT COALESCE(SUM(CASE
                        WHEN si.staffType = 'manager' THEN COALESCE(${personalWage}, ?)
                        WHEN si.staffType = 'deputy' THEN COALESCE(${personalWage}, ?)
                        ELSE 0 END), 0)
                       FROM staffIncentives si JOIN tableReports tr ON si.tableReportId = tr.id
                      WHERE tr.branchId = d.branchId AND tr.date = d.date) AS expected
               FROM dailySalesRecords d
              WHERE d.branchId = ? AND d.date BETWEEN ? AND ? AND d.totalRevenue > 0
              ORDER BY d.date`,
            [managerDaily, deputyDaily, bid, `${month}-01`, `${month}-31`]
          );
          const changed: any[] = [];
          for (const r of rows) {
            const current = Number(r.managerWageExpense || 0);
            const expected = Number(r.expected || 0);
            if (expected === current) continue;
            const totalExpenses = Number(r.totalExpenses || 0) - current + expected;
            const netProfit = Number(r.totalRevenue || 0) - totalExpenses;
            if (!dryrun) {
              await conn.query(
                `UPDATE dailySalesRecords SET managerWageExpense=?, totalExpenses=?, netProfit=? WHERE id=?`,
                [String(expected), String(totalExpenses), String(netProfit), r.id]
              );
            }
            changed.push({ date: r.date, 점장인건비: `${current} → ${expected}`, 순이익: `${Number(r.totalRevenue || 0) - Number(r.totalExpenses || 0)} → ${netProfit}` });
          }
          report.push({ branchId: bid, 점장일급: managerDaily, 부점장일급: deputyDaily, 대상일수: rows.length, 고칠건수: changed.length, rows: changed });
        }
        return res.json({ mode, dryrun, month, report });
      }

      if (mode === "movestaffrow") {
        // 테이블기록의 직원 한 줄(근무시간 포함)을 다른 테이블기록으로 이동. 기본은 미리보기(dryrun=1).
        // 사용: &staffRowId=11311576&toReportId=10380541&newName=윤서(이세윤)&dryrun=1  (실제 이동은 dryrun=0)
        // 실행 후: 양쪽 날짜의 테이블기록 화면을 열고 [저장]을 눌러 인건비를 재계산할 것
        const staffRowId = Number(req.query.staffRowId);
        const toReportId = Number(req.query.toReportId);
        const newName = String(req.query.newName || "");
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        if (!staffRowId || !toReportId) {
          return res.status(400).json({ error: "staffRowId, toReportId 필요" });
        }
        const [srcRows]: any = await conn.query(
          `SELECT s.*, r.branchId AS fromBranchId, r.date AS fromDate FROM staffIncentives s JOIN tableReports r ON r.id = s.tableReportId WHERE s.id = ? LIMIT 1`,
          [staffRowId]
        );
        const src = srcRows[0];
        if (!src) return res.json({ mode, result: "staffRowId 기록 없음" });
        const [dstRep]: any = await conn.query(`SELECT id, branchId, date FROM tableReports WHERE id = ? LIMIT 1`, [toReportId]);
        const dst = dstRep[0];
        if (!dst) return res.json({ mode, result: "toReportId 테이블기록 없음" });
        const finalName = newName || src.staffName;
        const [dstStaff]: any = await conn.query(
          `SELECT id, staffName, staffType, workStart, workEnd, sortOrder FROM staffIncentives WHERE tableReportId = ? ORDER BY sortOrder, id`,
          [toReportId]
        );
        if (dstStaff.some((x: any) => x.staffName === finalName)) {
          return res.json({ mode, result: "대상 기록에 같은 이름이 이미 있어 중단", dstStaff });
        }
        const nextSort = dstStaff.reduce((m: number, x: any) => Math.max(m, Number(x.sortOrder || 0)), 0) + 1;
        const plan = {
          move: { staffRowId, name: src.staffName, type: src.staffType, workStart: src.workStart, workEnd: src.workEnd,
                  glassCount: src.glassCount, bottleCount: src.bottleCount, salesIncentive: src.salesIncentive },
          from: { reportId: src.tableReportId, branchId: src.fromBranchId, date: src.fromDate },
          to: { reportId: dst.id, branchId: dst.branchId, date: dst.date, newName: finalName, newSortOrder: nextSort },
          targetStaffBefore: dstStaff,
        };
        if (!dryrun) {
          await conn.query(
            `UPDATE staffIncentives SET tableReportId = ?, staffName = ?, sortOrder = ? WHERE id = ?`,
            [toReportId, finalName, nextSort, staffRowId]
          );
        }
        return res.json({ mode, applied: !dryrun, plan });
      }

      if (mode === "renamestaffrecords") {
        // 이미 저장된 기록의 직원 이름을 한꺼번에 바꿈. 기본은 미리보기(dryrun=1).
        // 사용: &branchId=1&from=시현(이주현)&to=시현(이시현)&dryrun=1  (실제 적용은 dryrun=0)
        const branchId = Number(req.query.branchId);
        const from = String(req.query.from || "");
        const to = String(req.query.to || "");
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        if (!Number.isInteger(branchId) || !from || !to || from === to) {
          return res.status(400).json({ error: "branchId, from, to 필요 (from과 to는 달라야 함)" });
        }
        const [cnt]: any = await conn.query(
          `SELECT COUNT(*) AS n, MIN(r.date) AS firstDate, MAX(r.date) AS lastDate FROM staffIncentives s JOIN tableReports r ON r.id = s.tableReportId WHERE r.branchId = ? AND s.staffName = ?`,
          [branchId, from]
        );
        const [already]: any = await conn.query(
          `SELECT COUNT(*) AS n FROM staffIncentives s JOIN tableReports r ON r.id = s.tableReportId WHERE r.branchId = ? AND s.staffName = ?`,
          [branchId, to]
        );
        // 같은 날 같은 보고서에 두 이름이 모두 있으면 합쳐질 수 있으므로 알려줌
        const [dups]: any = await conn.query(
          `SELECT COUNT(*) AS n FROM staffIncentives a JOIN staffIncentives b ON a.tableReportId = b.tableReportId AND a.staffName = ? AND b.staffName = ? JOIN tableReports r ON r.id = a.tableReportId WHERE r.branchId = ?`,
          [from, to, branchId]
        );
        const result: any = { mode, applied: false, branchId, from, to, 바뀔인센기록: Number(cnt[0].n), 기간: `${cnt[0].firstDate ?? "-"} ~ ${cnt[0].lastDate ?? "-"}`, 이미_to이름으로_저장된기록: Number(already[0].n), 같은보고서에_두이름_함께: Number(dups[0].n) };
        const checkTables = ["attendanceChecks", "attendanceMarks"];
        for (const t of checkTables) {
          try {
            const [c]: any = await conn.query(`SELECT COUNT(*) AS n FROM ${t} WHERE branchId = ? AND staffName = ?`, [branchId, from]);
            result[`바뀔_${t}`] = Number(c[0].n);
          } catch { result[`바뀔_${t}`] = "표 없음"; }
        }
        if (!dryrun && Number(dups[0].n) === 0) {
          await conn.query(`UPDATE staffIncentives s JOIN tableReports r ON r.id = s.tableReportId SET s.staffName = ? WHERE r.branchId = ? AND s.staffName = ?`, [to, branchId, from]);
          for (const t of checkTables) {
            try { await conn.query(`UPDATE IGNORE ${t} SET staffName = ? WHERE branchId = ? AND staffName = ?`, [to, branchId, from]); } catch { /* 표 없음 */ }
          }
          result.applied = true;
        } else if (!dryrun) {
          result.중단 = "같은 보고서에 두 이름이 함께 있어 적용하지 않았습니다.";
        }
        return res.json(result);
      }

      if (mode === "setstaffdrinks") {
        // 직원 인센(잔/맥주) 개수를 지정한 값으로 맞춤. 기본은 미리보기(dryrun=1).
        // 사용: &rows=11311970:6:1,11311972:3,11311971:2&dryrun=1  (형식 id:잔수[:맥주수], 실제 적용은 dryrun=0)
        // 병 개수는 건드리지 않음. 실행 후: 해당 날짜 테이블기록 화면에서 [저장]을 눌러 정산 재계산할 것
        const rowsParam = String(req.query.rows || "");
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        const targets = rowsParam.split(",").map((t) => t.trim()).filter(Boolean).map((t) => {
          const [id, glass, beer] = t.split(":");
          return { id: Number(id), glass: Number(glass), beer: beer === undefined || beer === "" ? null : Number(beer) };
        });
        if (!targets.length || targets.some((t) => !t.id || Number.isNaN(t.glass) || (t.beer !== null && Number.isNaN(t.beer)))) {
          return res.status(400).json({ error: "rows 필요. 형식: id:잔수[:맥주수],id:잔수 ..." });
        }
        const plan: any[] = [];
        for (const t of targets) {
          const [found]: any = await conn.query(
            `SELECT s.id, s.staffName, s.glassCount, s.bottleCount, s.beerBottleCount, r.branchId, r.date
             FROM staffIncentives s JOIN tableReports r ON r.id = s.tableReportId WHERE s.id = ? LIMIT 1`,
            [t.id]
          );
          const cur = found[0];
          if (!cur) { plan.push({ id: t.id, result: "기록 없음" }); continue; }
          const newBeer = t.beer === null ? Number(cur.beerBottleCount) : t.beer;
          plan.push({
            id: t.id, 지점: cur.branchId, 날짜: cur.date, 이름: cur.staffName,
            잔: `${cur.glassCount} → ${t.glass}`, 병: `${cur.bottleCount} (그대로)`, 맥주: `${cur.beerBottleCount} → ${newBeer}`,
          });
          if (!dryrun) {
            await conn.query(`UPDATE staffIncentives SET glassCount = ?, beerBottleCount = ? WHERE id = ?`, [t.glass, newBeer, t.id]);
          }
        }
        return res.json({ mode, applied: !dryrun, plan });
      }

      if (mode === "fixposchain") {
        // 시제(시작금/마감금) 이어붙이기 보정. from 날짜 "다음 날"부터 연쇄 재계산.
        // apply=1 이 없으면 미리보기만 하고 DB는 바꾸지 않는다.
        const branchIdParam = Number(req.query.branchId);
        const from = String(req.query.from || "");
        const apply = String(req.query.apply || "") === "1";
        if (!branchIdParam || !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
          return res.status(400).json({ error: "branchId, from(YYYY-MM-DD) 필요. 예: mode=fixposchain&branchId=2&from=2026-09-30&key=..." });
        }
        const changes = await cascadeUpdatePosAmounts(branchIdParam, from, !apply);
        return res.json({ mode, branchId: branchIdParam, from, applied: apply, changedDays: changes.length, changes });
      }

      if (mode === "adjustsettlement") {
        const branchIdParam = Number(req.query.branchId);
        const date = String(req.query.date || "");
        const field = String(req.query.field || "");
        const newValue = Number(req.query.newValue);
        const ALLOWED_FIELDS = [
          "rentExpense", "staffWageExpense", "managerWageExpense", "partTimeWageExpense",
          "staffDrinkExpense", "salesIncentiveExpense", "liquorCostExpense", "otherExpense",
        ];
        if (!branchIdParam || !date || !ALLOWED_FIELDS.includes(field) || Number.isNaN(newValue)) {
          return res.status(400).json({ error: "branchId, date, field(허용된 필드명), newValue 필요", allowedFields: ALLOWED_FIELDS });
        }
        const [rows]: any = await conn.query(
          `SELECT id, totalRevenue, commissionExpense, rentExpense, managementFeeExpense,
                  staffWageExpense, managerWageExpense, partTimeWageExpense,
                  staffDrinkExpense, salesIncentiveExpense, liquorCostExpense, otherExpense
           FROM dailySalesRecords WHERE branchId=? AND date=? LIMIT 1`,
          [branchIdParam, date]
        );
        const rec = rows[0];
        if (!rec) return res.json({ mode, result: "no record found" });
        const before = Number(rec[field] || 0);
        const totalExpenses =
          Number(rec.commissionExpense || 0) + (field === "rentExpense" ? newValue : Number(rec.rentExpense || 0)) + Number(rec.managementFeeExpense || 0) +
          (field === "staffWageExpense" ? newValue : Number(rec.staffWageExpense || 0)) +
          (field === "managerWageExpense" ? newValue : Number(rec.managerWageExpense || 0)) +
          (field === "partTimeWageExpense" ? newValue : Number(rec.partTimeWageExpense || 0)) +
          (field === "staffDrinkExpense" ? newValue : Number(rec.staffDrinkExpense || 0)) +
          (field === "salesIncentiveExpense" ? newValue : Number(rec.salesIncentiveExpense || 0)) +
          (field === "liquorCostExpense" ? newValue : Number(rec.liquorCostExpense || 0)) +
          (field === "otherExpense" ? newValue : Number(rec.otherExpense || 0));
        const netProfit = Number(rec.totalRevenue || 0) - totalExpenses;
        await conn.query(
          `UPDATE dailySalesRecords SET ${field} = ?, totalExpenses = ?, netProfit = ? WHERE id = ?`,
          [String(newValue), String(totalExpenses), String(netProfit), rec.id]
        );
        return res.json({ mode, branchId: branchIdParam, date, field, before, after: newValue, totalExpenses, netProfit });
      }

      if (mode === "recalcliquorcost") {
        // 지정 지점/날짜들의 정산 주류원가(liquorCostExpense)를 현재 출고 기록 기준으로 재계산
        // 사용: &branchId=2&dates=2026-07-16,2026-07-24&dryrun=1
        const branchIdParam = Number(req.query.branchId);
        const dates = String(req.query.dates || "").split(",").map(x => x.trim()).filter(Boolean);
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        if (!branchIdParam || !dates.length) return res.status(400).json({ error: "branchId, dates(콤마구분) 필요. dryrun=0 으로 실제 실행" });
        const changes: any[] = [];
        for (const date of dates) {
          const [outRows]: any = await conn.query(
            `SELECT totalCost FROM liquorStockMovements WHERE branchId=? AND date=? AND type='OUT'`, [branchIdParam, date]);
          const newLiquorCost = (Array.isArray(outRows) ? outRows : []).reduce((a: number, r: any) => a + Number(r.totalCost || 0), 0);
          const [recRows]: any = await conn.query(
            `SELECT id, totalRevenue, commissionExpense, rentExpense, managementFeeExpense,
                    staffWageExpense, managerWageExpense, partTimeWageExpense,
                    staffDrinkExpense, salesIncentiveExpense, liquorCostExpense, otherExpense
             FROM dailySalesRecords WHERE branchId=? AND date=? LIMIT 1`, [branchIdParam, date]);
          const rec = recRows?.[0];
          if (!rec) { changes.push({ date, result: "no record" }); continue; }
          const totalExpenses =
            Number(rec.commissionExpense || 0) + Number(rec.rentExpense || 0) + Number(rec.managementFeeExpense || 0) +
            Number(rec.staffWageExpense || 0) + Number(rec.managerWageExpense || 0) + Number(rec.partTimeWageExpense || 0) +
            Number(rec.staffDrinkExpense || 0) + Number(rec.salesIncentiveExpense || 0) + newLiquorCost + Number(rec.otherExpense || 0);
          const netProfit = Number(rec.totalRevenue || 0) - totalExpenses;
          if (!dryrun) {
            await conn.query(`UPDATE dailySalesRecords SET liquorCostExpense=?, totalExpenses=?, netProfit=? WHERE id=?`,
              [String(newLiquorCost), String(totalExpenses), String(netProfit), rec.id]);
          }
          changes.push({ date, liquorCostBefore: Number(rec.liquorCostExpense || 0), liquorCostAfter: newLiquorCost, diff: newLiquorCost - Number(rec.liquorCostExpense || 0), totalExpenses, netProfit });
        }
        return res.json({ mode, dryrun, branchId: branchIdParam, changes });
      }

      if (mode === "fixliquorcost") {
        // 원가 0으로 기록된 특정 품목의 입출고 단가/총액을 소급 수정하고, 영향받는 날짜의 정산 주류원가를 재계산
        // 사용: &branchId=2&itemId=690002&unitCost=110000&dryrun=1
        const branchIdParam = Number(req.query.branchId);
        const itemId = Number(req.query.itemId);
        const unitCost = Number(req.query.unitCost);
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        const force = String(req.query.force ?? "0") === "1"; // force=1: 단가가 0이 아닌 기록도 모두 새 단가로 정정
        if (!branchIdParam || !itemId || !(unitCost > 0)) {
          return res.status(400).json({ error: "branchId, itemId, unitCost(>0) 필요. dryrun=0 으로 실제 실행, force=1 로 전체 기록 정정" });
        }
        const [itemRows]: any = await conn.query(`SELECT id, name, unitCost FROM liquorItems WHERE id=? LIMIT 1`, [itemId]);
        const item = itemRows?.[0];
        if (!item) return res.json({ mode, ok: false, error: "품목 없음" });
        const [mvRows]: any = await conn.query(
          force
            ? `SELECT id, date, type, quantity, unitCost, totalCost FROM liquorStockMovements
               WHERE branchId=? AND liquorItemId=? ORDER BY date, id`
            : `SELECT id, date, type, quantity, unitCost, totalCost FROM liquorStockMovements
               WHERE branchId=? AND liquorItemId=? AND (unitCost IS NULL OR unitCost = 0) ORDER BY date, id`,
          [branchIdParam, itemId]
        );
        const movements: any[] = Array.isArray(mvRows) ? mvRows : [];
        const plannedMovements = movements.map((m: any) => ({
          id: m.id, date: m.date, type: m.type, quantity: Number(m.quantity),
          before: { unitCost: Number(m.unitCost || 0), totalCost: Number(m.totalCost || 0) },
          after: { unitCost, totalCost: Math.abs(Number(m.quantity)) * unitCost },
        }));
        const affectedDates = Array.from(new Set(movements.filter((m: any) => m.type === "OUT").map((m: any) => String(m.date))));

        if (!dryrun) {
          await conn.query(`UPDATE liquorItems SET unitCost=? WHERE id=?`, [String(unitCost), itemId]);
          for (const pm of plannedMovements) {
            await conn.query(`UPDATE liquorStockMovements SET unitCost=?, totalCost=? WHERE id=?`,
              [String(pm.after.unitCost), String(pm.after.totalCost), pm.id]);
          }
        }

        const settlementChanges: any[] = [];
        for (const date of affectedDates) {
          const [outRows]: any = await conn.query(
            `SELECT quantity, unitCost, totalCost FROM liquorStockMovements WHERE branchId=? AND date=? AND type='OUT'`,
            [branchIdParam, date]
          );
          const newLiquorCost = (Array.isArray(outRows) ? outRows : []).reduce((sum: number, r: any) => {
            // dryrun 시에는 아직 DB가 안 바뀌었으므로 이 품목분은 계획값으로 대체
            return sum + Number(r.totalCost || 0);
          }, 0) + (dryrun
            ? plannedMovements.filter(pm => pm.type === "OUT" && String(pm.date) === date)
                .reduce((a, pm) => a + (pm.after.totalCost - pm.before.totalCost), 0)
            : 0);
          const [recRows]: any = await conn.query(
            `SELECT id, totalRevenue, commissionExpense, rentExpense, managementFeeExpense,
                    staffWageExpense, managerWageExpense, partTimeWageExpense,
                    staffDrinkExpense, salesIncentiveExpense, liquorCostExpense, otherExpense
             FROM dailySalesRecords WHERE branchId=? AND date=? LIMIT 1`,
            [branchIdParam, date]
          );
          const rec = recRows?.[0];
          if (!rec) { settlementChanges.push({ date, result: "no record" }); continue; }
          const totalExpenses =
            Number(rec.commissionExpense || 0) + Number(rec.rentExpense || 0) + Number(rec.managementFeeExpense || 0) +
            Number(rec.staffWageExpense || 0) + Number(rec.managerWageExpense || 0) + Number(rec.partTimeWageExpense || 0) +
            Number(rec.staffDrinkExpense || 0) + Number(rec.salesIncentiveExpense || 0) + newLiquorCost + Number(rec.otherExpense || 0);
          const netProfit = Number(rec.totalRevenue || 0) - totalExpenses;
          if (!dryrun) {
            await conn.query(`UPDATE dailySalesRecords SET liquorCostExpense=?, totalExpenses=?, netProfit=? WHERE id=?`,
              [String(newLiquorCost), String(totalExpenses), String(netProfit), rec.id]);
          }
          settlementChanges.push({ date, liquorCostBefore: Number(rec.liquorCostExpense || 0), liquorCostAfter: newLiquorCost, totalExpenses, netProfit });
        }
        return res.json({ mode, dryrun, force, item: { id: item.id, name: item.name, unitCostBefore: Number(item.unitCost || 0), unitCostAfter: unitCost },
          movementsUpdated: plannedMovements.length, movements: plannedMovements, settlementChanges });
      }

      if (mode === "checkreport") {
        const branchIdParam = req.query.branchId;
        const dates = String(req.query.dates || "2026-07-11,2026-07-13").split(",");
        const results: any[] = [];
        for (const date of dates) {
          const [reports]: any = branchIdParam
            ? await conn.query(
                `SELECT id, branchId, date, teamCount, notes, cashAmount, cardAmount, createdAt, updatedAt FROM tableReports WHERE branchId=? AND date=?`,
                [Number(branchIdParam), date]
              )
            : await conn.query(
                `SELECT id, branchId, date, teamCount, notes, cashAmount, cardAmount, createdAt, updatedAt FROM tableReports WHERE date=?`,
                [date]
              );
          const reportsArr = Array.isArray(reports) ? reports : [];
          const perReport: any[] = [];
          for (const r of reportsArr) {
            const [it]: any = await conn.query(`SELECT id, tableNumber, amount, memo FROM tableItems WHERE tableReportId=?`, [r.id]);
            perReport.push({ ...r, itemsCount: it.length });
          }
          results.push({ date, reportsFound: reportsArr.length, reports: perReport });
        }
        return res.json({ mode, branchIdParam: branchIdParam ?? "ALL", results });
      }

      if (mode === "movetablereport") {
        // 잘못된 날짜로 저장된 테이블 리포트를 올바른 날짜로 이동
        //   (1) 대상 날짜에 있는 빈 껍데기 리포트(+ tableItems / staffIncentives) 삭제
        //   (2) 원본 리포트의 date를 대상 날짜로 변경
        //   (3) [선택, deleteFromDsr=1일 때만] 원본 날짜의 dailySalesRecords 삭제 (매출보고 입력값이 있으면 차단)
        //   tableItems / staffIncentives는 tableReportId로 연결되어 있어 리포트 날짜만 바꾸면 함께 이동됨
        // 사용: &reportId=10380307&shellId=10380305&toDate=2026-09-11&dryrun=1 [&deleteFromDsr=1]
        // 실행 후: 대상 날짜 테이블기록 화면을 열고 [저장]을 눌러 정산/누적금을 재계산할 것
        const reportIdParam = Number(req.query.reportId);
        const shellIdParam = Number(req.query.shellId);
        const toDate = String(req.query.toDate || "");
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        const deleteFromDsr = String(req.query.deleteFromDsr ?? "0") === "1";
        // 껍데기에 남은 중간 저장본 출근자 기록을 버릴 때: ID를 정확히 모두 나열해야만 허용
        const dropShellIncentives = String(req.query.dropShellIncentives || "").split(",").map(x => Number(x.trim())).filter(n => n > 0);
        if (!reportIdParam || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
          return res.status(400).json({ error: "reportId, toDate(YYYY-MM-DD) 필요 (shellId는 대상 날짜에 껍데기가 있을 때만). dryrun=0 으로 실제 실행" });
        }
        const [rRows]: any = await conn.query(`SELECT * FROM tableReports WHERE id=?`, [reportIdParam]);
        const [sRows]: any = shellIdParam ? await conn.query(`SELECT * FROM tableReports WHERE id=?`, [shellIdParam]) : [[]];
        const report = rRows?.[0];
        // shellId 없이 호출하면 껍데기 없음(대상 날짜 비어 있음)으로 처리. 대상 날짜에 리포트가 있으면 아래 otherOnTo 점검에서 차단됨
        const shell = sRows?.[0] ?? { id: 0, branchId: report?.branchId, date: toDate };
        if (!report || (shellIdParam && !sRows?.[0])) return res.json({ mode, ok: false, error: "리포트 없음", reportFound: !!report, shellFound: !!sRows?.[0] });
        const fromDate = String(report.date);
        const branchIdParam = Number(report.branchId);

        const [reportItems]: any = await conn.query(`SELECT id, tableNumber, amount, paymentMethod FROM tableItems WHERE tableReportId=? ORDER BY sortOrder, id`, [report.id]);
        const [reportInc]: any = await conn.query(`SELECT id, staffName, staffType, glassCount, bottleCount, workStart, workEnd, wageExempt FROM staffIncentives WHERE tableReportId=? ORDER BY sortOrder, id`, [report.id]);
        const [shellItems]: any = await conn.query(`SELECT id, tableNumber, amount, paymentMethod, memo FROM tableItems WHERE tableReportId=?`, [shell.id]);
        const [shellInc]: any = await conn.query(`SELECT id, staffName, staffType, glassCount, bottleCount FROM staffIncentives WHERE tableReportId=?`, [shell.id]);
        const [otherOnTo]: any = await conn.query(`SELECT id FROM tableReports WHERE branchId=? AND date=? AND id NOT IN (?, ?)`, [branchIdParam, toDate, report.id, shell.id]);
        const [dsrRows]: any = await conn.query(
          `SELECT id, date, cash, card, cashTotal, cardTotal, posStartAmount, posEndAmount, cashDeposit, expenses,
                  paymentChangeAmount, totalRevenue, staffWageExpense, managerWageExpense, partTimeWageExpense,
                  staffDrinkExpense, salesIncentiveExpense, liquorCostExpense, totalExpenses, netProfit, staffCount, partTimeCount
           FROM dailySalesRecords WHERE branchId=? AND date IN (?, ?) ORDER BY date`, [branchIdParam, toDate, fromDate]);
        const [mvRows]: any = await conn.query(
          `SELECT id, date, liquorItemId, type, quantity, totalCost, memo, createdAt FROM liquorStockMovements WHERE branchId=? AND date IN (?, ?) ORDER BY date, id`,
          [branchIdParam, toDate, fromDate]);

        const fromDsr = (dsrRows as any[]).find(r => String(r.date) === fromDate) ?? null;
        const parseExp = (v: any) => { try { return Array.isArray(v) ? v : JSON.parse(v || "[]"); } catch { return []; } };
        const fromDsrUserInputs = fromDsr ? {
          posEndAmount: Number(fromDsr.posEndAmount || 0),
          cashDeposit: Number(fromDsr.cashDeposit || 0),
          paymentChangeAmount: Number(fromDsr.paymentChangeAmount || 0),
          expensesCount: parseExp(fromDsr.expenses).length,
        } : null;

        // 안전 점검 — 하나라도 걸리면 실행하지 않음
        const blockers: string[] = [];
        if (Number(shell.branchId) !== branchIdParam) blockers.push("두 리포트의 branchId가 다름");
        if (String(shell.date) !== toDate) blockers.push(`껍데기 리포트 날짜(${shell.date})가 toDate(${toDate})와 다름`);
        if (fromDate === toDate) blockers.push("원본 리포트가 이미 toDate임");
        const shellAmount = (shellItems as any[]).reduce((a, it) => a + Number(it.amount || 0), 0);
        if (shellAmount !== 0) blockers.push(`껍데기 리포트에 금액이 있음(${shellAmount}) — 껍데기가 아님`);
        const shellIncIds = (shellInc as any[]).map(i => Number(i.id)).sort((a, b) => a - b);
        const dropIds = Array.from(new Set(dropShellIncentives)).sort((a, b) => a - b);
        const dropMatches = shellIncIds.length === dropIds.length && shellIncIds.every((v, i) => v === dropIds[i]);
        if (shellIncIds.length > 0 && !dropMatches) {
          blockers.push(`껍데기 리포트에 출근자 ${shellIncIds.length}명 기록 있음(${shellIncIds.join(",")}) — 버리려면 dropShellIncentives에 이 ID를 정확히 모두 지정`);
        }
        if ((otherOnTo as any[]).length > 0) blockers.push(`toDate에 다른 리포트도 있음: ${(otherOnTo as any[]).map(r => r.id).join(",")}`);
        if (deleteFromDsr && fromDsrUserInputs && (fromDsrUserInputs.posEndAmount || fromDsrUserInputs.cashDeposit || fromDsrUserInputs.paymentChangeAmount || fromDsrUserInputs.expensesCount)) {
          blockers.push(`${fromDate} 매출기록에 매출보고 입력값(시제마감/시제입금/지출 등)이 있어 삭제하면 유실됨 — 별도 처리 필요`);
        }

        const plan = {
          deleteShell: { tableReportId: shell.id, tableItems: (shellItems as any[]).map(i => i.id), staffIncentives: (shellInc as any[]).map(i => i.id) },
          moveReport: { id: report.id, from: fromDate, to: toDate },
          deleteDailySalesRecord: deleteFromDsr && fromDsr ? { id: fromDsr.id, date: fromDate } : null,
        };
        const preview = {
          branchId: branchIdParam,
          report: { id: report.id, date: report.date, teamCount: report.teamCount, cashAmount: report.cashAmount, cardAmount: report.cardAmount, updatedAt: report.updatedAt,
            itemsCount: (reportItems as any[]).length, items: reportItems, incentives: reportInc },
          shell: { id: shell.id, date: shell.date, createdAt: shell.createdAt, updatedAt: shell.updatedAt, items: shellItems, incentives: shellInc },
          dailySalesRecords: dsrRows,
          fromDsrUserInputs,
          liquorStockMovements: mvRows,
        };

        if (dryrun || blockers.length) {
          return res.json({ mode, dryrun, deleteFromDsr, ok: blockers.length === 0, blockers, plan, preview,
            next: blockers.length ? "차단 사유 해결 전에는 실행 불가" : "확인 후 dryrun=0 으로 실행" });
        }

        await conn.beginTransaction();
        try {
          if (shell.id) {
            await conn.query(`DELETE FROM tableItems WHERE tableReportId=?`, [shell.id]);
            await conn.query(`DELETE FROM staffIncentives WHERE tableReportId=?`, [shell.id]);
            await conn.query(`DELETE FROM tableReports WHERE id=?`, [shell.id]);
          }
          await conn.query(`UPDATE tableReports SET date=? WHERE id=?`, [toDate, report.id]);
          if (deleteFromDsr && fromDsr) await conn.query(`DELETE FROM dailySalesRecords WHERE id=?`, [fromDsr.id]);
          await conn.commit();
        } catch (e) {
          await conn.rollback();
          throw e;
        }
        const [after]: any = await conn.query(`SELECT id, branchId, date FROM tableReports WHERE branchId=? AND date IN (?, ?)`, [branchIdParam, toDate, fromDate]);
        return res.json({ mode, dryrun: false, ok: true, applied: plan, tableReportsAfter: after,
          next: `${toDate} 테이블기록 화면을 열어 [저장]을 눌러 정산·누적금을 재계산하세요` });
      }

      if (mode === "liquorcostcheck") {
        try {
          const branchId = Number(req.query.branchId) || 6;
          const date = String(req.query.date || new Date().toISOString().slice(0, 10));
          const { calculateLiquorCostExpense } = await import("./_core/settlementCalculations");
          const cost = await calculateLiquorCostExpense(branchId, date);
          const [rec]: any = await conn.query(
            `SELECT liquorCostExpense, totalExpenses, netProfit, totalRevenue FROM dailySalesRecords WHERE branchId=? AND date=?`,
            [branchId, date]
          );
          return res.json({ mode, branchId, date, calculatedCost: cost, dbRecord: rec?.[0] ?? null });
        } catch (e: any) {
          return res.json({ mode, ok: false, error: (e?.message ?? String(e)).slice(0, 500) });
        }
      }

      if (mode === "geminicheck") {
        try {
          const { invokeLLM } = await import("./_core/llm");
          const start = Date.now();
          const resp = await invokeLLM({
            messages: [{ role: "user", content: "hi, reply with just OK" }],
          });
          return res.json({
            mode,
            ok: true,
            elapsedMs: Date.now() - start,
            reply: resp.choices?.[0]?.message?.content ?? null,
          });
        } catch (e: any) {
          return res.json({
            mode,
            ok: false,
            error: (e?.message ?? String(e)).slice(0, 500),
          });
        }
      }

      if (mode === "accountscheck") {
        const [rows] = await conn.query(
          `SELECT id, loginId, role, branchId FROM storeAccounts ORDER BY loginId`
        );
        return res.json({ mode, rows });
      }

      if (mode === "fixliquor0721") {
        // [1회성 데이터 수정] 대치점(branchId=2) 7/21 정산에 남아있던 유령 주류원가(889000) 제거
        //   실제 출고기록 없음(calculatedCost=0) 확인됨. 이 값만 0으로 되돌리고 totalExpenses/netProfit 재계산.
        const [rows] = await conn.query(
          `SELECT id, liquorCostExpense, totalExpenses, netProfit FROM dailySalesRecords WHERE branchId = 2 AND date = '2026-07-21' LIMIT 1`
        );
        const rec = (rows as any[])[0];
        if (!rec) return res.json({ mode, result: "no record found, nothing to fix" });
        const liquorCost = Number(rec.liquorCostExpense || 0);
        const newTotalExpenses = Number(rec.totalExpenses || 0) - liquorCost;
        const newNetProfit = Number(rec.netProfit || 0) + liquorCost;
        await conn.query(
          `UPDATE dailySalesRecords SET liquorCostExpense = '0', totalExpenses = ?, netProfit = ? WHERE id = ?`,
          [String(newTotalExpenses), String(newNetProfit), rec.id]
        );
        return res.json({ mode, result: "fixed", before: rec, after: { liquorCostExpense: "0", totalExpenses: String(newTotalExpenses), netProfit: String(newNetProfit) } });
      }

      if (mode === "dupitems") {
        const [rows] = await conn.query(
          `SELECT name, COUNT(*) as cnt, GROUP_CONCAT(id) as ids
           FROM liquorItems
           GROUP BY name
           HAVING cnt > 1`
        );
        return res.json({ mode, duplicates: rows });
      }

      if (mode === "zerohiddenstock") {
        // 지정 지점에서 숨김(삭제) 처리된 품목의 재고 중 0이 아닌 것을 0으로 정리. 기본은 미리보기(dryrun=1).
        // 사용: &branchId=2&dryrun=1  (실제 실행은 dryrun=0). 입출고 기록/품목/숨김 상태는 건드리지 않음.
        const b = Number(req.query.branchId);
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        if (!b) return res.status(400).json({ error: "branchId 필요" });
        const [rows]: any = await conn.query(
          `SELECT inv.id, inv.liquorItemId, li.name, inv.currentStock
           FROM liquorInventories inv
           JOIN liquorHiddenItems h ON h.branchId = inv.branchId AND h.liquorItemId = inv.liquorItemId
           LEFT JOIN liquorItems li ON li.id = inv.liquorItemId
           WHERE inv.branchId = ? AND inv.currentStock <> 0`, [b]);
        const targets = Array.isArray(rows) ? rows : [];
        if (!dryrun) {
          for (const r of targets) {
            await conn.query(`UPDATE liquorInventories SET currentStock = 0 WHERE id = ?`, [r.id]);
            try { await conn.query(`INSERT INTO liquorStockAudit (branchId, liquorItemId, prevStock, nextStock, source) VALUES (?,?,?,?,?)`, [b, r.liquorItemId, Number(r.currentStock), 0, "zerohiddenstock"]); } catch {}
          }
        }
        return res.json({ mode, branchId: b, applied: !dryrun, 대상수: targets.length, 대상: targets.map((r: any) => ({ 품목번호: r.liquorItemId, 이름: r.name, 현재재고: r.currentStock, 변경후: 0 })) });
      }

      if (mode === "movemovement") {
        // 잘못된 품목으로 저장된 입출고 기록 한 건을 올바른 품목으로 옮기고, 두 품목의 재고를 지정값으로 맞춘다. 기본은 미리보기(dryrun=1).
        // 사용: &movementId=12872758&toItemId=450001&qty=2&fromStock=0&toStock=0&dryrun=1  (실제 실행은 dryrun=0)
        //   qty: 옮긴 뒤 수량(양수, 방향은 기존 기록 유지). 생략하면 기존 수량 유지
        //   fromStock/toStock: 옛 품목/새 품목의 최종 재고. 둘 다 필수(실수 방지)
        // 실행 후: 해당 날짜 정산 주류원가는 mode=recalcliquorcost 로 재계산할 것
        const movementId = Number(req.query.movementId);
        const toItemId = Number(req.query.toItemId);
        const hasQty = req.query.qty !== undefined && req.query.qty !== "";
        const qtyParam = Number(req.query.qty);
        const fromStock = Number(req.query.fromStock);
        const toStock = Number(req.query.toStock);
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        if (!movementId || !toItemId || req.query.fromStock === undefined || req.query.toStock === undefined
            || Number.isNaN(fromStock) || Number.isNaN(toStock) || (hasQty && !(qtyParam > 0))) {
          return res.status(400).json({ error: "movementId, toItemId, fromStock, toStock 필요(qty는 선택, 양수)" });
        }
        const [mvRows]: any = await conn.query(`SELECT * FROM liquorStockMovements WHERE id=? LIMIT 1`, [movementId]);
        const mv = mvRows[0];
        if (!mv) return res.json({ mode, result: "movementId 기록 없음" });
        if (Number(mv.liquorItemId) === toItemId) return res.json({ mode, result: "이미 해당 품목입니다" });
        const [toItemRows]: any = await conn.query(`SELECT id, name, unitCost FROM liquorItems WHERE id=? LIMIT 1`, [toItemId]);
        const [fromItemRows]: any = await conn.query(`SELECT id, name FROM liquorItems WHERE id=? LIMIT 1`, [mv.liquorItemId]);
        const toItem = toItemRows[0];
        if (!toItem) return res.json({ mode, result: "toItemId 품목 없음" });
        const [fromInv]: any = await conn.query(`SELECT id, currentStock FROM liquorInventories WHERE branchId=? AND liquorItemId=?`, [mv.branchId, mv.liquorItemId]);
        const [toInv]: any = await conn.query(`SELECT id, currentStock FROM liquorInventories WHERE branchId=? AND liquorItemId=?`, [mv.branchId, toItemId]);
        const sign = Number(mv.quantity) < 0 ? -1 : 1;
        const newQty = hasQty ? sign * qtyParam : Number(mv.quantity);
        const newTotalCost = Math.abs(newQty) * Number(toItem.unitCost || 0);
        const plan = {
          movement: { id: mv.id, branchId: mv.branchId, date: mv.date, type: mv.type,
            before: { itemId: mv.liquorItemId, itemName: fromItemRows[0]?.name, quantity: mv.quantity, totalCost: mv.totalCost },
            after: { itemId: toItemId, itemName: toItem.name, quantity: newQty, unitCost: toItem.unitCost, totalCost: newTotalCost } },
          옛품목재고: { 행: fromInv, 변경후: fromStock },
          새품목재고: { 행: toInv, 변경후: toStock },
        };
        if (!dryrun) {
          await conn.query(`UPDATE liquorStockMovements SET liquorItemId=?, quantity=?, unitCost=?, totalCost=? WHERE id=?`,
            [toItemId, String(newQty), String(toItem.unitCost || 0), String(newTotalCost), movementId]);
          for (const [rows, itemId, stock] of [[fromInv, mv.liquorItemId, fromStock], [toInv, toItemId, toStock]] as any[]) {
            const prev = Number(rows?.[0]?.currentStock || 0);
            if (rows?.[0]) {
              await conn.query(`UPDATE liquorInventories SET currentStock=? WHERE id=?`, [String(stock), rows[0].id]);
            } else {
              await conn.query(`INSERT INTO liquorInventories (branchId, liquorItemId, currentStock) VALUES (?,?,?)`, [mv.branchId, itemId, String(stock)]);
            }
            try { await conn.query(`INSERT INTO liquorStockAudit (branchId, liquorItemId, prevStock, nextStock, source) VALUES (?,?,?,?,?)`, [mv.branchId, itemId, prev, stock, "movemovement"]); } catch {}
          }
        }
        return res.json({ mode, applied: !dryrun, plan });
      }

      if (mode === "stockaudit") {
        // [읽기 전용] 특정 지점/품목의 재고 행, 재고 변경 이력(audit), 입출고 기록을 최근순으로 조회
        // 사용: &branchId=2&itemId=450001&days=14
        const b = Number(req.query.branchId);
        const itemId = Number(req.query.itemId);
        const days = Math.min(Number(req.query.days) || 14, 120);
        if (!b || !itemId) return res.status(400).json({ error: "branchId, itemId 필요" });
        const [inv]: any = await conn.query(
          `SELECT id, currentStock, updatedAt FROM liquorInventories WHERE branchId=? AND liquorItemId=?`, [b, itemId]);
        const [audit]: any = await conn.query(
          `SELECT id, prevStock, nextStock, source, accountId, createdAt FROM liquorStockAudit
           WHERE branchId=? AND liquorItemId=? AND createdAt >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY id DESC LIMIT 60`, [b, itemId, days]);
        const [mv]: any = await conn.query(
          `SELECT id, date, type, quantity, createdAt FROM liquorStockMovements
           WHERE branchId=? AND liquorItemId=? AND createdAt >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY id DESC LIMIT 60`, [b, itemId, days]);
        const [nm]: any = await conn.query(`SELECT id, name FROM liquorItems WHERE name = (SELECT name FROM liquorItems WHERE id=?)`, [itemId]);
        return res.json({ mode, branchId: b, itemId, 같은이름품목들: nm, 재고행: inv, 재고변경이력: audit, 입출고기록: mv });
      }

      if (mode === "recentmoves") {
        const [rows] = await conn.query(
          `SELECT m.id, m.branchId, b.name AS branchName, m.liquorItemId, li.name AS itemName,
                  m.type, m.quantity, m.createdAt,
                  inv.currentStock AS currentStockNow
           FROM liquorStockMovements m
           LEFT JOIN branches b ON b.id = m.branchId
           LEFT JOIN liquorItems li ON li.id = m.liquorItemId
           LEFT JOIN liquorInventories inv ON inv.branchId = m.branchId AND inv.liquorItemId = m.liquorItemId
           ORDER BY m.createdAt DESC
           LIMIT 15`
        );
        return res.json({ mode, rows });
      }

      if (mode === "invcheck") {
        const [dupes] = await conn.query(
          `SELECT branchId, liquorItemId, COUNT(*) as cnt, GROUP_CONCAT(id) as ids, GROUP_CONCAT(currentStock) as stocks
           FROM liquorInventories
           GROUP BY branchId, liquorItemId
           HAVING cnt > 1
           ORDER BY branchId`
        );
        const [branch1Count]: any = await conn.query(
          `SELECT COUNT(*) as c FROM liquorInventories WHERE branchId = 1`
        );
        return res.json({ mode, duplicates: dupes, branch1TotalRows: branch1Count?.[0]?.c });
      }

      if (mode === "aicheck") {
        const key = process.env.OPENAI_API_KEY || "";
        const gkey = process.env.GEMINI_API_KEY || "";
        return res.json({
          mode,
          openaiKeySet: !!key,
          openaiKeyPrefix: key ? key.slice(0, 8) + "..." : null,
          geminiKeySet: !!gkey,
          geminiKeyPrefix: gkey ? gkey.slice(0, 8) + "..." : null,
          activeProvider: gkey ? "gemini" : key ? "openai" : "none",
        });
      }

      if (mode === "staffcheck") {
        const [rows] = await conn.query(
          `SELECT si.id, si.staffName, si.staffType, si.workStart, si.workEnd,
                  tr.date, tr.branchId
           FROM staffIncentives si
           JOIN tableReports tr ON tr.id = si.tableReportId
           WHERE tr.branchId = 2 AND tr.date BETWEEN '2026-06-29' AND '2026-07-05'
             AND si.staffName IN ('유주','가을')
           ORDER BY tr.date, si.staffName`
        );
        return res.json({ mode, rows });
      }

      if (mode === "julymanagerfix") {
        // 1회성: 대치점(branchId=2) 7월 아름 점장 일급을 318,182원으로 일괄 재계산
        // (매니저 월급÷근무일수 자동계산 대신, 실제 출근한 25일에 고정 일급 적용)
        const branchIdParam = 2;
        const dailyWage = 318182;
        const julyDates = [
          "2026-07-01","2026-07-02","2026-07-03","2026-07-04",
          "2026-07-06","2026-07-07","2026-07-08","2026-07-09","2026-07-10","2026-07-11",
          "2026-07-13","2026-07-14","2026-07-15","2026-07-16","2026-07-17",
          "2026-07-20","2026-07-21","2026-07-22","2026-07-23","2026-07-24",
          "2026-07-27","2026-07-28","2026-07-29","2026-07-30","2026-07-31",
        ];
        const results: any[] = [];
        for (const date of julyDates) {
          const [rows]: any = await conn.query(
            `SELECT id, totalRevenue, commissionExpense, rentExpense, managementFeeExpense,
                    staffWageExpense, managerWageExpense, partTimeWageExpense,
                    staffDrinkExpense, salesIncentiveExpense, liquorCostExpense, otherExpense
             FROM dailySalesRecords WHERE branchId=? AND date=? LIMIT 1`,
            [branchIdParam, date]
          );
          const rec = rows[0];
          if (!rec) { results.push({ date, result: "no record found" }); continue; }
          const before = Number(rec.managerWageExpense || 0);
          const totalExpenses =
            Number(rec.commissionExpense || 0) + Number(rec.rentExpense || 0) + Number(rec.managementFeeExpense || 0) +
            Number(rec.staffWageExpense || 0) + dailyWage + Number(rec.partTimeWageExpense || 0) +
            Number(rec.staffDrinkExpense || 0) + Number(rec.salesIncentiveExpense || 0) +
            Number(rec.liquorCostExpense || 0) + Number(rec.otherExpense || 0);
          const netProfit = Number(rec.totalRevenue || 0) - totalExpenses;
          await conn.query(
            `UPDATE dailySalesRecords SET managerWageExpense = ?, totalExpenses = ?, netProfit = ? WHERE id = ?`,
            [String(dailyWage), String(totalExpenses), String(netProfit), rec.id]
          );
          results.push({ date, before, after: dailyWage });
        }
        return res.json({ mode, branchId: branchIdParam, dailyWage, count: results.length, results });
      }

      if (mode === "wagecheck") {
        // 읽기 전용: 전 지점 재직자의 개인 단가 입력 현황. 비어 있는(0) 사람을 따로 모아 보여준다. DB는 바꾸지 않는다.
        const TYPE_LABEL: Record<string, string> = { staff: "직원", parttime: "알바", manager: "점장", deputy: "매니저" };
        const [rows]: any = await conn.query(
          `SELECT s.branchId, b.name AS branchName, s.alias, s.realName, s.staffType, s.personalWage
           FROM branchStaff s LEFT JOIN branches b ON b.id = s.branchId
           WHERE s.active = 1 ORDER BY s.branchId, s.staffType, s.id`);
        const byBranch: Record<string, string[]> = {};
        const empty: string[] = [];
        for (const r of rows as any[]) {
          const k = String(r.branchName ?? r.branchId);
          const w = Number(r.personalWage || 0);
          const label = TYPE_LABEL[r.staffType] ?? r.staffType;
          (byBranch[k] ??= []).push(`${r.alias}(${r.realName}) ${label} ${w > 0 ? w : "비어있음"}`);
          if (w <= 0) empty.push(`${k}: ${r.alias}(${r.realName}) ${label}`);
        }
        return res.json({ mode, total: (rows as any[]).length, emptyCount: empty.length, empty, byBranch });
      }

      if (mode === "bulkpersonalwage") {
        // 직원관리(branchStaff)에서 개인 단가가 비어 있는(0) 재직자에게만 구분별 단가를 일괄 입력한다.
        //   알바=parttime(시급), 직원=staff(일급), 매니저=deputy(일급). 점장(manager)은 건드리지 않는다.
        //   이미 단가가 들어 있는 사람, 퇴사자(active=0)는 건드리지 않는다.
        // 사용: &parttime=20000&staff=136363&deputy=159090&exceptBranchId=2&dryrun=1
        const parttimeWage = Number(req.query.parttime || 0);
        const staffWage = Number(req.query.staff || 0);
        const deputyWage = Number(req.query.deputy || 0);
        const exceptBranchId = Number(req.query.exceptBranchId || 0);
        const dryrun = String(req.query.dryrun ?? "1") !== "0";
        if (!(parttimeWage > 0 || staffWage > 0 || deputyWage > 0)) {
          return res.status(400).json({ error: "parttime, staff, deputy 중 하나 이상 필요. dryrun=0 으로 실제 실행" });
        }
        const wageByType: Record<string, number> = { parttime: parttimeWage, staff: staffWage, deputy: deputyWage };
        const [rows]: any = await conn.query(
          `SELECT s.id, s.branchId, b.name AS branchName, s.alias, s.realName, s.staffType, s.personalWage
           FROM branchStaff s LEFT JOIN branches b ON b.id = s.branchId
           WHERE s.active = 1 AND s.personalWage = 0 AND s.branchId <> ?
           ORDER BY s.branchId, s.staffType, s.id`, [exceptBranchId]);
        const targets = (rows as any[])
          .map(r => ({ ...r, newWage: wageByType[r.staffType] || 0 }))
          .filter(r => r.newWage > 0);
        const skippedManagers = (rows as any[]).filter(r => r.staffType === "manager").length;
        const summary: Record<string, any> = {};
        for (const t of targets) {
          const k = String(t.branchName ?? t.branchId);
          (summary[k] ??= []).push(`${t.alias}(${t.realName}) ${t.staffType} → ${t.newWage}`);
        }
        if (dryrun) {
          return res.json({ mode, dryrun: true, exceptBranchId, targetCount: targets.length,
            skippedManagersEmpty: skippedManagers, byBranch: summary,
            next: "확인 후 dryrun=0 으로 실행" });
        }
        await conn.beginTransaction();
        try {
          for (const t of targets) {
            // personalWage=0 조건을 한 번 더 걸어 그 사이 입력된 값은 덮어쓰지 않는다
            await conn.query(`UPDATE branchStaff SET personalWage=? WHERE id=? AND personalWage=0`, [t.newWage, t.id]);
          }
          await conn.commit();
        } catch (e) {
          await conn.rollback();
          throw e;
        }
        return res.json({ mode, dryrun: false, ok: true, updated: targets.length, byBranch: summary });
      }

      if (mode === "addpersonalwage") {
        // 안전: branchStaff 에 개인 단가 컬럼만 추가 (없으면 추가, 있으면 통과). 기존 데이터는 안 건드림.
        try {
          const [cols]: any = await conn.query(
            `SHOW COLUMNS FROM branchStaff LIKE 'personalWage'`
          );
          if (cols.length === 0) {
            await conn.query(
              `ALTER TABLE branchStaff ADD COLUMN personalWage DECIMAL(15,0) NOT NULL DEFAULT 0`
            );
            return res.json({ mode, ok: true, message: "personalWage 컬럼 추가 완료" });
          }
          return res.json({ mode, ok: true, message: "personalWage 컬럼 이미 존재함" });
        } catch (e: any) {
          return res.status(500).json({ mode, ok: false, error: String(e?.message || e) });
        }
      }

      if (mode === "addwageexempt") {
        // 안전: 컬럼 추가만 함 (없으면 추가, 있으면 그대로 통과). 기존 데이터는 전혀 안 건드림.
        try {
          const [cols]: any = await conn.query(
            `SHOW COLUMNS FROM staffIncentives LIKE 'wageExempt'`
          );
          if (cols.length === 0) {
            await conn.query(
              `ALTER TABLE staffIncentives ADD COLUMN wageExempt INT NOT NULL DEFAULT 0`
            );
            return res.json({ mode, ok: true, message: "wageExempt 컬럼 추가 완료" });
          }
          return res.json({ mode, ok: true, message: "wageExempt 컬럼 이미 존재함" });
        } catch (e: any) {
          return res.status(500).json({ mode, ok: false, error: String(e?.message || e) });
        }
      }

      if (mode === "addstafftypes") {
        // 안전: 컬럼 타입만 확장(ENUM에 값 추가). 기존 데이터는 그대로 유지됨.
        try {
          await conn.query(
            "ALTER TABLE `branchStaff` MODIFY COLUMN `staffType` ENUM('staff','parttime','manager','deputy') NOT NULL"
          );
          return res.json({ mode, ok: true, message: "staffType에 manager/deputy 추가 완료" });
        } catch (e: any) {
          return res.status(500).json({ mode, ok: false, error: String(e?.message || e) });
        }
      }

      if (mode === "renamestaffname") {
        // 특정 지점에서 staffName이 oldName인 인센티브 기록을 newName으로 일괄 변경 (오타/이름 통일 정정용)
        const branchId = req.query.branchId ? Number(req.query.branchId) : undefined;
        const oldName = req.query.oldName as string | undefined;
        const newName = req.query.newName as string | undefined;
        const dryRun = req.query.dryrun === "1";
        if (!branchId || !oldName || !newName) {
          return res.status(400).json({ error: "branchId, oldName, newName 필요" });
        }
        try {
          const [matchRows]: any = await conn.query(
            `SELECT si.id FROM staffIncentives si
             JOIN tableReports tr ON tr.id = si.tableReportId
             WHERE tr.branchId = ? AND si.staffName = ?`,
            [branchId, oldName]
          );
          if (!dryRun && matchRows.length > 0) {
            await conn.query(
              `UPDATE staffIncentives si
               JOIN tableReports tr ON tr.id = si.tableReportId
               SET si.staffName = ?
               WHERE tr.branchId = ? AND si.staffName = ?`,
              [newName, branchId, oldName]
            );
          }
          return res.json({ mode, dryRun, ok: true, branchId, oldName, newName, matched: matchRows.length });
        } catch (e: any) {
          return res.status(500).json({ mode, ok: false, error: String(e?.message || e) });
        }
      }

      if (mode === "normalizestaffnames") {
        // 안전장치: dryrun=1 이면 실제로 바꾸지 않고 몇 건이 바뀔지만 미리 보여줌
        const dryRun = req.query.dryrun === "1";
        try {
          const [staffRows]: any = await conn.query(
            `SELECT id, branchId, realName, alias FROM branchStaff`
          );
          const results: any[] = [];
          for (const s of staffRows) {
            const newName = `${s.alias}(${s.realName})`;
            const [matchRows]: any = await conn.query(
              `SELECT si.id FROM staffIncentives si
               JOIN tableReports tr ON tr.id = si.tableReportId
               WHERE tr.branchId = ? AND si.staffName = ?`,
              [s.branchId, s.alias]
            );
            if (matchRows.length === 0) continue;
            if (!dryRun) {
              await conn.query(
                `UPDATE staffIncentives si
                 JOIN tableReports tr ON tr.id = si.tableReportId
                 SET si.staffName = ?
                 WHERE tr.branchId = ? AND si.staffName = ?`,
                [newName, s.branchId, s.alias]
              );
            }
            results.push({ branchId: s.branchId, alias: s.alias, realName: s.realName, matched: matchRows.length, newName });
          }
          return res.json({ mode, dryRun, ok: true, changedStaff: results.length, results });
        } catch (e: any) {
          return res.status(500).json({ mode, ok: false, error: String(e?.message || e) });
        }
      }

      if (mode === "createstafftable") {
        // 안전: CREATE TABLE IF NOT EXISTS 하나만 실행. 기존 테이블/데이터는 전혀 건드리지 않음.
        try {
          await conn.query(`CREATE TABLE IF NOT EXISTS \`branchStaff\` (
            \`id\` int AUTO_INCREMENT NOT NULL,
            \`branchId\` int NOT NULL,
            \`realName\` varchar(50) NOT NULL,
            \`alias\` varchar(50) NOT NULL,
            \`staffType\` enum('staff','parttime') NOT NULL,
            \`active\` int NOT NULL DEFAULT 1,
            \`createdAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`updatedAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`)
          )`);
          return res.json({ mode, ok: true, message: "branchStaff 테이블 생성 완료 (이미 있었으면 그대로 유지)" });
        } catch (e: any) {
          return res.status(500).json({ mode, ok: false, error: String(e?.message || e) });
        }
      }

      if (mode === "runbackup") {
        const r = await runDailyBackup();
        return res.json({ mode, ok: r.ok, error: r.error ?? null, message: r.ok ? "백업 성공 (GitHub 업로드 확인됨)" : "백업 실패" });
      }

      if (mode === "backupstatus") {
        const st = await getBackupStatus();
        return res.json({ mode, ...st, stale: st.hoursSinceSuccess === null || st.hoursSinceSuccess > 4 });
      }

      return res.status(400).json({ error: "mode must be schema|data|status|verify|staffcheck|runbackup|julymanagerfix|createstafftable|addstafftypes|normalizestaffnames|renamestaffname|addwageexempt|fixliquorcost|recalcliquorcost|backupstatus" });
    } catch (e: any) {
      return res.status(500).json({ error: (e?.message || String(e)).slice(0, 300) });
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  });
}
