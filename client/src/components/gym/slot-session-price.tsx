import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { useGymStore } from "@/store/gym-store";
import type { SessionPriceBreakdown } from "@shared/consents-pricing";
import type { StudentPaymentStatus } from "@shared/schema";

type Summary = {
  sessionPrice: SessionPriceBreakdown;
  exemptTrainerPayment?: boolean;
};

const formatSlotPrice = (studentIds: string[]): string | null => {
  const ids = Array.from(new Set(studentIds.filter(Boolean)));
  if (ids.length === 0) return null;
  return ids.join(",");
};

type SlotSessionPriceProps = {
  studentIds: string[];
  /** Дата слота (YYYY-MM-DD) — обязательна при onlyWhenPaid. */
  dateStr?: string;
  inline?: boolean;
  className?: string;
  /**
   * Цена = отметка об оплате: без оплаты на дату слота показываем 0 ₽,
   * после того как тренер отметит оплату — фактическую цену тренировки.
   * Применяется только к уже записанным ученикам.
   */
  onlyWhenPaid?: boolean;
};

export function SlotSessionPrice({
  studentIds,
  dateStr,
  inline = false,
  className,
  onlyWhenPaid = false,
}: SlotSessionPriceProps) {
  const { isTrainer } = useGymStore();
  const key = formatSlotPrice(studentIds);
  const ids = key ? key.split(",") : [];
  const trainer = isTrainer();
  const checkPayment = onlyWhenPaid && Boolean(dateStr);

  const queries = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["/api/users", id, "account-summary", "slot-price"] as const,
      queryFn: async () => {
        const r = await apiRequest("GET", `/api/users/${id}/account-summary`);
        return r.json() as Promise<Summary>;
      },
      staleTime: 5 * 60_000,
      gcTime: 30 * 60_000,
    })),
  });

  // Статус оплаты на дату слота. Ключ совпадает с useStudentPaymentStatus,
  // поэтому отметка оплаты тренером инвалидирует кэш и цена в слоте обновляется сама.
  const paymentQueries = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["payment-status", id, dateStr, trainer ? "trainer" : "student"] as const,
      queryFn: async () => {
        const url = trainer
          ? `/api/trainer/students/${id}/payment-status?date=${encodeURIComponent(dateStr ?? "")}`
          : `/api/student/payment-status/${id}?date=${encodeURIComponent(dateStr ?? "")}`;
        const r = await apiRequest("GET", url);
        return r.json() as Promise<StudentPaymentStatus>;
      },
      staleTime: 30_000,
      retry: 2,
      enabled: checkPayment,
    })),
  });

  const label = useMemo(() => {
    if (!key) return null;
    if (onlyWhenPaid && !dateStr) return null;
    if (queries.some((q) => q.isLoading)) return null;
    // Не удалось определить оплату — лучше скрыть цену, чем показать неверную.
    if (checkPayment && paymentQueries.some((q) => q.isLoading || q.isError)) return null;

    const effectivePrices: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      const summary = queries[i].data as Summary | undefined;
      if (!summary) continue;
      // Тренер снял требование оплаты — цену в слоте не показываем.
      if (summary.exemptTrainerPayment) continue;

      const price = summary.sessionPrice.totalPriceRub;
      if (checkPayment) {
        const status = paymentQueries[i].data as StudentPaymentStatus | undefined;
        // Нет оплаты на дату слота — 0 ₽; после отметки — цена тренировки.
        effectivePrices.push(status?.hasTrainerPayment ? price : 0);
      } else {
        effectivePrices.push(price);
      }
    }

    if (effectivePrices.length === 0) return null;
    const unique = Array.from(new Set(effectivePrices));
    return unique.length === 1 ? `${unique[0]} ₽` : `от ${Math.min(...unique)} ₽`;
  }, [key, dateStr, ids, onlyWhenPaid, checkPayment, queries, paymentQueries]);

  if (!label) return null;

  const priceNode = inline ? (
    <span
      className={cn(
        "text-xs font-semibold text-blue-700 dark:text-blue-300 tabular-nums shrink-0",
        className,
      )}
      data-testid="slot-session-price"
    >
      {label}
    </span>
  ) : (
    <p
      className={cn(
        "text-sm font-semibold text-blue-700 dark:text-blue-300 text-center tabular-nums",
        className,
      )}
      data-testid="slot-session-price"
    >
      {label}
    </p>
  );

  return priceNode;
}
