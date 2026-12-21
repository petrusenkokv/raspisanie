import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Clock, Users, LogIn, UserPlus, X, Check, Lock, Unlock, Pencil, RotateCcw, ArrowLeftRight, Repeat } from "lucide-react";
import { RescheduleDialog } from "./reschedule-dialog";
import { Input } from "@/components/ui/input";
import { type TimeSlotWithBookings, type AttendanceStatus } from "@shared/schema";
import { BookingPaymentBadges, useStudentPaymentStatus, useStudentUnpaidTrainings } from "./booking-payment-badges";
import { isMembershipBookingBlocked, isUnpaidTrainingsBookingBlocked } from "@shared/membership-grace";
import {
  MEMBERSHIP_BOOKING_BLOCK_MESSAGE,
  UNPAID_TRAININGS_BOOKING_BLOCK_MESSAGE,
} from "@shared/membership-booking";
import { useGymStore } from "@/store/gym-store";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { ConfirmedBookingHint } from "./confirmed-booking-hint";
import { BookingSourceBadge } from "./booking-source-badge";
import { SlotSessionPrice } from "./slot-session-price";
import { CalendarCellHint, type CalendarCellHintLevel } from "./calendar-cell-hint";
import { useTrainerBookingCancel } from "./trainer-cancel-booking";
import { useStudentBookingCancel } from "./student-cancel-booking";
import {
  formatStudentShortName,
  shouldShowMembershipBadge,
  shouldShowTrainerPaymentBadge,
  hasIndividualTrainingBookings,
} from "@/lib/utils-gym";
import {
  dayCardStudentBookedClasses,
  dayCardStudentFillClasses,
  getStudentSlotFillLevel,
  isBookingSickOnDate,
} from "@/lib/slot-availability-ui";
import { getBlockedSlotLabel } from "@shared/block-display";
import { BlockNoteDialog } from "./block-note-dialog";
import { StudentBookingRowActions } from "./student-booking-row-actions";
import { MembershipBlockedButton } from "./membership-blocked-button";

function minutesUntilSlotMoscow(date: string, time: string): number {
  const t = time.length >= 5 ? time.slice(0, 5) : time;
  const ms = new Date(`${date}T${t}:00+03:00`).getTime();
  if (isNaN(ms)) return Number.POSITIVE_INFINITY;
  return Math.round((ms - Date.now()) / 60_000);
}

interface TimeSlotProps {
  timeSlot: TimeSlotWithBookings;
  onBook: (timeSlotId: string) => void;
  onCancel: (bookingId: string, message?: string) => void;
  onConfirm: (bookingId: string) => void;
  onLoginRequest: (mode?: "login" | "register") => void;
  onTrainerBook?: (timeSlotId: string) => void;
  onTrainerBookIndividualWarning?: (timeSlotId: string) => void;
  familyStudentIds?: string[];
  layout?: "card" | "embedded";
  /** true = ученик ожидает одобрения тренера */
  isPendingApproval?: boolean;
  /** true = ученик выбрал ознакомительную тренировку и ещё не посещал */
  wantsIntroductoryTraining?: boolean;
}

