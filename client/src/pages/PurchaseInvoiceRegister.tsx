import { useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useStoreAuth } from "@/hooks/useStoreAuth";
import { convertQuantity, type InvoiceDraft, type MatchCandidate } from "@shared/purchaseInvoiceLogic";

// 주류 입고 거래명세서 (개발 1단계): 사진 → AI가 읽은 결과 확인·수정. 아직 재고에 반영하거나 저장하지 않는다.

type Line = InvoiceDraft["lines"][number] & { candidates: MatchCandidate[]; matchedItemId: number | null; qtyOverride?: number };

function getQueryParam(name: string) {
  return new URLSearchParams(window.location.search).get(name);
}

// 폰 원본 사진을 긴 변 1600px JPEG로 줄여서 base64(머리말 없이)로 돌려준다
function resizeToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("사진을 읽지 못했습니다"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("이 사진 형식은 읽을 수 없습니다. 카메라로 다시 찍어주세요"));
      img.onload = () => {
        const MAX = 1600;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("사진을 처리하지 못했습니다"));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.85).split(",")[1]);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export default function PurchaseInvoiceRegister() {
  const [, navigate] = useLocation();
  const { user, loading } = useStoreAuth();
  const isAdmin = user?.role === "admin";
  const branchId = isAdmin
    ? Number(getQueryParam("branchId") || localStorage.getItem("liquorSelectedBranchId") || localStorage.getItem("selectedBranchId") || 0) || undefined
    : (user?.branchId ?? undefined);

  const status = trpc.purchaseInvoice.status.useQuery({ branchId }, { enabled: !!user });
  const branchItems = trpc.liquor.branchItems.useQuery({ branchId }, { enabled: !!user && !!branchId });
  const recognize = trpc.purchaseInvoice.recognize.useMutation();

  const cameraRef = useRef<HTMLInputElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const [pages, setPages] = useState<{ base64: string; preview: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [header, setHeader] = useState({ supplierName: "", invoiceDate: "", invoiceNo: "" });
  const [lines, setLines] = useState<Line[] | null>(null);
  const [serverWarnings, setServerWarnings] = useState<string[]>([]);
  const [itemCount, setItemCount] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);

  const maxPages = status.data?.maxPages ?? 5;

  async function addFile(file?: File | null) {
    if (!file) return;
    if (pages.length >= maxPages) return toast.error(`사진은 최대 ${maxPages}장까지 가능합니다`);
    setBusy(true);
    try {
      const base64 = await resizeToBase64(file);
      setPages((p) => [...p, { base64, preview: `data:image/jpeg;base64,${base64}` }]);
    } catch (e: any) {
      toast.error(e?.message || "사진을 처리하지 못했습니다");
    } finally {
      setBusy(false);
    }
  }

  async function runRecognize() {
    if (!pages.length) return toast.error("사진을 먼저 올려주세요");
    try {
      const res = await recognize.mutateAsync({
        branchId,
        images: pages.map((p) => ({ base64: p.base64, mimeType: "image/jpeg" })),
      });
      setHeader({ supplierName: res.draft.supplierName, invoiceDate: res.draft.invoiceDate, invoiceNo: res.draft.invoiceNo });
      setLines(res.draft.lines as Line[]);
      setServerWarnings(res.warnings);
      setItemCount((res as any).itemCount ?? null);
      setEditing(false);
    } catch (e: any) {
      toast.error(e?.message || "읽기에 실패했습니다. 다시 시도해주세요");
    }
  }

  // 화면에서 바로 확인하는 것: 날짜, 품목 맞춤, 수량
  const liveWarnings = useMemo(() => {
    if (!lines) return [];
    const w: string[] = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(header.invoiceDate)) w.push("거래일을 입력해주세요 (YYYY-MM-DD).");
    if (!lines.length) w.push("입고할 품목이 없습니다.");
    if (lines.some((l) => !l.matchedItemId)) w.push("우리 품목과 맞추지 못한 줄이 있습니다. 품목을 직접 골라주세요.");
    if (lines.some((l) => !(finalQty(l) > 0))) w.push("수량이 0인 줄이 있습니다.");
    if (lines.some((l) => l.qtyOverride === undefined && convOf(l).check)) w.push("박스 수량 변환을 확인해야 하는 줄이 있습니다. 노란 안내를 봐주세요.");
    return w;
  }, [lines, header]);
  // 사진을 읽을 때 금액 검산에서 나온 확인 사항 (금액은 화면에 보이지 않지만 수량이 잘못 읽혔는지 알려준다)
  const readWarnings = useMemo(() => serverWarnings.filter((x) => !x.includes("자동으로 맞추지 못한")), [serverWarnings]);

  // 병 단위 최종 수량: 직접 고친 값이 있으면 그 값, 없으면 박스 규칙으로 변환한 값
  const itemNameOf = (l: Line) =>
    (branchItems.data?.items ?? []).find((it: any) => it.id === l.matchedItemId)?.name ??
    l.candidates.find((cd) => cd.id === l.matchedItemId)?.name ??
    l.rawName;
  const convOf = (l: Line) => convertQuantity(l.quantityText, l.quantity, itemNameOf(l));
  const finalQty = (l: Line) => (l.qtyOverride !== undefined ? l.qtyOverride : convOf(l).quantity);
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => (ls ? ls.map((l, k) => (k === i ? { ...l, ...patch } : l)) : ls));
  const reset = () => {
    setPages([]);
    setLines(null);
    setServerWarnings([]);
    setEditing(false);
  };

  if (loading) return <div className="p-6 text-slate-500">불러오는 중...</div>;
  if (!user) {
    navigate("/login");
    return null;
  }
  if (status.isLoading) return <div className="p-6 text-slate-500">불러오는 중...</div>;
  if (!status.data?.enabled) {
    return (
      <div className="p-6 space-y-4">
        <div className="text-lg font-bold">이 기능은 아직 사용할 수 없습니다</div>
        <button className="h-11 px-4 rounded-xl bg-slate-100 font-bold" onClick={() => navigate("/liquor-stock")}>재고 화면으로</button>
      </div>
    );
  }

  const inputCls = "w-full h-10 px-2 rounded-lg border border-slate-200 bg-white text-sm disabled:bg-slate-50 disabled:text-slate-700";

  return (
    <div className="min-h-screen bg-slate-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex items-center justify-between">
        <button className="text-slate-500 font-bold" onClick={() => navigate("/liquor-stock")}>‹ 재고</button>
        <div className="text-xl font-black">명세서 사진으로 입고</div>
        <span className="w-10" />
      </div>

      <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-sm text-amber-800">
        시험 단계입니다. 사진을 읽어서 보여주기만 하고, <b>재고에 반영하거나 저장하지 않습니다.</b>
      </div>

      {!lines && (
        <div className="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <button disabled={busy} onClick={() => cameraRef.current?.click()} className="h-12 rounded-xl bg-blue-600 text-white font-black disabled:opacity-50">📷 촬영</button>
            <button disabled={busy} onClick={() => pickRef.current?.click()} className="h-12 rounded-xl bg-slate-100 font-black disabled:opacity-50">🖼 사진 선택</button>
          </div>
          <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden"
            onChange={(e) => { addFile(e.target.files?.[0]); e.target.value = ""; }} />
          <input ref={pickRef} type="file" accept="image/*" className="hidden"
            onChange={(e) => { addFile(e.target.files?.[0]); e.target.value = ""; }} />

          {pages.length > 0 && (
            <>
              <div className="text-sm text-slate-500">명세서가 두 장 이상이면 [촬영] 또는 [사진 선택]으로 이어서 추가하세요. ({pages.length}/{maxPages}장)</div>
              <div className="flex gap-2 overflow-x-auto">
                {pages.map((p, i) => (
                  <div key={i} className="relative shrink-0">
                    <img src={p.preview} alt={`${i + 1}장`} className="h-24 rounded-lg border" />
                    <div className="absolute left-1 top-1 bg-black/60 text-white text-xs px-1.5 rounded">{i + 1}장</div>
                    <button className="absolute right-1 top-1 bg-white/90 rounded px-1.5 text-xs font-bold"
                      onClick={() => setPages((ps) => ps.filter((_, k) => k !== i))}>삭제</button>
                  </div>
                ))}
              </div>
              <button disabled={recognize.isPending} onClick={runRecognize} className="w-full h-12 rounded-xl bg-emerald-600 text-white font-black disabled:opacity-50">
                {recognize.isPending ? "읽는 중... (최대 1분)" : "다음 (사진 읽기)"}
              </button>
            </>
          )}
        </div>
      )}

      {lines && (
        <div className="space-y-3">
          <div className="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-2">
            <label className="text-xs text-slate-500 block">입고 날짜 (YYYY-MM-DD)
              <input className={inputCls} disabled={!editing} value={header.invoiceDate} onChange={(e) => setHeader({ ...header, invoiceDate: e.target.value })} />
            </label>
          </div>

          {lines.map((l, i) => (
            <div key={i} className="bg-white rounded-2xl p-3 shadow-sm border border-slate-100 space-y-2">
              <div className="text-xs text-slate-400">{i + 1}번째 줄 · 명세서에 적힌 이름: {l.rawName || "(읽지 못함)"}</div>
              <label className="text-xs text-slate-500 block">입고할 품목
                <select className={inputCls} value={l.matchedItemId ?? ""}
                  onChange={(e) => setLine(i, { matchedItemId: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">(선택 안 됨)</option>
                  {l.candidates.length > 0 && (
                    <optgroup label="추천">
                      {l.candidates.map((c) => <option key={`c${c.id}`} value={c.id}>{c.name} ({Math.round(c.score * 100)}%)</option>)}
                    </optgroup>
                  )}
                  <optgroup label="전체 품목">
                    {(branchItems.data?.items ?? []).map((it: any) => <option key={it.id} value={it.id}>{it.name}</option>)}
                  </optgroup>
                </select>
              </label>
              {l.matchedItemId ? (
                <div className="text-xs text-emerald-600 font-bold">✓ 맞춘 품목입니다. 다르면 위에서 바꿔주세요.</div>
              ) : l.candidates.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-red-500 font-bold">품목을 골라주세요:</span>
                  {l.candidates.map((cd) => (
                    <button key={cd.id} onClick={() => setLine(i, { matchedItemId: cd.id })} className="h-8 px-2.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-black">{cd.name}</button>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-red-500 font-bold">비슷한 품목을 찾지 못했습니다. 위 목록에서 직접 골라주세요.</div>
              )}
              <label className="text-xs text-slate-500 block">수량
                <input className={inputCls} inputMode="decimal" disabled={!editing} value={finalQty(l)} onChange={(e) => setLine(i, { qtyOverride: Number(e.target.value) || 0 })} />
              </label>
              {l.qtyOverride === undefined && convOf(l).note && (
                <div className={`text-xs font-bold ${convOf(l).check ? "text-amber-600" : "text-slate-500"}`}>{convOf(l).note}{convOf(l).check ? " (확인해주세요)" : ""}</div>
              )}
              {editing && <button className="text-xs text-red-500 font-bold" onClick={() => setLines((ls) => (ls ? ls.filter((_, k) => k !== i) : ls))}>이 줄 삭제</button>}
            </div>
          ))}

          {itemCount !== null && (
            <div className="text-xs text-slate-400 text-center">비교한 우리 품목 {itemCount}개 · 읽은 줄 {lines.length}개</div>
          )}
          {readWarnings.length > 0 && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-sm text-amber-800 space-y-1">
              <div className="font-black">사진을 읽을 때 확인된 점 (수정했다면 무시해도 됩니다)</div>
              {readWarnings.map((w, i) => <div key={i}>• {w}</div>)}
            </div>
          )}
          {liveWarnings.length > 0 ? (
            <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-sm text-red-700 space-y-1">
              <div className="font-black">확인이 필요합니다</div>
              {liveWarnings.map((w, i) => <div key={i}>• {w}</div>)}
            </div>
          ) : (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-sm text-emerald-700 font-bold">날짜·품목·수량 확인 결과 이상이 없습니다</div>
          )}

          <div className="grid grid-cols-3 gap-2">
            <button className="h-12 rounded-xl bg-slate-100 font-black" onClick={reset}>처음부터</button>
            <button className="h-12 rounded-xl bg-amber-100 text-amber-800 font-black" onClick={() => setEditing((v) => !v)}>{editing ? "수정 끝" : "수정"}</button>
            <button disabled className="h-12 rounded-xl bg-slate-200 text-slate-400 font-black">올리기</button>
          </div>
          <div className="text-xs text-slate-400 text-center">[올리기]는 다음 단계(Drive 저장·입고 반영)에서 열립니다.</div>
        </div>
      )}
    </div>
  );
}
