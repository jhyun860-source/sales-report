// 주류 입고 거래명세서 사진 인식 (개발 1단계: 읽기만 하고 DB에는 아무것도 저장하지 않는다)
import { z } from "zod";
import { sql, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { jwtVerify } from "jose";
import { router, publicProcedure } from "./_core/trpc";
import { ENV } from "./_core/env";
import { getDb, getStoreAccountById } from "./db";
import { liquorItems } from "../drizzle/schema";
import { invokeLLM } from "./_core/llm";
import {
  matchCandidates,
  pickAutoMatch,
  validateInvoice,
  type InvoiceDraft,
} from "../shared/purchaseInvoiceLogic";

const COOKIE_NAME = "app_session_id";
const MAX_PAGES = 5;
const MAX_BASE64_CHARS_PER_PAGE = 8_000_000; // 약 6MB

// 기능 스위치: PURCHASE_INVOICE_ENABLED=1 일 때만 동작. 기본은 꺼짐.
// 허용 지점: PURCHASE_INVOICE_BRANCHES (쉼표 구분). 비어 있으면 삼성점(3)만.
function featureState() {
  const enabled = process.env.PURCHASE_INVOICE_ENABLED === "1";
  const raw = (process.env.PURCHASE_INVOICE_BRANCHES || "3").split(",");
  const branches = raw.map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  // 기본은 관리자 계정만. PURCHASE_INVOICE_ADMIN_ONLY=0 으로 지점 점장에게도 열 수 있다.
  const adminOnly = process.env.PURCHASE_INVOICE_ADMIN_ONLY !== "0";
  return { enabled, branches, adminOnly };
}

async function parseStoreCookie(cookieHeader: string | undefined, authHeader?: string) {
  let token: string | undefined;
  if (authHeader && authHeader.startsWith("Bearer ")) token = authHeader.slice(7).trim();
  if (!token && cookieHeader) {
    const cookies = Object.fromEntries(
      cookieHeader.split(";").map((c) => {
        const [k, ...v] = c.trim().split("=");
        return [k.trim(), v.join("=")];
      }),
    );
    token = cookies[COOKIE_NAME];
  }
  if (!token) return null;
  try {
    const secret = new TextEncoder().encode(ENV.cookieSecret);
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    if (payload.type !== "store") return null;
    return payload as { accountId: number; loginId: string; role: string; type: string };
  } catch {
    return null;
  }
}

async function requireAccount(ctx: any) {
  const payload = await parseStoreCookie(ctx.req.headers.cookie, ctx.req.headers.authorization as string | undefined);
  if (!payload) throw new TRPCError({ code: "UNAUTHORIZED", message: "로그인이 필요합니다" });
  const account = await getStoreAccountById(payload.accountId);
  if (!account) throw new TRPCError({ code: "UNAUTHORIZED", message: "계정을 찾을 수 없습니다" });
  return account;
}

// 지점은 서버 세션 기준. 관리자만 화면이 보낸 지점을 쓴다.
function effectiveBranch(account: any, inputBranchId?: number): number | undefined {
  return account.role === "admin" ? inputBranchId : account.branchId ?? undefined;
}

function todayKst(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export const purchaseInvoiceRouter = router({
  // 화면이 버튼을 보여줄지 묻는다. 꺼져 있으면 enabled=false.
  status: publicProcedure
    .input(z.object({ branchId: z.number().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const st = featureState();
      if (!st.enabled) return { enabled: false, maxPages: MAX_PAGES };
      const account = await requireAccount(ctx);
      if (st.adminOnly && account.role !== "admin") return { enabled: false, maxPages: MAX_PAGES };
      const branchId = effectiveBranch(account, input?.branchId);
      // 관리자가 지점을 아직 안 골랐으면 켜진 기능만 알려주고, 실제 사용은 지점 선택 후 판단
      if (account.role === "admin" && !branchId) return { enabled: true, maxPages: MAX_PAGES };
      return { enabled: !!branchId && st.branches.includes(branchId), maxPages: MAX_PAGES };
    }),

  // 사진 1~5장을 읽어 결과만 돌려준다. 저장하지 않는다.
  recognize: publicProcedure
    .input(
      z.object({
        branchId: z.number().optional(),
        images: z
          .array(z.object({ base64: z.string().min(100), mimeType: z.string().default("image/jpeg") }))
          .min(1)
          .max(MAX_PAGES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const st = featureState();
      if (!st.enabled) throw new TRPCError({ code: "FORBIDDEN", message: "아직 사용할 수 없는 기능입니다" });
      const account = await requireAccount(ctx);
      if (st.adminOnly && account.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "아직 사용할 수 없는 기능입니다" });
      }
      const branchId = effectiveBranch(account, input.branchId);
      if (!branchId) throw new TRPCError({ code: "BAD_REQUEST", message: "지점을 선택해주세요" });
      if (!st.branches.includes(branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "이 지점에서는 아직 사용할 수 없습니다" });
      }
      for (const img of input.images) {
        if (!/^image\/(jpeg|png|webp)$/.test(img.mimeType)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "사진은 JPG·PNG·WEBP만 가능합니다" });
        }
        if (img.base64.length > MAX_BASE64_CHARS_PER_PAGE) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "사진이 너무 큽니다. 다시 찍어주세요" });
        }
      }

      const content: any[] = input.images.map((img) => ({
        type: "image_url" as const,
        image_url: {
          url: img.base64.startsWith("data:") ? img.base64 : `data:${img.mimeType};base64,${img.base64}`,
          detail: "high" as const,
        },
      }));
      content.push({
        type: "text" as const,
        text:
          `위 ${input.images.length}장은 한 장의 주류 거래명세서를 나눠 찍은 사진입니다(앞에서부터 1장, 2장...). ` +
          "거래처(공급자), 거래일자, 전표번호, 품목별 줄(품명·용량·수량·단가·공급가액·부가세·줄 합계), 전체 공급가액 합계·부가세 합계·합계금액을 있는 그대로 옮겨 적어주세요.\n" +
          "규칙: 1) 보이는 숫자를 그대로 쓰고 계산해서 만들지 마세요. 읽을 수 없으면 0 또는 빈 문자열로 두세요. " +
          "2) 금액은 쉼표·원 표시 없는 정수. 3) 거래일은 YYYY-MM-DD. 4) 용량은 품명에 보이는 ml 값(0.7L는 700)이고 없으면 0. " +
          "5) quantityText에는 수량을 인쇄된 모양 그대로(예: 2.0, 0.2, 12) 문자열로 쓰세요. 6) 인쇄된 단가가 부가세 포함 금액으로 보이면 priceIncludesVat를 true로. 7) 여러 장에 걸친 같은 줄을 중복해서 쓰지 마세요.",
      });

      const response = await invokeLLM({
        messages: [
          { role: "system", content: "당신은 한국 주류 도매상의 거래명세서를 정확히 옮겨 적는 전문가입니다. 추측하지 않고 보이는 값만 씁니다." },
          { role: "user", content },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "purchase_invoice",
            strict: true,
            schema: {
              type: "object",
              properties: {
                supplierName: { type: "string" },
                invoiceDate: { type: "string" },
                invoiceNo: { type: "string" },
                priceIncludesVat: { type: "boolean" },
                lines: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      rawName: { type: "string" },
                      volumeMl: { type: "integer" },
                      quantity: { type: "number" },
                      quantityText: { type: "string" },
                      unitPrice: { type: "integer" },
                      supplyAmount: { type: "integer" },
                      vatAmount: { type: "integer" },
                      lineTotal: { type: "integer" },
                    },
                    required: ["rawName", "volumeMl", "quantity", "quantityText", "unitPrice", "supplyAmount", "vatAmount", "lineTotal"],
                    additionalProperties: false,
                  },
                },
                supplyTotal: { type: "integer" },
                vatTotal: { type: "integer" },
                grandTotal: { type: "integer" },
                confidence: { type: "string" },
                note: { type: "string" },
              },
              required: ["supplierName", "invoiceDate", "invoiceNo", "priceIncludesVat", "lines", "supplyTotal", "vatTotal", "grandTotal", "confidence", "note"],
              additionalProperties: false,
            },
          },
        },
      });

      const rawContent = response.choices?.[0]?.message?.content;
      if (!rawContent) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "AI 분석 결과를 받지 못했습니다. 다시 시도해주세요" });
      let ai: any;
      try {
        ai = JSON.parse(typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent));
      } catch {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "AI 결과를 해석하지 못했습니다. 다시 시도해주세요" });
      }

      const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);
      const draft: InvoiceDraft = {
        supplierName: String(ai.supplierName || "").trim(),
        invoiceDate: String(ai.invoiceDate || "").trim(),
        invoiceNo: String(ai.invoiceNo || "").trim(),
        lines: (Array.isArray(ai.lines) ? ai.lines : []).map((l: any) => ({
          rawName: String(l.rawName || "").trim(),
          volumeMl: num(l.volumeMl),
          quantity: num(l.quantity),
          quantityText: String(l.quantityText ?? "").trim(),
          unitPrice: num(l.unitPrice),
          supplyAmount: num(l.supplyAmount),
          vatAmount: num(l.vatAmount),
          lineTotal: num(l.lineTotal),
        })),
        supplyTotal: num(ai.supplyTotal),
        vatTotal: num(ai.vatTotal),
        grandTotal: num(ai.grandTotal),
      };

      // 우리 주류 DB와 매칭 (읽기만). 이 지점에서 숨김 처리한 품목은 제외.
      const db = await getDb();
      let items: { id: number; name: string }[] = [];
      if (db) {
        const rows = await db.select({ id: liquorItems.id, name: liquorItems.name }).from(liquorItems).where(eq(liquorItems.isActive, 1));
        const hiddenResult: any = await db.execute(sql`SELECT liquorItemId FROM liquorHiddenItems WHERE branchId = ${branchId}`);
        const rawRows = Array.isArray(hiddenResult)
          ? Array.isArray(hiddenResult[0]) ? hiddenResult[0] : hiddenResult
          : (hiddenResult as any)?.rows ?? [];
        const hidden = new Set((Array.isArray(rawRows) ? rawRows : []).map((r: any) => Number(r.liquorItemId ?? r.liquor_item_id ?? r[0])));
        items = rows.filter((r) => !hidden.has(Number(r.id)));
      }

      const lines = draft.lines.map((l) => {
        const candidates = matchCandidates(l.rawName, l.volumeMl, items);
        const auto = pickAutoMatch(candidates);
        return { ...l, candidates, matchedItemId: auto ? auto.id : null, matchMethod: auto ? "AUTO" : "NONE" };
      });

      const warnings = validateInvoice(draft, todayKst());
      if (ai.priceIncludesVat) warnings.push("인쇄된 단가가 부가세 포함으로 보입니다. 단가 기준(공급가)과 맞는지 확인해주세요.");
      if (lines.some((l) => !l.matchedItemId)) warnings.push("우리 품목과 자동으로 맞추지 못한 줄이 있습니다. 품목을 직접 골라주세요.");

      return {
        draft: { ...draft, lines },
        warnings,
        itemCount: items.length, // 비교에 쓴 우리 품목 수 (0이면 목록을 못 불러온 것)
        ai: { provider: "invokeLLM", confidence: String(ai.confidence || ""), note: String(ai.note || ""), priceIncludesVat: !!ai.priceIncludesVat },
        saved: false as const, // 1단계는 저장하지 않음
      };
    }),
});
