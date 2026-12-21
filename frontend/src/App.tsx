import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { BudgetLegendProvider } from "./components/BudgetLegendContext";
import { Layout } from "./components/Layout";
import { ToastProvider } from "./components/ToastContext";
import { BudgetPage } from "./pages/BudgetPage";
import { CapturePage } from "./pages/CapturePage";
import { LedgerPage } from "./pages/LedgerPage";
import { ReceiptsPage } from "./pages/ReceiptsPage";
import { ReconcilePage } from "./pages/ReconcilePage";
import { StatementsPage } from "./pages/StatementsPage";

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <BudgetLegendProvider>
          <Layout>
            <Routes>
              <Route path="/" element={<LedgerPage />} />
              <Route path="/budget" element={<BudgetPage />} />
              <Route path="/capture" element={<CapturePage />} />
              <Route path="/receipts" element={<ReceiptsPage />} />
              <Route path="/statements" element={<StatementsPage />} />
              <Route path="/reconcile" element={<ReconcilePage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Layout>
        </BudgetLegendProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
