import { useMutation, useQuery } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import { ru } from "date-fns/locale";
import { CalendarClock, Check, Loader2 } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { AttendanceStatus } from "@shared/schema";

type UnmarkedBooking = {
  bookingId: string;
  studentId: string;
  studentName: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
};

/** Компактный набор быстрых отметок для списка пропущенных. */
const QUICK_MARKS: { status: AttendanceStatus; label: string; className: string }[] = [
  {
    status: "attended",
    label: "Пришёл",
    className:
      "border-green-300 text-green-700 hover:bg-green-50 dark:border-green-800 dark:text-green-300 dark:hover:bg-green-900/30",
  },
  {
    status: "late",
    label: "Опоздал",
    className:
      "border-yellow-300 text-yellow-700 hover:bg-yellow-50 dark:border-yellow-800 dark:text-yellow-300 dark:hover:bg-yellow-900/30",
  },
  {
    status: "excused",
    label: "Уваж.",
    className:
      "border-blue-300 text-blue-700 hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-900/30",
  },
  {
    status: "no_show",
    label: "Прогул",
    className:
      "border-red-300 text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-900/30",
  },
];

function formatDay(date: string): string {
  try {
    return format(parseISO(`${date}T12:00:00`), "d MMM, EEEEEEE", { locale: ru });
  } catch {
    return date;
  }
}

export function UnmarkedBookingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { toast } = useToast();

  const { data = [], isLoading } = useQuery<UnmarkedBooking[]>({
    queryKey: ["/api/trainer/unmarked-bookings"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/trainer/unmarked-bookings");
      return r.json();
    },
    enabled: open,
    staleTime: 30_000,
  });

  const markMutation = useMutation({
    mutationFn: async ({
      bookingId,
      status,
    }: {
      bookingId: string;
      status: AttendanceStatus;
    }) => {
      const r = await apiRequest("PATCH", `/api/trainer/bookings/${bookingId}/attendance`, {
        status,
        note: null,
      });
      return r.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/trainer/unmarked-bookings"] });
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      queryClient.invalidateQueries({ queryKey: ["/api/trainer/students"] });
      queryClient.invalidateQueries({ queryKey: ["payment-status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/trainer/students", undefined, "attendance-stats"] });
    },
    onError: (e: any) =>
      toast({ title: "Ошибка", description: e?.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CalendarClock className="h-5 w-5 text-amber-600" />
            Неотмеченные тренировки
          </DialogTitle>
          <DialogDescription>
            Прошедшие тренировки без отметки посещаемости за последние 60 дней.
            Отметьте их здесь — абонемент спишется так же, как в расписании.
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <div className="flex justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
          </div>
        ) : data.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center">
            <Check className="h-8 w-8 text-green-600" />
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Все прошедшие тренировки отмечены
            </p>
          </div>
        ) : (
          <div className="max-h-[60vh] space-y-2 overflow-y-auto pr-1">
            {data.map((item) => {
              const pending =
                markMutation.isPending && markMutation.variables?.bookingId === item.bookingId;
              return (
                <div
                  key={item.bookingId}
                  className="rounded-lg border bg-amber-50/70 p-2.5 dark:bg-amber-950/20 dark:border-amber-900"
                  data-testid={`unmarked-item-${item.bookingId}`}
                >
                  <div className="flex items-baseline justify-between gap-2 flex-wrap">
                    <span className="text-sm font-medium text-gray-900 dark:text-white">
                      {item.studentName}
                    </span>
                    <span className="text-xs text-gray-600 dark:text-gray-300 tabular-nums">
                      {formatDay(item.date)} · {item.time}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {QUICK_MARKS.map((mark) => (
                      <Button
                        key={mark.status}
                        type="button"
                        size="sm"
                        variant="outline"
                        className={`h-7 px-2 text-xs ${mark.className}`}
                        disabled={markMutation.isPending}
                        onClick={() =>
                          markMutation.mutate({
                            bookingId: item.bookingId,
                            status: mark.status,
                          })
                        }
                        data-testid={`unmarked-${item.bookingId}-${mark.status}`}
                      >
                        {pending && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                        {mark.label}
                      </Button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
