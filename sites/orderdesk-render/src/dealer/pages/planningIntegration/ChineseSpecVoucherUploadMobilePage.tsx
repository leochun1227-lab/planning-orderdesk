import { useEffect, useMemo, useState } from "react";
import { off, onValue, ref, update } from "@dealer/lib/database";
import { toast } from "sonner";
import { database } from "@dealer/lib/firebase";
import { uploadToR2WithAwsV4 } from "./r2SignedUpload";
import { isAfterSignedChangeApproved, type RequisitionTicket } from "./signedChangeDocuments";

type Ticket = RequisitionTicket & { Chassis?: string };

type SpecRecord = { replacementVoucherUrl?: string };

const norm = (v: unknown) => String(v ?? "").trim().toUpperCase();
const isSigned = (v: unknown) => /(?:^|[^a-z])signed(?:$|[^a-z])|签字后更改/i.test(String(v ?? ""));
const R2_PUBLIC_BASE = import.meta.env.VITE_R2_PUBLIC_BASE || "https://pub-796d2057d4084204a0867f08cb661e30.r2.dev";

export default function ChineseSpecVoucherUploadMobilePage({ mobileOnly = false }: { mobileOnly?: boolean }) {
  const [chassisList, setChassisList] = useState<string[]>([]);
  const [saved, setSaved] = useState<Record<string, SpecRecord>>({});
  const [uploading, setUploading] = useState<string>("");

  useEffect(() => {
    const reqRef = ref(database, "mes/requisitionTickets");
    const specRef = ref(database, "planningTargets/chinesespec");
    const onReq = (snap: any) => {
      const raw = (snap.val() || {}) as Record<string, Ticket>;
      const set = new Set<string>();
      Object.values(raw).forEach((t) => {
        if (!t || t.deleted || !isSigned(t.type) || !isAfterSignedChangeApproved(t)) return;
        const c = norm(t.chassis ?? t.Chassis ?? t.vinNumber);
        if (c) set.add(c);
      });
      setChassisList(Array.from(set).sort());
    };
    onValue(reqRef, onReq);
    const onSpec = (snap: { val: () => unknown }) => setSaved((snap.val() || {}) as Record<string, SpecRecord>);
    onValue(specRef, onSpec);
    return () => {
      off(reqRef, "value", onReq);
      off(specRef, "value", onSpec);
    };
  }, []);

  const pending = useMemo(() => chassisList.filter((c) => !saved[c]?.replacementVoucherUrl), [chassisList, saved]);

  const uploadFor = async (chassis: string, file: File) => {
    try {
      const path = `schedule/${chassis}.png`;
      setUploading(chassis);
      const url = await uploadToR2WithAwsV4(path, file);
      if (!mobileOnly) await update(ref(database, "planningTargets/chinesespec"), {
        [chassis]: {
          chassis,
          isChangedConfig: true,
          replacementVoucherUrl: url,
          replacementVoucherUploadedAt: new Date().toISOString(),
        },
      });
      toast.success("替换凭证上传成功");
    } catch (error) {
      const message = error instanceof Error ? error.message : "未知错误";
      toast.error(`替换凭证上传失败：${message}`);
    } finally {
      setUploading("");
    }
  };

  return <div className="mx-auto min-h-screen max-w-md bg-slate-50 p-3">
    <h1 className="text-lg font-semibold">签字后更改 - 上传替换凭证</h1>
    <p className="mt-1 text-xs text-slate-600">仅显示未上传凭证的配置表更改。上传到 Cloudflare R2 bucket: scheduling / folder: schedule/（Public Base: {R2_PUBLIC_BASE}）</p>
    <div className="mt-3 space-y-2">
      {pending.map((chassis) => <div key={chassis} className="rounded-lg border bg-white p-3">
        <div className="text-sm font-medium">{chassis}</div>
        <label className="mt-2 inline-block rounded bg-slate-900 px-3 py-2 text-sm text-white">
          {uploading === chassis ? "上传中..." : "拍照/上传凭证"}
          <input disabled={uploading === chassis} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) uploadFor(chassis, f);
          }} />
        </label>
      </div>)}
      {!pending.length ? <div className="rounded-lg border bg-white p-4 text-center text-sm text-emerald-700">全部已上传 ✅</div> : null}
    </div>
  </div>;
}
