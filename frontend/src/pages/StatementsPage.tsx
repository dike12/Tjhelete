import { Fragment, useMemo, useState, type DragEvent, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileSpreadsheet,
  Landmark,
  Pencil,
  Plus,
  RotateCcw,
  Upload,
  X,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  AccountCreate,
  AccountPatch,
  AccountResponse,
  AccountScope,
  AccountType,
  Institution,
  StatementUploadSummary,
  TxType,
} from "../api/types";
import { StatusDot } from "../components/Badges";
import {
  formatCents,
  formatIsoDate,
  formatIsoDateWithYear,
  parseDollarsToCents,
  todayIso,
} from "../components/format";
import { LegendHelpButton } from "../components/BudgetLegendContext";
import { NumberTicker } from "../components/NumberTicker";
import { useToast } from "../components/ToastContext";
import { LEGEND_SECTION_IDS } from "../content/budgetLegend";

const TX_TYPE_LABEL: Record<TxType, { label: string; dot: string }> = {
  expense: { label: "Expense", dot: "#94A3B8" },
  refund: { label: "Refund", dot: "#34D399" },
  income: { label: "Income", dot: "#34D399" },
  transfer: { label: "Transfer", dot: "#818CF8" },
  opening_balance: { label: "Starting", dot: "#38BDF8" },
};