export function TimeSlot({ timeSlot, onBook, onCancel, onConfirm, onLoginRequest, onTrainerBook, onTrainerBookIndividualWarning, familyStudentIds = [], layout = "card", isPendingApproval = false, wantsIntroductoryTraining = false }: TimeSlotProps) {
  const isEmbedded = layout === "embedded";
  const { currentUser, isTrainer } = useGymStore();
  const { toast } = useToast();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [rescheduleBooking, setRescheduleBooking] = useState<{
    id: string; studentId: string;
  } | null>(null);
  const { requestCancel: requestTrainerCancel, dialog: trainerCancelDialog } =
    useTrainerBookingCancel(onCancel);
  const { requestCancel: requestStudentCancel, dialog: studentCancelDialog } =
    useStudentBookingCancel(onCancel);

  const { data: scheduleSettings } = useQuery<{
    bookingDeadlineHours?: number;
    cancelDeadlineHours?: number;
  }>({
    queryKey: ["/api/schedule/settings"],
    staleTime: 60_000,
  });
  const bookingDeadlineH = scheduleSettings?.bookingDeadlineHours ?? 0;
  const cancelDeadlineH = scheduleSettings?.cancelDeadlineHours ?? 0;
  const minutesUntil = minutesUntilSlotMoscow(timeSlot.date, timeSlot.time);
  const tooLateToBook =
    !isTrainer() && bookingDeadlineH > 0 && minutesUntil <= bookingDeadlineH * 60;
  const tooLateToCancel =
    !isTrainer() && cancelDeadlineH > 0 && minutesUntil <= cancelDeadlineH * 60;

  const showFamilyRowActions = !!currentUser && !isTrainer();

  const [blockNoteDialogOpen, setBlockNoteDialogOpen] = useState(false);

  const blockMutation = useMutation({
    mutationFn: async (vars: { blocked: boolean; blockNote?: string | null }) => {
      const r = await apiRequest("PATCH", `/api/trainer/time-slots/${timeSlot.id}/block`, vars);
      return r.json();
    },
    onSuccess: (data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      setBlockNoteDialogOpen(false);
      toast({
        title: vars.blocked ? "Слот заблокирован" : "Слот открыт",
        description: vars.blocked && data.cancelledCount > 0
          ? `Отменено записей: ${data.cancelledCount}`
          : !vars.blocked && data.restoredCount > 0
            ? `Восстановлено записей: ${data.restoredCount}`
            : undefined,
      });
    },
    onError: (e: any) => toast({ title: "Ошибка", description: e?.message, variant: "destructive" }),
  });

  const [capPopoverOpen, setCapPopoverOpen] = useState(false);
  const [capInput, setCapInput] = useState<number>(timeSlot.maxCapacity);
  const isManualCap = (timeSlot as any).isManualCapacity as boolean | undefined;

  const capacityMutation = useMutation({
    mutationFn: async (capacity: number | null) => {
      const r = await apiRequest("PATCH", `/api/trainer/time-slots/${timeSlot.id}/capacity`, { capacity });
      return r.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      setCapPopoverOpen(false);
      toast({ title: "Количество мест обновлено" });
    },
    onError: (e: any) =>
      toast({ title: "Ошибка", description: e?.message, variant: "destructive" }),
  });

  const attendanceMutation = useMutation({
    mutationFn: async ({
      bookingId,
      status,
      note,
    }: {
      bookingId: string;
      status: AttendanceStatus | null;
      note?: string | null;
    }) => {
      const r = await apiRequest("PATCH", `/api/trainer/bookings/${bookingId}/attendance`, {
        status,
        note: status ? (note ?? null) : null,
      });
      return r.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      queryClient.invalidateQueries({ queryKey: ["/api/trainer/students"] });
      queryClient.invalidateQueries({ queryKey: ["payment-status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/trainer/unmarked-bookings"] });
      queryClient.invalidateQueries({ queryKey: ["/api/student/unpaid-trainings"] });
    },
    onError: (e: any) => toast({ title: "Ошибка", description: e?.message, variant: "destructive" }),
  });

  // Attendance marks available from slot start (Moscow time)
  const slotStarted = minutesUntil <= 0;

  const isFull = timeSlot.availableSpots === 0;
  const isBlocked = timeSlot.isBlocked;
  // Индивидуальная тренировка — запись только в свободный слот (без других записей)
  const individualSlotBusy =
    !isTrainer() &&
    (currentUser as any)?.wantsIndividualTraining === true &&
    timeSlot.bookings.length > 0;
  const blockReason = timeSlot.blockReason;
  const blockNote = timeSlot.blockNote;
  const blockedLabel = getBlockedSlotLabel(blockReason, blockNote);

  const bookingStudentIds =
    familyStudentIds.length > 0
      ? familyStudentIds
      : currentUser?.id
        ? [currentUser.id]
        : [];
  const isParentUser = currentUser?.role === "parent" || !!(currentUser as any)?.isParent;
  const familyBookings = timeSlot.bookings.filter(
    (booking) =>
      booking.status !== "cancelled" && bookingStudentIds.includes(booking.studentId),
  );
  const userBooking =
    familyBookings.find((booking) => booking.studentId === currentUser?.id) ??
    familyBookings[0];
  const bookedPersonName = userBooking
    ? formatStudentShortName(userBooking.student)
    : "";
  const isBookingForCurrentUser = !!userBooking && userBooking.studentId === currentUser?.id;
  const familyBookedNames = familyBookings
    .map((b) => formatStudentShortName(b.student))
    .filter(Boolean);
  const bookingOwnerTitle = !userBooking
    ? ""
    : isBookingForCurrentUser
      ? "Вы записаны!"
      : `Записан ребёнок: ${bookedPersonName}`;
  const bookingOwnerSubtitle = !userBooking
    ? ""
    : isBookingForCurrentUser
      ? "Тренер подтвердил запись"
      : "Запись оформлена с вашего аккаунта";

  const confirmedBookings = timeSlot.bookings.filter(b => b.status === "confirmed");
  const pendingBookings = timeSlot.bookings.filter(b => b.status === "pending");
  const allActiveBookings = [...confirmedBookings, ...pendingBookings];
  // Больные ученики остаются записанными, но для тренера их место временно свободно.
  const healthyActiveBookings = allActiveBookings.filter(
    (b) => !isBookingSickOnDate(b, timeSlot.date),
  );
  const sickCount = allActiveBookings.length - healthyActiveBookings.length;
  const trainerFull = isTrainer() && healthyActiveBookings.length >= timeSlot.maxCapacity;
  const trainerAlmostFull =
    isTrainer() && healthyActiveBookings.length === timeSlot.maxCapacity - 1;
  // Прошедшие подтверждённые записи без отметки: тренер видит, где пропустил отметку.
  const unmarkedPastCount = slotStarted
    ? confirmedBookings.filter(
        (b) => !b.attendanceStatus && !isBookingSickOnDate(b, timeSlot.date),
      ).length
    : 0;

  const getSlotStatus = () => {
    if (isBlocked) return "blocked";
    if (isTrainer()) {
      if (trainerFull) return "full";
      if (trainerAlmostFull) return "almost-full";
      return "available";
    }
    if (isFull) return "full";
    return "available";
  };

  const statusStyles = {
    blocked: "bg-gray-200 dark:bg-gray-700 border-gray-300",
    full: "bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800",
    "almost-full": "bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800",
    available: "bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800",
  };

  const status = getSlotStatus();
  const isGuest = !currentUser;

  const isDirectSelfBooking = currentUser?.role === "student";
  const showSelfMembershipBadge =
    !!currentUser &&
    !isTrainer() &&
    isDirectSelfBooking &&
    shouldShowMembershipBadge(currentUser);
  const { data: selfPaymentStatus } = useStudentPaymentStatus(
    showSelfMembershipBadge ? currentUser?.id : undefined,
    timeSlot.date,
    showSelfMembershipBadge,
  );
  const blockedByMembership =
    showSelfMembershipBadge &&
    isMembershipBookingBlocked(selfPaymentStatus);
  // Неоплаченные тренировки блокируют запись ученика за себя.
  const selfBookingCheck = !!currentUser && !isTrainer() && isDirectSelfBooking && !isBlocked;
  const { data: selfUnpaid } = useStudentUnpaidTrainings(
    selfBookingCheck ? currentUser?.id : undefined,
    selfBookingCheck,
  );
  const blockedByDebt = selfBookingCheck && isUnpaidTrainingsBookingBlocked(selfUnpaid?.count);
  const bookingBlocked = blockedByMembership || blockedByDebt;
  const bookingBlockedMessage = blockedByDebt
    ? UNPAID_TRAININGS_BOOKING_BLOCK_MESSAGE
    : MEMBERSHIP_BOOKING_BLOCK_MESSAGE;
  const studentFillLevel = getStudentSlotFillLevel(
    isBlocked,
    isFull,
    allActiveBookings.length,
  );
  const dayHintLevel: CalendarCellHintLevel = (() => {
    if (isBlocked) return "blocked";
    if (familyBookings.length > 0) return "booked";
    if (isGuest) {
      if (isFull) return "guest-full";
      if (allActiveBookings.length > 0) return "partial";
      return "guest-empty";
    }
    if (isFull) return "full";
    if (allActiveBookings.length > 0) return "partial";
    return "empty";
  })();
  const cardStatusStyle = (() => {
    if (isTrainer()) return statusStyles[status];
    if (isBlocked) return dayCardStudentFillClasses.blocked;
    if (familyBookings.length > 0) return dayCardStudentBookedClasses;
    if (isGuest) {
      if (isFull) return dayCardStudentFillClasses.full;
      if (allActiveBookings.length > 0) return dayCardStudentFillClasses.partial;
      return dayCardStudentFillClasses.empty;
    }
    return dayCardStudentFillClasses[studentFillLevel];
  })();

  const handleCardClick = () => {
    if (!currentUser && !isBlocked && !isFull) {
      setPopoverOpen(true);
    }
  };

  const handleLoginClick = (mode?: "login" | "register") => {
    setPopoverOpen(false);
    onLoginRequest(mode);
  };

  const cardContent = (
    <Card
      className={cn(
        isEmbedded ? "border-0 shadow-none bg-transparent p-0" : "p-2.5 sm:p-4 transition-all duration-200 sm:hover:shadow-md",
        !isEmbedded && !currentUser && !isBlocked && !isFull && "cursor-pointer",
        !isEmbedded && cardStatusStyle,
      )}
      onClick={isEmbedded ? undefined : handleCardClick}
    >
      {/* Header */}
      {!isEmbedded && (
      <div className="flex items-center justify-between mb-1.5 sm:mb-3">
        <div className="flex items-center gap-1.5 sm:gap-2">
          <Clock className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-gray-600 dark:text-gray-400" />
          <span className="text-sm sm:text-base font-semibold text-gray-900 dark:text-white tabular-nums">
            {timeSlot.time}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {isTrainer() ? (
            <>
              <Badge
                variant={status === "available" ? "default" : "secondary"}
                className="text-xs notranslate"
              >
                {status === "blocked"
                  ? blockedLabel
                  : status === "full"
                    ? "Занято"
                    : status === "almost-full"
                      ? "Почти полно"
                      : "Свободно"}
              </Badge>
              {unmarkedPastCount > 0 && (
                <Badge
                  variant="secondary"
                  className="text-xs border-amber-300 bg-amber-100 text-amber-800 dark:border-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
                  title="Есть прошедшие тренировки без отметки посещаемости"
                  data-testid={`badge-unmarked-${timeSlot.id}`}
                >
                  Не отмечено: {unmarkedPastCount}
                </Badge>
              )}
            </>
          ) : (
            <CalendarCellHint fillLevel={dayHintLevel} layout="day" />
          )}

          {!isBlocked && isTrainer() && (
            <Popover open={capPopoverOpen} onOpenChange={(o) => {
              setCapPopoverOpen(o);
              if (o) setCapInput(timeSlot.maxCapacity);
            }}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  onClick={(e) => e.stopPropagation()}
                  className={cn(
                    "flex items-center gap-1 text-sm rounded px-1.5 py-0.5 hover:bg-gray-200/60 dark:hover:bg-gray-700/60",
                    isManualCap
                      ? "text-blue-700 dark:text-blue-300 font-medium"
                      : "text-gray-600 dark:text-gray-400"
                  )}
                  title={isManualCap ? "Особое количество мест для этого слота" : "Изменить количество мест"}
                  data-testid={`button-edit-capacity-${timeSlot.id}`}
                >
                  <Users className="h-3 w-3" />
                  <span>
                    {healthyActiveBookings.length}
                    {sickCount > 0 ? `+${sickCount} бол.` : ""}/{timeSlot.maxCapacity}
                  </span>
                  <Pencil className="h-3 w-3 opacity-60" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-64 p-3" side="top" onClick={(e) => e.stopPropagation()}>
                <div className="space-y-3">
                  <div>
                    <p className="text-sm font-semibold text-gray-900 dark:text-white">
                      Места на {timeSlot.time}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Записано: {confirmedBookings.length}. Минимум — это число.
                    </p>
                  </div>
                  <Input
                    type="number"
                    min={Math.max(1, confirmedBookings.length)}
                    max={50}
                    value={capInput}
                    onChange={(e) => setCapInput(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
                    data-testid={`input-slot-capacity-${timeSlot.id}`}
                  />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      className="flex-1"
                      disabled={capacityMutation.isPending}
                      onClick={() => capacityMutation.mutate(capInput)}
                      data-testid={`button-save-capacity-${timeSlot.id}`}
                    >
                      Сохранить
                    </Button>
                    {isManualCap && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={capacityMutation.isPending}
                        onClick={() => capacityMutation.mutate(null)}
                        title="Вернуть к значению из шаблона"
                        data-testid={`button-reset-capacity-${timeSlot.id}`}
                      >
                        <RotateCcw className="h-3 w-3" />
                      </Button>
                    )}
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          )}
        </div>
      </div>
      )}

      {isEmbedded && !currentUser && !isBlocked && !isFull && (
        <div className="space-y-3 pb-2" onClick={(e) => e.stopPropagation()}>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            Войдите, чтобы записаться на <strong>{timeSlot.time}</strong>
          </p>
          <div className="flex flex-col gap-2">
            <Button onClick={() => handleLoginClick("login")} className="w-full" size="sm">
              <LogIn className="mr-2 h-4 w-4" />
              Войти
            </Button>
            <Button onClick={() => handleLoginClick("register")} variant="outline" className="w-full" size="sm">
              <UserPlus className="mr-2 h-4 w-4" />
              Зарегистрироваться
            </Button>
          </div>
        </div>
      )}

      {isBlocked && (
        <div className="mb-1.5 sm:mb-3 rounded-md border border-gray-300 dark:border-gray-600 bg-gray-100/80 dark:bg-gray-800/60 px-2 py-1 sm:px-3 sm:py-2">
          <p className="text-xs sm:text-sm font-medium text-gray-800 dark:text-gray-200 leading-snug">
            {blockedLabel}
          </p>
        </div>
      )}

      {/* Booking Info */}
      {!isBlocked && (
        <div className="space-y-1 sm:space-y-2 mb-1.5 sm:mb-3">
          {isTrainer() ? (
            // Trainer view — show each student with cancel button
            <div className="space-y-1 sm:space-y-2">
              {allActiveBookings.map((booking) => {
                const att = booking.attendanceStatus as AttendanceStatus | null;
                const showAttendance = slotStarted && booking.status === "confirmed";
                const unmarked =
                  showAttendance && !att && !isBookingSickOnDate(booking, timeSlot.date);
                return (
                  <div
                    key={booking.id}
                    className={`rounded px-1.5 py-1 sm:px-2 sm:py-1 space-y-0.5 sm:space-y-1 ${
                      booking.status === "pending"
                        ? "bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800"
                        : unmarked
                          ? "bg-amber-50 dark:bg-amber-900/20 border border-amber-300 dark:border-amber-800"
                          : "bg-white dark:bg-gray-900"
                    }`}
                    data-testid={unmarked ? `unmarked-booking-${booking.id}` : undefined}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-sm min-w-0 flex-wrap">
                        <span className="text-gray-900 dark:text-white truncate">
                          {formatStudentShortName(booking.student)}
                        </span>
                        {unmarked && (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded border shrink-0 bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/40 dark:text-amber-200 dark:border-amber-800">
                            не отмечено
                          </span>
                        )}
                        {isBookingSickOnDate(booking, timeSlot.date) && (
                          <Badge
                            variant="secondary"
                            className="text-[10px] px-1.5 py-0.5 shrink-0 bg-amber-100 text-amber-800 border border-amber-300 dark:bg-amber-900/40 dark:text-amber-200 dark:border-amber-800"
                            title="Ученик болеет, место временно свободно для записи тренером"
                          >
                            болен
                          </Badge>
                        )}
                        {!showAttendance && att ? (
                          // Отметка есть, а занятие ещё в будущем (например, автоотметка «Уваж.»
                          // с больничного) — только показываем, менять рано.
                          <AttendanceBadge status={att} />
                        ) : showAttendance ? (
                          <AttendanceStatusPicker
                            current={att}
                            note={booking.attendanceNote}
                            disabled={attendanceMutation.isPending}
                            testId={`button-attend-${booking.id}`}
                            onMark={(status, note) =>
                              attendanceMutation.mutate({
                                bookingId: booking.id,
                                status,
                                note,
                              })
                            }
                          />
                        ) : booking.status === "pending" ? (
                          <Badge variant="secondary" className="text-xs shrink-0">
                            Заявка
                          </Badge>
                        ) : null}
                        {booking.bookingSource && (
                          <BookingSourceBadge source={booking.bookingSource} />
                        )}
                        <SlotSessionPrice studentIds={[booking.studentId]} dateStr={timeSlot.date} inline onlyWhenPaid />
                        <BookingPaymentBadges
                          studentId={booking.studentId}
                          dateStr={timeSlot.date}
                          showMembership={shouldShowMembershipBadge(booking.student)}
                          showTrainerPayment={shouldShowTrainerPaymentBadge(booking.student)}
                        />
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {booking.status === "pending" && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => onConfirm(booking.id)}
                            className="h-6 w-6 p-0 text-green-600 hover:text-green-700 hover:bg-green-50"
                            title="Подтвердить запись"
                            data-testid={`button-trainer-confirm-${booking.id}`}
                          >
                            <Check className="h-3 w-3" />
                          </Button>
                        )}
                        {!showAttendance && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setRescheduleBooking({ id: booking.id, studentId: booking.studentId })}
                            className="h-6 w-6 p-0 text-blue-400 hover:text-blue-600 hover:bg-blue-50"
                            title="Перенести запись"
                            data-testid={`button-trainer-reschedule-${booking.id}`}
                          >
                            <ArrowLeftRight className="h-3 w-3" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            requestTrainerCancel({
                              bookingId: booking.id,
                              studentName: `${booking.student.firstName} ${booking.student.lastName ?? ""}`.trim(),
                              slotDate: timeSlot.date,
                              slotTime: timeSlot.time,
                              isPast: showAttendance,
                              isRecurring: !!booking.recurringBookingId,
                            })
                          }
                          className="h-6 w-6 p-0 text-red-500 hover:text-red-700 hover:bg-red-50"
                          title={showAttendance ? "Удалить прошедшую запись" : "Удалить запись"}
                          data-testid={`button-trainer-cancel-${booking.id}`}
                        >
                          <X className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            // Student view
            <div className="space-y-1 sm:space-y-2">
              {familyBookings.length > 0 ? (
                <div className="space-y-1 sm:space-y-1.5">
                  {familyBookings.map((booking) => {
                    const personName = formatStudentShortName(booking.student);
                    const isPending = booking.status === "pending";
                    return (
                      <div
                        key={booking.id}
                        className={cn(
                          "rounded px-1.5 py-1 sm:px-2 sm:py-1.5 border flex flex-wrap items-center gap-x-1 gap-y-0.5 sm:gap-x-1.5 sm:gap-y-1",
                          "bg-blue-50/80 dark:bg-blue-900/20 border-blue-200 dark:border-blue-700",
                        )}
                      >
                        <span className="text-xs sm:text-sm font-medium truncate text-gray-900 dark:text-white shrink-0 max-w-[40%] sm:max-w-none">
                          {personName}
                        </span>
                        {isBookingSickOnDate(booking, timeSlot.date) && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/40 dark:text-amber-200 dark:border-amber-800">
                            болен
                          </span>
                        )}
                        {isPending ? (
                          <span
                            className="inline-flex shrink-0"
                            role="img"
                            aria-label="Ожидаем подтверждения тренера"
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            <Clock className="h-3.5 w-3.5 text-yellow-500 dark:text-yellow-400" aria-hidden />
                          </span>
                        ) : (
                          <ConfirmedBookingHint iconClassName="h-3 w-3" />
                        )}
                        <SlotSessionPrice studentIds={[booking.studentId]} dateStr={timeSlot.date} inline onlyWhenPaid />
                        <BookingPaymentBadges
                          studentId={booking.studentId}
                          dateStr={timeSlot.date}
                          showMembership={shouldShowMembershipBadge(booking.student)}
                          showTrainerPayment={shouldShowTrainerPaymentBadge(booking.student)}
                        />
                        {showFamilyRowActions && (
                          <StudentBookingRowActions
                            bookingId={booking.id}
                            studentId={booking.studentId}
                            student={booking.student}
                            dateStr={timeSlot.date}
                            personName={personName}
                            cancelDeadlineH={cancelDeadlineH}
                            tooLateToCancel={tooLateToCancel}
                            alwaysAllowCancel={isPending}
                            onReschedule={() =>
                              setRescheduleBooking({
                                id: booking.id,
                                studentId: booking.studentId,
                              })
                            }
                            onCancel={() =>
                              requestStudentCancel({
                                bookingId: booking.id,
                                personName,
                              })
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                familyBookings.length === 0 && !isFull && (
                  <p className="text-sm text-gray-600 dark:text-gray-400 sr-only">
                    Можно записаться
                  </p>
                )
              )}
            </div>
          )}
        </div>
      )}

      {/* Trainer: Add student + block buttons */}
      {isTrainer() && !isBlocked && (
        <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
          {!trainerFull && (
            <Button
              variant="outline"
              size="sm"
              className="w-full border-dashed text-blue-600 hover:text-blue-700 hover:bg-blue-50"
              onClick={() => {
                const hasIndividual = hasIndividualTrainingBookings(timeSlot.bookings);
                if (hasIndividual && onTrainerBookIndividualWarning) {
                  onTrainerBookIndividualWarning(timeSlot.id);
                } else {
                  onTrainerBook?.(timeSlot.id);
                }
              }}
              data-testid={`button-trainer-add-${timeSlot.id}`}
            >
              <UserPlus className="h-3 w-3 mr-1" />
              Записать ученика
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="w-full text-gray-600 hover:bg-gray-100"
            onClick={() => setBlockNoteDialogOpen(true)}
            disabled={blockMutation.isPending}
            data-testid={`button-block-${timeSlot.id}`}
          >
            <Lock className="h-3 w-3 mr-1" />
            Заблокировать слот
          </Button>
        </div>
      )}

      {/* Student: own booking actions */}
      {!isBlocked && currentUser && !isTrainer() && (
        <div className="space-y-1 sm:space-y-2" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between gap-2 flex-wrap sm:flex-col sm:items-stretch">
          {userBooking ? (
            isParentUser && !isFull ? (
              <Button
                size="sm"
                onClick={() => onBook(timeSlot.id)}
                data-testid={`button-parent-book-more-${timeSlot.id}`}
                className="h-8 text-xs sm:text-sm sm:h-9 sm:w-full ml-auto sm:ml-0"
              >
                Записать ещё
              </Button>
            ) : null
          ) : isPendingApproval ? (
            // Ожидает одобрения тренера — записаться нельзя
            <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded px-2 py-1.5 text-center">
              Ожидает одобрения тренера
            </div>
          ) : (
            !isFull && !individualSlotBusy && (
              <>
                <MembershipBlockedButton
                    onClick={() => onBook(timeSlot.id)}
                    className="h-8 px-4 text-xs sm:text-sm sm:h-9 sm:w-full sm:flex-1 ml-auto sm:ml-0 shrink-0"
                    size="sm"
                    membershipBlocked={bookingBlocked}
                    membershipMessage={bookingBlockedMessage}
                    disabled={tooLateToBook}
                    title={
                      tooLateToBook
                        ? `Запись закрыта менее чем за ${bookingDeadlineH} ч.`
                        : undefined
                    }
                    data-testid={`button-book-${timeSlot.id}`}
                  >
                    {tooLateToBook ? "Запись закрыта" : "Записаться"}
                  </MembershipBlockedButton>
              </>
            ) ||
              (individualSlotBusy && (
                <div className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 rounded px-2 py-1.5 text-center">
                  Слот занят, выберите свободное время
                </div>
              ))
          )}
          </div>
        </div>
      )}

      {isBlocked && isTrainer() && (
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          onClick={(e) => { e.stopPropagation(); blockMutation.mutate({ blocked: false }); }}
          disabled={blockMutation.isPending}
          data-testid={`button-unblock-${timeSlot.id}`}
        >
          <Unlock className="h-3 w-3 mr-1" />
          Разблокировать
        </Button>
      )}
    </Card>
  );

  // Wrap with Popover for guest users on available slots (card layout)
  if (!isEmbedded && !currentUser && !isBlocked && !isFull) {
    return (
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          {cardContent}
        </PopoverTrigger>
        <PopoverContent className="w-72 p-4" side="top">
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <LogIn className="h-5 w-5 text-blue-600" />
              <p className="font-semibold text-gray-900 dark:text-white">
                Вход или регистрация
              </p>
            </div>
            <p className="text-sm text-gray-600 dark:text-gray-400">
              Чтобы записаться на <strong>{timeSlot.time}</strong>, войдите или зарегистрируйтесь.
            </p>
            <div className="flex flex-col gap-2">
              <Button onClick={() => handleLoginClick("login")} className="w-full" size="sm">
                <LogIn className="mr-2 h-4 w-4" />
                Войти
              </Button>
              <Button onClick={() => handleLoginClick("register")} variant="outline" className="w-full" size="sm">
                <UserPlus className="mr-2 h-4 w-4" />
                Зарегистрироваться
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <>
      {cardContent}
      {rescheduleBooking && (
        <RescheduleDialog
          open={!!rescheduleBooking}
          onOpenChange={(open) => { if (!open) setRescheduleBooking(null); }}
          bookingId={rescheduleBooking.id}
          studentId={rescheduleBooking.studentId}
          currentDate={timeSlot.date}
          currentTime={timeSlot.time}
        />
      )}
      {trainerCancelDialog}
      {studentCancelDialog}
      <BlockNoteDialog
        open={blockNoteDialogOpen}
        onOpenChange={setBlockNoteDialogOpen}
        title="Заблокировать слот"
        description={`Время ${timeSlot.time}. Существующие записи будут отменены.`}
        confirmLabel="Заблокировать"
        pending={blockMutation.isPending}
        onConfirm={(note) => blockMutation.mutate({ blocked: true, blockNote: note })}
      />
    </>
  );
}

const ATTENDANCE_BADGE: Record<AttendanceStatus, { label: string; className: string }> = {
  attended: { label: "Пришёл", className: "bg-green-100 text-green-700 border-green-300 dark:bg-green-900/30 dark:text-green-300 dark:border-green-800" },
  late: { label: "Опоздал", className: "bg-yellow-100 text-yellow-700 border-yellow-300 dark:bg-yellow-900/30 dark:text-yellow-300 dark:border-yellow-800" },
  excused: { label: "Уваж.", className: "bg-blue-100 text-blue-700 border-blue-300 dark:bg-blue-900/30 dark:text-blue-300 dark:border-blue-800" },
  no_show: { label: "Прогул", className: "bg-red-100 text-red-700 border-red-300 dark:bg-red-900/30 dark:text-red-300 dark:border-red-800" },
};

function AttendanceBadge({ status }: { status: AttendanceStatus }) {
  const { label, className } = ATTENDANCE_BADGE[status];
  return (
    <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 ${className}`}>
      {label}
    </span>
  );
}
// Бейдж-меню посещаемости рядом с именем ученика:
// «Отметить» (если ещё не отмечено) или текущий статус. Клик открывает выбор
// Пришёл / Опоздал / Уваж. причина / Прогул + примечание.
const ATTENDANCE_PICKER_ORDER: AttendanceStatus[] = ["attended", "late", "excused", "no_show"];

function AttendanceStatusPicker({
  current,
  note,
  disabled,
  testId,
  onMark,
}: {
  current: AttendanceStatus | null;
  note: string | null | undefined;
  disabled?: boolean;
  testId?: string;
  onMark: (status: AttendanceStatus | null, note?: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState(note ?? "");

  // Подтягиваем внешнее значение, пока меню закрыто (например, пришёл update расписания).
  useEffect(() => {
    if (!open) setNoteDraft(note ?? "");
  }, [note, open]);

  const openChange = (next: boolean) => {
    if (next) setNoteDraft(note ?? "");
    setOpen(next);
  };

  const label = current ? ATTENDANCE_BADGE[current].label : "Отметить";

  const pick = (status: AttendanceStatus | null) => {
    onMark(status, status ? noteDraft.trim() || null : null);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={openChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-testid={testId}
          title={
            current
              ? `Отметка: ${label}. Нажмите, чтобы изменить или снять`
              : "Отметить посещение"
          }
          className={`text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 transition disabled:opacity-50 ${
            current
              ? ATTENDANCE_BADGE[current].className
              : "text-yellow-700 border-yellow-300 hover:bg-yellow-50 dark:text-yellow-300 dark:border-yellow-800 dark:hover:bg-yellow-900/30"
          }`}
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-60 p-2 space-y-2"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Посещаемость</p>
        <div className="grid grid-cols-2 gap-1">
          {ATTENDANCE_PICKER_ORDER.map((status) => {
            const isActive = current === status;
            return (
              <button
                key={status}
                type="button"
                disabled={disabled}
                data-testid={`${testId}-${status}`}
                onClick={() => pick(status)}
                className={`text-xs font-medium px-2 py-1 rounded border transition disabled:opacity-50 ${
                  ATTENDANCE_BADGE[status].className
                } ${isActive ? "ring-2 ring-offset-1 ring-gray-400" : "opacity-80 hover:opacity-100"}`}
              >
                {ATTENDANCE_BADGE[status].label}
              </button>
            );
          })}
        </div>
        <Input
          value={noteDraft}
          onChange={(e) => setNoteDraft(e.target.value)}
          placeholder="Примечание (причина, диагноз)"
          maxLength={500}
          className="h-8 text-xs"
          data-testid={`${testId}-note`}
        />
        <div className="flex gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 flex-1 text-xs"
            disabled={disabled || !current}
            onClick={() => current && pick(current)}
          >
            Сохранить
          </Button>
          {current && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 text-xs text-red-600 hover:text-red-700 hover:bg-red-50"
              disabled={disabled}
              data-testid={`${testId}-clear`}
              onClick={() => pick(null)}
            >
              Снять
            </Button>
          )}
        </div>
        <p className="text-[10px] text-gray-400 leading-tight">
          «Пришёл» и «Опоздал» списывают занятие абонемента, «Уваж.» и «Прогул» — нет.
          Если абонемента нет, тренировка попадёт в неоплаченные.
        </p>
      </PopoverContent>
    </Popover>
  );
}