export function StatementsPage() {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [showModal, setShowModal] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountResponse | null>(null);
  const [openingBalanceAccount, setOpeningBalanceAccount] = useState<AccountResponse | null>(null);
  const [lastUpload, setLastUpload] = useState<StatementUploadSummary | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = useState<number | null>(null);
  const [historyAccountFilter, setHistoryAccountFilter] = useState<string>("");
  const [historySortCol, setHistorySortCol] = useState<"uploaded" | "latest">("uploaded");
  const [historySortDir, setHistorySortDir] = useState<"asc" | "desc">("desc");
  const [expandedUploadId, setExpandedUploadId] = useState<number | null>(null);

  function toggleHistorySort(col: "uploaded" | "latest") {
    if (historySortCol === col) {
      setHistorySortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setHistorySortCol(col);
      setHistorySortDir("desc");
    }
  }

  const accountsQuery = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api.listAccounts(),
  });

  const statementsQuery = useQuery({
    queryKey: ["statements"],
    queryFn: () => api.listStatements(),
  });

  const uploadMutation = useMutation({
    mutationFn: ({ accountId, file }: { accountId: number; file: File }) =>
      api.uploadStatement(accountId, file),
    onSuccess: (summary) => {
      setErrorMsg(null);
      setLastUpload(summary);
      pushToast({
        message: `Imported ${summary.filename}`,
        detail: `${summary.rows_inserted} inserted · ${summary.rows_merged} merged${summary.rows_queued > 0 ? ` · ${summary.rows_queued} queued` : ""}`,
        tone: summary.rows_queued > 0 ? "warning" : "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["reconciliation-queue"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to upload statement.");
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (uploadId: number) => api.rollbackStatement(uploadId),
    onSuccess: () => {
      setErrorMsg(null);
      setConfirmRollbackId(null);
      setExpandedUploadId(null);
      setLastUpload(null);
      pushToast({
        message: "Statement rolled back",
        detail: "Transactions from that upload were removed cleanly",
        tone: "info",
      });
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["statements"] });
      void queryClient.invalidateQueries({ queryKey: ["statement-transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["reconciliation-queue"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to roll back statement.");
    },
  });

  const scopeMutation = useMutation({
    mutationFn: ({ accountId, scope }: { accountId: number; scope: AccountScope }) =>
      api.patchAccount(accountId, { account_scope: scope }),
    onSuccess: (_data, vars) => {
      setErrorMsg(null);
      pushToast({
        message: `Scope set to ${vars.scope === "on_budget" ? "On-Budget" : "Tracking"}`,
        tone: "success",
        durationMs: 2400,
      });
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to update account scope.");
    },
  });

  const accountNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const acc of accountsQuery.data ?? []) {
      map.set(acc.id, acc.name);
    }
    return map;
  }, [accountsQuery.data]);

  const accounts = accountsQuery.data ?? [];
  const statements = statementsQuery.data ?? [];
  const filteredStatements = useMemo(() => {
    const base = historyAccountFilter
      ? statements.filter((st) => st.account_id === Number(historyAccountFilter))
      : statements;
    const mul = historySortDir === "asc" ? 1 : -1;
    return [...base].sort((a, b) => {
      if (historySortCol === "latest") {
        const cmp = (a.statement_max_date ?? "").localeCompare(b.statement_max_date ?? "");
        if (cmp !== 0) return cmp * mul;
      } else {
        const cmp = a.uploaded_at.localeCompare(b.uploaded_at);
        if (cmp !== 0) return cmp * mul;
      }
      return b.upload_id - a.upload_id;
    });
  }, [statements, historyAccountFilter, historySortCol, historySortDir]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Accounts &amp; Statements
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Upload CIBC, Amex, Scotiabank, or TD CSV/OFX/QFX exports with overlapping-window
            deduplication and lossless rollback
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowModal(true)}
          className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-emerald-400 self-start transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Add Account
        </button>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* Upload Summary Banner */}
      {lastUpload && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
              <CheckCircle2 className="w-4 h-4" />
              Uploaded {lastUpload.filename} ({lastUpload.rows_total} rows)
            </div>
            <button
              type="button"
              onClick={() => setLastUpload(null)}
              className="text-emerald-300/70 hover:text-emerald-200"
              aria-label="Dismiss upload summary"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-wrap gap-4 text-xs text-slate-200 tabular-nums">
            <span>Inserted: {lastUpload.rows_inserted}</span>
            <span>Auto-merged: {lastUpload.rows_merged}</span>
            <span className={lastUpload.rows_queued > 0 ? "text-amber-300 font-semibold" : ""}>
              Queued: {lastUpload.rows_queued}
            </span>
            <span>Skipped (dedup): {lastUpload.rows_skipped}</span>
            <span>Refunds linked: {lastUpload.refunds_linked}</span>
            <span>Transfers paired: {lastUpload.transfers_paired}</span>
          </div>
        </div>
      )}

      {/* Per-Account Balances & Upload Cards */}
      {accountsQuery.isLoading ? (
        <div className="text-sm text-slate-500">Loading accounts...</div>
      ) : accounts.length === 0 ? (
        <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-8 text-center space-y-3">
          <p className="text-sm text-slate-300">No accounts created yet.</p>
          <p className="text-xs text-slate-500">
            Add your CIBC Chequing, CIBC Credit, Amex, or Cash accounts to begin importing
            statements.
          </p>
        </div>
      ) : (
        <>
          {/* Mobile Clean Read-Only Accounts & Coverage List */}
          <div className="md:hidden space-y-3">
            <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05] overflow-hidden">
              {accounts.map((acc) => (
                <div key={acc.id} className="px-4 py-3.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-slate-100 truncate">
                        {acc.name}
                      </span>
                      {acc.card_last4 && (
                        <span className="text-[11px] text-slate-500 tabular-nums">
                          ••{acc.card_last4}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                      <span
                        className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                          acc.account_scope === "on_budget" ? "bg-emerald-400" : "bg-slate-400"
                        }`}
                      />
                      <span>{acc.account_scope === "on_budget" ? "On-Budget" : "Tracking"}</span>
                      <span>·</span>
                      <span className="tabular-nums">
                        {acc.statement_max_date
                          ? `Thru ${formatIsoDateWithYear(acc.statement_max_date)}`
                          : "No statements"}
                      </span>
                    </div>
                  </div>
                  <div className="text-right shrink-0 space-y-1">
                    <div
                      className={`text-sm font-semibold tabular-nums ${
                        acc.working_balance_cents < 0 ? "text-slate-100" : "text-emerald-400"
                      }`}
                    >
                      <NumberTicker valueCents={acc.working_balance_cents} currency={acc.currency} />
                    </div>
                    {acc.account_type !== "cash" && (
                      <label className="inline-block cursor-pointer text-[11px] font-medium text-emerald-400">
                        {uploadMutation.isPending && uploadMutation.variables?.accountId === acc.id
                          ? "Uploading..."
                          : "Upload CSV"}
                        <input
                          type="file"
                          accept=".csv,.ofx,.qfx"
                          disabled={uploadMutation.isPending}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) uploadMutation.mutate({ accountId: acc.id, file: f });
                            e.target.value = "";
                          }}
                          className="hidden"
                        />
                      </label>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="rounded-xl border border-dashed border-white/[0.08] px-4 py-3 text-center text-[11px] text-slate-500">
              CSV rollbacks &amp; bulk categorized exports are tucked on desktop to avoid accidental taps.
            </div>
          </div>

          {/* Desktop Per-Account Upload Cards */}
          <div className="hidden md:grid grid-cols-1 md:grid-cols-2 gap-4">
            {accounts.map((acc) => (
              <AccountUploadCard
                key={acc.id}
                account={acc}
                isUploading={
                  uploadMutation.isPending && uploadMutation.variables?.accountId === acc.id
                }
                isUpdatingScope={
                  scopeMutation.isPending && scopeMutation.variables?.accountId === acc.id
                }
                onUpload={(file) => uploadMutation.mutate({ accountId: acc.id, file })}
                onSetOpeningBalance={() => setOpeningBalanceAccount(acc)}
                onEdit={() => setEditingAccount(acc)}
                onChangeScope={(scope) => scopeMutation.mutate({ accountId: acc.id, scope })}
              />
            ))}
          </div>
        </>
      )}

      {/* Mobile Compact Upload Log */}
      {filteredStatements.length > 0 && (
        <div className="md:hidden space-y-1.5">
          <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Recent Uploads
          </div>
          <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] divide-y divide-white/[0.05] overflow-hidden">
            {filteredStatements.slice(0, 8).map((st) => (
              <div key={st.upload_id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-200 truncate">
                    {accountNameById.get(st.account_id) ?? "Account"} ·{" "}
                    <span className="font-mono text-slate-400">{st.filename}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                    {st.statement_min_date && st.statement_max_date
                      ? `${formatIsoDateWithYear(st.statement_min_date)} – ${formatIsoDateWithYear(st.statement_max_date)}`
                      : formatIsoDateWithYear(st.uploaded_at)}
                  </div>
                </div>
                <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                  +{st.rows_inserted} rows
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Desktop Upload History Table */}
      <div className="hidden md:block rounded-2xl border border-white/[0.06] bg-[#12161F] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#1F2633] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Statement Upload History</h2>
            <p className="text-[11px] text-slate-500">
              Click any row to inspect the transactions imported from that statement before rolling
              it back
            </p>
          </div>
          <div className="flex items-center gap-2 self-start sm:self-auto">
            <select
              value={historyAccountFilter}
              onChange={(e) => setHistoryAccountFilter(e.target.value)}
              aria-label="Filter upload history by account"
              className="rounded-lg border border-[#1F2633] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-slate-200 focus:border-emerald-500/50 focus:outline-none"
            >
              <option value="">All Accounts ({statements.length})</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={String(acc.id)}>
                  {acc.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-[#1F2633] text-xs uppercase tracking-wider text-slate-400 bg-[#0F131B]">
                <th className="py-3 px-3 w-8" />
                <th className="py-3 px-4">Account</th>
                <th className="py-3 px-4">Earliest Tx</th>
                <th
                  className="py-3 px-4"
                  aria-sort={
                    historySortCol === "latest"
                      ? historySortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleHistorySort("latest")}
                    className={`inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-200 transition-colors ${
                      historySortCol === "latest" ? "text-slate-200" : ""
                    }`}
                  >
                    <span>Latest Tx</span>
                    {historySortCol === "latest" ? (
                      historySortDir === "asc" ? (
                        <ArrowUp className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <ArrowDown className="w-3 h-3 text-emerald-400" />
                      )
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-50" />
                    )}
                  </button>
                </th>
                <th className="py-3 px-4">File</th>
                <th
                  className="py-3 px-4"
                  aria-sort={
                    historySortCol === "uploaded"
                      ? historySortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleHistorySort("uploaded")}
                    className={`inline-flex items-center gap-1 uppercase tracking-wider hover:text-slate-200 transition-colors ${
                      historySortCol === "uploaded" ? "text-slate-200" : ""
                    }`}
                  >
                    <span>Uploaded</span>
                    {historySortCol === "uploaded" ? (
                      historySortDir === "asc" ? (
                        <ArrowUp className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <ArrowDown className="w-3 h-3 text-emerald-400" />
                      )
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-50" />
                    )}
                  </button>
                </th>
                <th className="py-3 px-4 text-right">Rows (Ins / Mrg / Q / Skip)</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1F2633]">
              {filteredStatements.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500 text-xs">
                    {statements.length === 0
                      ? "No statements uploaded yet."
                      : "No statements uploaded for the selected account."}
                  </td>
                </tr>
              ) : (
                filteredStatements.map((st) => {
                  const isExpanded = expandedUploadId === st.upload_id;
                  return (
                    <Fragment key={st.upload_id}>
                      <tr
                        onClick={() =>
                          setExpandedUploadId(isExpanded ? null : st.upload_id)
                        }
                        className="hover:bg-[#171C27] cursor-pointer transition-colors"
                      >
                        <td className="py-3 px-3 text-slate-500">
                          {isExpanded ? (
                            <ChevronUp className="w-4 h-4" />
                          ) : (
                            <ChevronDown className="w-4 h-4" />
                          )}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-slate-200 font-medium">
                          {accountNameById.get(st.account_id) ?? `Account #${st.account_id}`}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-xs font-medium text-sky-300 tabular-nums">
                          {st.statement_min_date
                            ? formatIsoDateWithYear(st.statement_min_date)
                            : "—"}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-xs font-medium text-emerald-400 tabular-nums">
                          {st.statement_max_date
                            ? formatIsoDateWithYear(st.statement_max_date)
                            : "—"}
                        </td>
                        <td className="py-3 px-4 text-slate-300">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs">{st.filename}</span>
                            <span className="rounded bg-[#1A2130] px-1.5 py-0.5 text-[10px] uppercase text-slate-400">
                              {st.file_format}
                            </span>
                          </div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-xs text-slate-400 tabular-nums">
                          {formatIsoDateWithYear(st.uploaded_at)}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-right text-xs tabular-nums text-slate-300">
                          {st.rows_inserted} / {st.rows_merged} / {st.rows_queued} / {st.rows_skipped}
                        </td>
                        <td
                          className="py-3 px-4 whitespace-nowrap text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {confirmRollbackId === st.upload_id ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={rollbackMutation.isPending}
                                onClick={() => rollbackMutation.mutate(st.upload_id)}
                                className="rounded-md bg-rose-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50"
                              >
                                Confirm Rollback
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRollbackId(null)}
                                className="rounded-md border border-[#1F2633] px-2 py-1 text-xs text-slate-300"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1.5">
                              <a
                                href={api.statementDownloadUrl(st.upload_id)}
                                download={st.filename}
                                title={`Download original ${st.filename}`}
                                className="inline-flex items-center gap-1 rounded-md border border-[#2A3446] bg-[#161C28] px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-sky-500/40 hover:text-sky-300"
                              >
                                <Download className="w-3.5 h-3.5" />
                                Download
                              </a>
                              <button
                                type="button"
                                onClick={() => setConfirmRollbackId(st.upload_id)}
                                className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Rollback
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                      {isExpanded && (
                        <StatementTransactionsExpandedRow statement={st} />
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showModal && <AddAccountModal onClose={() => setShowModal(false)} />}
      {editingAccount && (
        <EditAccountModal
          account={editingAccount}
          onClose={() => setEditingAccount(null)}
        />
      )}
      {openingBalanceAccount && (
        <SetOpeningBalanceModal
          account={openingBalanceAccount}
          onClose={() => setOpeningBalanceAccount(null)}
        />
      )}
    </div>
  );
}

function AccountUploadCard({
  account,
  isUploading,
  isUpdatingScope,
  onUpload,
  onSetOpeningBalance,
  onEdit,
  onChangeScope,
}: {
  account: AccountResponse;
  isUploading: boolean;
  isUpdatingScope: boolean;
  onUpload: (file: File) => void;
  onSetOpeningBalance: () => void;
  onEdit: () => void;
  onChangeScope: (scope: AccountScope) => void;
}) {
  const [isDragging, setIsDragging] = useState(false);

  function handleDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onUpload(file);
  }

  return (
    <div className="rounded-2xl border border-white/[0.06] bg-[#12161F] p-5 space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-semibold text-slate-100">{account.name}</h3>
            {account.card_last4 && (
              <span className="rounded bg-[#1A2130] px-1.5 py-0.5 text-xs text-slate-400 tabular-nums">
                ••{account.card_last4}
              </span>
            )}
            <button
              type="button"
              onClick={onEdit}
              title={`Edit ${account.name}`}
              aria-label={`Edit account ${account.name}`}
              className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-[#1A2130] transition-colors"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
            <span className="inline-flex items-center gap-1">
              <select
                value={account.account_scope}
                disabled={isUpdatingScope}
                onChange={(e) => onChangeScope(e.target.value as AccountScope)}
                aria-label={`Budget scope for ${account.name}`}
                title="Switch between On-Budget and Tracking"
                className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider border focus:outline-none disabled:opacity-50 ${
                  account.account_scope === "on_budget"
                    ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/25 hover:bg-emerald-500/20"
                    : "bg-slate-500/15 text-slate-300 border-slate-500/30 hover:bg-slate-500/25"
                }`}
              >
                <option value="on_budget" className="bg-[#12161F] text-slate-100">
                  On-Budget
                </option>
                <option value="tracking" className="bg-[#12161F] text-slate-100">
                  Tracking
                </option>
              </select>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                label="Explain On-Budget vs. Tracking accounts"
              />
            </span>
          </div>
          <p className="text-xs text-slate-400 uppercase tracking-wider mt-0.5">
            {account.institution} · {account.account_type} · {account.currency}
          </p>
        </div>

        <div className="text-right shrink-0">
          <div className="text-[11px] text-slate-500">Working Balance</div>
          <div
            className={`text-sm font-semibold tabular-nums ${
              account.working_balance_cents < 0 ? "text-rose-400" : "text-emerald-400"
            }`}
          >
            <NumberTicker
              valueCents={account.working_balance_cents}
              currency={account.currency}
            />
          </div>
        </div>
      </div>

      {/* Opening Balance / Cutover Fence Track */}
      <div className="flex items-center justify-between gap-2 rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-xs">
        {account.opening_balance_cents !== null && account.cutover_date ? (
          <div className="flex items-center gap-2 text-slate-300 tabular-nums">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>
              Starting Balance:{" "}
              <strong className="text-slate-100">
                {formatCents(account.opening_balance_cents, account.currency)}
              </strong>{" "}
              as of {account.cutover_date}
            </span>
            <LegendHelpButton
              sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
              label="Explain Starting Balances and Cutover Date"
            />
          </div>
        ) : (
          <>
            <span className="inline-flex items-center gap-1.5 text-slate-400">
              <span>No starting balance cutover set</span>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                label="Explain Starting Balances and Cutover Date"
              />
            </span>
            <button
              type="button"
              onClick={onSetOpeningBalance}
              className="inline-flex items-center gap-1.5 rounded-md border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-300 hover:bg-sky-500/25"
            >
              <Landmark className="w-3.5 h-3.5" />
              Set Starting Balance
            </button>
          </>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 text-xs border-y border-[#1F2633] py-3">
        <div>
          <div className="text-slate-500">Last Upload</div>
          <div className="text-slate-200 mt-0.5 tabular-nums">
            {account.last_uploaded_at ? formatIsoDateWithYear(account.last_uploaded_at) : "Never"}
          </div>
        </div>
        <div>
          <div className="text-slate-500">Covered Range</div>
          <div className="text-slate-200 mt-0.5 tabular-nums">
            {account.statement_min_date && account.statement_max_date
              ? `${formatIsoDateWithYear(account.statement_min_date)} – ${formatIsoDateWithYear(account.statement_max_date)}`
              : "None"}
          </div>
        </div>
        {account.recommended_export_start_date && (
          <div className="col-span-2">
            <div className="text-slate-500">Recommended Next Export Window</div>
            <div className="text-emerald-400 mt-0.5 tabular-nums">
              {formatIsoDateWithYear(account.recommended_export_start_date)} –{" "}
              {formatIsoDateWithYear(todayIso())}
            </div>
          </div>
        )}
      </div>

      {account.account_type !== "cash" ? (
        <label
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`block cursor-pointer rounded-lg border border-dashed px-4 py-4 text-center transition-colors ${
            isDragging
              ? "border-emerald-400 bg-emerald-500/10"
              : "border-[#2A3446] bg-[#0B0E14] hover:border-slate-500"
          }`}
        >
          <Upload className="w-5 h-5 text-slate-400 mx-auto mb-1.5" />
          <div className="text-xs font-medium text-slate-200">
            {isUploading ? "Importing statement..." : "Drop CSV, OFX, or QFX here or click to browse"}
          </div>
          <input
            type="file"
            accept=".csv,.ofx,.qfx"
            disabled={isUploading}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onUpload(file);
              e.target.value = "";
            }}
            className="hidden"
          />
        </label>
      ) : (
        <div className="text-xs text-slate-500">
          Cash accounts do not use bank statement exports. Log cash entries in Capture.
        </div>
      )}
    </div>
  );
}

function AddAccountModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [name, setName] = useState("");
  const [institution, setInstitution] = useState<Institution>("cibc");
  const [accountType, setAccountType] = useState<AccountType>("chequing");
  const [accountScope, setAccountScope] = useState<AccountScope>("on_budget");
  const [cardLast4, setCardLast4] = useState("");
  const [currency, setCurrency] = useState("CAD");
  const [startingBalanceText, setStartingBalanceText] = useState("");
  const [cutoverDate, setCutoverDate] = useState(() => todayIso());
  const [confirmCreditSurplus, setConfirmCreditSurplus] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const parsedStartingCents = useMemo(
    () => (startingBalanceText.trim() !== "" ? parseDollarsToCents(startingBalanceText) : null),
    [startingBalanceText],
  );
  const needsCreditSignGuard =
    accountType === "credit" && parsedStartingCents !== null && parsedStartingCents > 0;

  const createMutation = useMutation({
    mutationFn: (payload: AccountCreate) => api.createAccount(payload),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      pushToast({ message: `Added account ${created.name}`, tone: "success" });
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to create account.");
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);

    let openingBalanceCents: number | undefined;
    let selectedCutover: string | undefined;
    if (startingBalanceText.trim() !== "") {
      const parsed = parseDollarsToCents(startingBalanceText);
      if (parsed === null) {
        setErrorMsg("Enter a valid starting balance (e.g. 850.00, -420.00, or 0.00).");
        return;
      }
      if (accountType === "credit" && parsed > 0 && !confirmCreditSurplus) {
        setErrorMsg(
          "Credit card balance owed should be negative. Flip the sign or confirm credit surplus.",
        );
        return;
      }
      openingBalanceCents = parsed;
      selectedCutover = cutoverDate || todayIso();
    }

    createMutation.mutate({
      name: name.trim(),
      institution,
      account_type: accountType,
      account_scope: accountScope,
      card_last4: cardLast4.trim() ? cardLast4.trim() : null,
      currency: currency.trim().toUpperCase() || "CAD",
      ...(openingBalanceCents !== undefined
        ? { opening_balance_cents: openingBalanceCents, cutover_date: selectedCutover }
        : {}),
    });
  }

  return (
    <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/70 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="animate-panel-fade max-w-md w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Add Account</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Account Name</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Amex Cobalt"
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Institution</label>
              <select
                value={institution}
                onChange={(e) => setInstitution(e.target.value as Institution)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                <option value="cibc">CIBC</option>
                <option value="amex">Amex</option>
                <option value="scotia">Scotiabank</option>
                <option value="td">TD</option>
                <option value="cash">Cash</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Type</label>
              <select
                value={accountType}
                onChange={(e) => setAccountType(e.target.value as AccountType)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                <option value="chequing">Chequing</option>
                <option value="savings">Savings</option>
                <option value="credit">Credit</option>
                <option value="cash">Cash</option>
              </select>
            </div>
          </div>

          <div>
            <div className="flex items-center gap-1 mb-1">
              <label className="text-xs text-slate-400">Budget Scope</label>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                label="Explain On-Budget vs. Tracking accounts"
              />
            </div>
            <select
              value={accountScope}
              onChange={(e) => setAccountScope(e.target.value as AccountScope)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            >
              <option value="on_budget">On-Budget (Liquid Cash or Active Credit Card)</option>
              <option value="tracking">Tracking (Off-Budget Investments / TFSA / RRSP)</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Card Last 4 or 5 (optional)
              </label>
              <input
                type="text"
                maxLength={5}
                pattern="\d{4,5}"
                value={cardLast4}
                onChange={(e) => setCardLast4(e.target.value)}
                placeholder="1001 or 10004"
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Currency</label>
              <input
                type="text"
                maxLength={3}
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 uppercase"
              />
            </div>
          </div>

          <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <span className="text-xs font-medium text-slate-200">
                  Starting Balance (Optional · One-Time)
                </span>
                <LegendHelpButton
                  sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                  label="Explain Starting Balances and Cutover Date"
                />
              </div>
              <span className="text-[10px] uppercase tracking-wider text-slate-500">
                Locked once set
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Balance ({currency.trim().toUpperCase() || "CAD"})
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={startingBalanceText}
                  onChange={(e) => {
                    setStartingBalanceText(e.target.value);
                    setConfirmCreditSurplus(false);
                  }}
                  placeholder={accountType === "credit" ? "-420.00 or 0.00" : "850.00 or 0.00"}
                  className="w-full rounded-lg border border-[#1F2633] bg-[#12161F] px-3 py-1.5 text-sm text-slate-100 tabular-nums"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  As-Of / Cutover Date
                </label>
                <input
                  type="date"
                  value={cutoverDate}
                  onChange={(e) => setCutoverDate(e.target.value)}
                  className="w-full rounded-lg border border-[#1F2633] bg-[#12161F] px-3 py-1.5 text-sm text-slate-100 tabular-nums"
                />
              </div>
            </div>

            {needsCreditSignGuard && parsedStartingCents !== null && (
              <CreditPositiveBalanceGuard
                positiveCents={parsedStartingCents}
                currency={currency.trim().toUpperCase() || "CAD"}
                confirmed={confirmCreditSurplus}
                onConfirmChange={setConfirmCreditSurplus}
                onFlipNegative={() => {
                  setStartingBalanceText((-parsedStartingCents / 100).toFixed(2));
                  setConfirmCreditSurplus(false);
                }}
              />
            )}

            <p className="text-[11px] text-slate-500 leading-relaxed">
              {accountType === "credit"
                ? "Enter your current balance owed as a negative number (e.g. -420.00), or 0.00 if paid off. Statement rows on or before this date are automatically skipped."
                : "Enter what is currently in this account as of this date (or 0.00). Statement rows on or before this date are automatically skipped."}
            </p>
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-[#1F2633]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#1F2633] px-4 py-2 text-sm text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={createMutation.isPending || (needsCreditSignGuard && !confirmCreditSurplus)}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {createMutation.isPending ? "Creating..." : "Create Account"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SetOpeningBalanceModal({
  account,
  onClose,
}: {
  account: AccountResponse;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [amountText, setAmountText] = useState("");
  const [cutoverDate, setCutoverDate] = useState(() => todayIso());
  const [notes, setNotes] = useState("");
  const [confirmCreditSurplus, setConfirmCreditSurplus] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const parsedCents = useMemo(
    () => (amountText.trim() !== "" ? parseDollarsToCents(amountText) : null),
    [amountText],
  );
  const needsCreditSignGuard =
    account.account_type === "credit" && parsedCents !== null && parsedCents > 0;

  const mutation = useMutation({
    mutationFn: () => {
      const cents = parseDollarsToCents(amountText);
      if (cents === null || cents === 0) {
        throw new Error("Enter a non-zero starting balance (use negative for credit card debt owed).");
      }
      if (account.account_type === "credit" && cents > 0 && !confirmCreditSurplus) {
        throw new Error(
          "Credit card balance owed should be negative. Flip the sign or confirm credit surplus.",
        );
      }
      return api.createOpeningBalance(account.id, {
        amount_cents: cents,
        cutover_date: cutoverDate,
        notes: notes.trim() || null,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      pushToast({
        message: `Starting balance saved for ${account.name}`,
        tone: "success",
      });
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to set starting balance.",
      );
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    mutation.mutate();
  }

  return (
    <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="animate-panel-fade max-w-md w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-100">Set Starting Balance</h2>
            <p className="text-xs text-slate-400">
              {account.name} ({account.account_type})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close starting balance modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Starting Balance ({account.currency})
            </label>
            <input
              type="text"
              inputMode="decimal"
              required
              value={amountText}
              onChange={(e) => {
                setAmountText(e.target.value);
                setConfirmCreditSurplus(false);
              }}
              placeholder={account.account_type === "credit" ? "-950.00" : "12400.00"}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
            />
            {needsCreditSignGuard && parsedCents !== null && (
              <div className="mt-2">
                <CreditPositiveBalanceGuard
                  positiveCents={parsedCents}
                  currency={account.currency}
                  confirmed={confirmCreditSurplus}
                  onConfirmChange={setConfirmCreditSurplus}
                  onFlipNegative={() => {
                    setAmountText((-parsedCents / 100).toFixed(2));
                    setConfirmCreditSurplus(false);
                  }}
                />
              </div>
            )}
            <p className="mt-1 text-[11px] text-slate-500">
              {account.account_type === "credit"
                ? "Enter a negative number for pre-existing credit card balance owed (e.g. -950.00)."
                : "Enter your cleared account balance as of the cutover date."}
            </p>
          </div>

          <div>
            <div className="flex items-center gap-1 mb-1">
              <label className="text-xs text-slate-400">Cutover Date</label>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                label="Explain Cutover Date fence"
              />
            </div>
            <input
              type="date"
              required
              value={cutoverDate}
              onChange={(e) => setCutoverDate(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Statement rows posted on or before this date will be fenced out automatically to
              prevent double-counting.
            </p>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">Notes (optional)</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Cutover snapshot"
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-[#1F2633]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#1F2633] px-4 py-2 text-sm text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending || (needsCreditSignGuard && !confirmCreditSurplus)}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {mutation.isPending ? "Saving..." : "Commit Starting Balance"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function CreditPositiveBalanceGuard({
  positiveCents,
  currency,
  confirmed,
  onConfirmChange,
  onFlipNegative,
}: {
  positiveCents: number;
  currency: string;
  confirmed: boolean;
  onConfirmChange: (checked: boolean) => void;
  onFlipNegative: () => void;
}) {
  return (
    <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 space-y-2 text-xs">
      <div className="flex items-start gap-2 text-amber-200">
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <div className="leading-relaxed">
          <span className="font-semibold text-amber-300">Did you mean negative?</span> A positive
          balance (
          <span className="font-semibold tabular-nums">
            +{formatCents(positiveCents, currency)}
          </span>
          ) on a credit card means the bank owes <em>you</em> a credit surplus. If you owe this
          amount, flip it to negative.
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
        <button
          type="button"
          onClick={onFlipNegative}
          className="rounded-md bg-amber-400 px-2.5 py-1 text-xs font-semibold text-[#0B0E14] hover:bg-amber-300 tabular-nums"
        >
          Use {formatCents(-positiveCents, currency)} (Balance Owed)
        </button>
        <label className="inline-flex items-center gap-1.5 text-[11px] text-amber-200/90 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => onConfirmChange(e.target.checked)}
            className="rounded border-amber-500/50 bg-[#0B0E14] accent-amber-400"
          />
          <span>Yes, this is a credit surplus</span>
        </label>
      </div>
    </div>
  );
}


function StatementTransactionsExpandedRow({
  statement,
}: {
  statement: StatementUploadSummary;
}) {
  const txQuery = useQuery({
    queryKey: ["statement-transactions", statement.upload_id],
    queryFn: () => api.listStatementTransactions(statement.upload_id),
  });

  const txs = txQuery.data ?? [];

  return (
    <tr className="bg-[#0F131B]">
      <td colSpan={8} className="px-6 py-4">
        <div className="animate-panel-fade space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="text-slate-300 font-medium">
              Transactions in{" "}
              <span className="font-mono text-slate-100">{statement.filename}</span>
              <span className="ml-2 text-slate-500">
                ({statement.rows_total} raw rows: {statement.rows_inserted} inserted,{" "}
                {statement.rows_merged} merged, {statement.rows_queued} queued,{" "}
                {statement.rows_skipped} skipped)
              </span>
            </div>
            <div className="flex items-center gap-3">
              {statement.statement_min_date && statement.statement_max_date && (
                <span className="text-slate-400 tabular-nums">
                  Span: {formatIsoDateWithYear(statement.statement_min_date)} →{" "}
                  {formatIsoDateWithYear(statement.statement_max_date)}
                </span>
              )}
              <a
                href={api.statementExportCsvUrl(statement.upload_id)}
                download
                className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Export Categorized CSV
              </a>
            </div>
          </div>

          {txQuery.isLoading ? (
            <div className="text-xs text-slate-500 py-3">Loading statement transactions...</div>
          ) : txQuery.isError ? (
            <div className="text-xs text-rose-300 py-2">
              Failed to load transactions for this statement.
            </div>
          ) : txs.length === 0 ? (
            <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] px-4 py-4 text-xs text-slate-500">
              No active ledger transactions are currently linked to this upload (all rows may have
              been skipped by cutover/dedup or are pending in Reconcile).
            </div>
          ) : (
            <div className="rounded-lg border border-[#1F2633] bg-[#0B0E14] overflow-hidden">
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2633] bg-[#12161F] text-[10px] uppercase tracking-wider text-slate-400">
                      <th className="py-2 px-3">Posted</th>
                      <th className="py-2 px-3">Merchant</th>
                      <th className="py-2 px-3">Cycle</th>
                      <th className="py-2 px-3">Type</th>
                      <th className="py-2 px-3">Status</th>
                      <th className="py-2 px-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2633]">
                    {txs.map((tx) => (
                      <tr key={tx.id} className="hover:bg-[#171C27]">
                        <td className="py-2 px-3 whitespace-nowrap text-slate-300 tabular-nums">
                          {formatIsoDate(tx.posted_date ?? tx.effective_date)}
                        </td>
                        <td className="py-2 px-3 text-slate-200">
                          <div className="font-medium">{tx.merchant_raw}</div>
                          {tx.bank_merchant_raw && tx.bank_merchant_raw !== tx.merchant_raw && (
                            <div className="text-[10px] font-mono text-slate-500">
                              {tx.bank_merchant_raw}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap text-slate-400 tabular-nums">
                          {tx.cycle_key}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1.5 text-slate-300">
                            <span
                              className="h-1.5 w-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: TX_TYPE_LABEL[tx.tx_type].dot }}
                            />
                            <span>{TX_TYPE_LABEL[tx.tx_type].label}</span>
                          </span>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <StatusDot status={tx.reconciliation_status} />
                        </td>
                        <td
                          className={`py-2 px-3 whitespace-nowrap text-right font-semibold tabular-nums ${
                            tx.amount_cents < 0 ? "text-rose-400" : "text-emerald-400"
                          }`}
                        >
                          {formatCents(tx.amount_cents, tx.currency, true)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}


function EditAccountModal({
  account,
  onClose,
}: {
  account: AccountResponse;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [name, setName] = useState(account.name);
  const [institution, setInstitution] = useState<Institution>(account.institution);
  const [accountType, setAccountType] = useState<AccountType>(account.account_type);
  const [accountScope, setAccountScope] = useState<AccountScope>(account.account_scope);
  const [cardLast4, setCardLast4] = useState(account.card_last4 ?? "");
  const [currency, setCurrency] = useState(account.currency);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const editMutation = useMutation({
    mutationFn: (payload: AccountPatch) => api.patchAccount(account.id, payload),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["transactions"] });
      void queryClient.invalidateQueries({ queryKey: ["budget"] });
      void queryClient.invalidateQueries({ queryKey: ["annual-plan"] });
      pushToast({ message: `Updated ${updated.name}`, tone: "success" });
      onClose();
    },
    onError: (err: unknown) => {
      setErrorMsg(err instanceof ApiError ? err.message : "Failed to update account.");
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    editMutation.mutate({
      name: name.trim(),
      institution,
      account_type: accountType,
      account_scope: accountScope,
      card_last4: cardLast4.trim() ? cardLast4.trim() : null,
      currency: currency.trim().toUpperCase() || "CAD",
    });
  }

  return (
    <div className="animate-backdrop-fade fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="animate-panel-fade max-w-md w-full rounded-2xl border border-white/[0.08] bg-[#12161F] p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Edit Account</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200"
            aria-label="Close edit account modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Account Name</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Institution</label>
              <select
                value={institution}
                onChange={(e) => setInstitution(e.target.value as Institution)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                <option value="cibc">CIBC</option>
                <option value="amex">Amex</option>
                <option value="scotia">Scotiabank</option>
                <option value="td">TD</option>
                <option value="cash">Cash</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Type</label>
              <select
                value={accountType}
                onChange={(e) => setAccountType(e.target.value as AccountType)}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
              >
                <option value="chequing">Chequing</option>
                <option value="savings">Savings</option>
                <option value="credit">Credit</option>
                <option value="cash">Cash</option>
              </select>
            </div>
          </div>

          <div>
            <div className="flex items-center gap-1 mb-1">
              <label className="text-xs text-slate-400">Budget Scope</label>
              <LegendHelpButton
                sectionId={LEGEND_SECTION_IDS.CYCLES_AND_INCOME}
                label="Explain On-Budget vs. Tracking accounts"
              />
            </div>
            <select
              value={accountScope}
              onChange={(e) => setAccountScope(e.target.value as AccountScope)}
              className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100"
            >
              <option value="on_budget">On-Budget (Liquid Cash or Active Credit Card)</option>
              <option value="tracking">Tracking (Off-Budget Investments / TFSA / RRSP)</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Card Last 4 or 5 (optional)
              </label>
              <input
                type="text"
                maxLength={5}
                pattern="\d{4,5}"
                value={cardLast4}
                onChange={(e) => setCardLast4(e.target.value)}
                placeholder="1001 or 10004"
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Currency</label>
              <input
                type="text"
                maxLength={3}
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                className="w-full rounded-lg border border-[#1F2633] bg-[#0B0E14] px-3 py-2 text-sm text-slate-100 uppercase"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-[#1F2633]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#1F2633] px-4 py-2 text-sm text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={editMutation.isPending}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-[#0B0E14] hover:bg-emerald-400 disabled:opacity-50"
            >
              {editMutation.isPending ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
