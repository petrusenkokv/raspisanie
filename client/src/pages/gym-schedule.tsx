import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useWebSocket } from "@/hooks/use-websocket";
import { CalendarHeader } from "@/components/gym/calendar-header";
import { CalendarView } from "@/components/gym/calendar-view";
import { BlockNoteDialog } from "@/components/gym/block-note-dialog";

// Тяжёлые диалоги, которые открываются по действию, а не при первом рендере.
// Грузятся лениво, чтобы не раздувать стартовый index-чанк.
const AuthModal = lazy(() =>
  import("@/components/gym/auth-modal").then((m) => ({ default: m.AuthModal })),
);
const StudentsPanel = lazy(() =>
  import("@/components/gym/students-panel").then((m) => ({ default: m.StudentsPanel })),
);
const BookStudentDialog = lazy(() =>
  import("@/components/gym/book-student-dialog").then((m) => ({ default: m.BookStudentDialog })),
);
const ChangePasswordDialog = lazy(() =>
  import("@/components/gym/change-password-dialog").then((m) => ({ default: m.ChangePasswordDialog })),
);
const TrainerProfileDialog = lazy(() =>
  import("@/components/gym/trainer-profile-dialog").then((m) => ({ default: m.TrainerProfileDialog })),
);
const BlockPeriodDialog = lazy(() =>
  import("@/components/gym/block-period-dialog").then((m) => ({ default: m.BlockPeriodDialog })),
);
const ProfileDialog = lazy(() =>
  import("@/components/gym/profile-dialog").then((m) => ({ default: m.ProfileDialog })),
);
const ParentChildrenDialog = lazy(() =>
  import("@/components/gym/parent-children-dialog").then((m) => ({ default: m.ParentChildrenDialog })),
);
const ParentBookDialog = lazy(() =>
  import("@/components/gym/parent-book-dialog").then((m) => ({ default: m.ParentBookDialog })),
);
const IndividualTrainingWarningDialog = lazy(() =>
  import("@/components/gym/individual-training-warning-dialog").then((m) => ({
    default: m.IndividualTrainingWarningDialog,
  })),
);
const ScheduleSettingsDialog = lazy(() =>
  import("@/components/gym/schedule-settings-dialog").then((m) => ({ default: m.ScheduleSettingsDialog })),
);
const BroadcastDialog = lazy(() =>
  import("@/components/gym/broadcast-dialog").then((m) => ({ default: m.BroadcastDialog })),
);
const RecurringBookingsDialog = lazy(() =>
  import("@/components/gym/recurring-bookings-dialog").then((m) => ({ default: m.RecurringBookingsDialog })),
);
const UnmarkedBookingsDialog = lazy(() =>
  import("@/components/gym/unmarked-bookings-dialog").then((m) => ({
    default: m.UnmarkedBookingsDialog,
  })),
);
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Loader2, MessageSquare } from "lucide-react";
import { useGymStore, validateStoredUser, logoutFromServer, getTodayDate } from "@/store/gym-store";
import { type User } from "@shared/schema";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { format } from "date-fns";
import { ru } from "date-fns/locale";
import { PullToRefresh } from "@/components/gym/pull-to-refresh";
import { useLazyMount } from "@/hooks/use-lazy-mount";
import { useStuckLoadRecovery } from "@/hooks/use-stuck-load-recovery";
import { useToast } from "@/hooks/use-toast";

export function GymSchedulePage() {
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<"login" | "register" | "welcome">("login");
  const [studentsPanelOpen, setStudentsPanelOpen] = useState(false);
  const [trainerBookDialogOpen, setTrainerBookDialogOpen] = useState(false);
  const [trainerBookSelfMode, setTrainerBookSelfMode] = useState(false);
  const [selectedTimeSlotId, setSelectedTimeSlotId] = useState<string | null>(null);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [trainerProfileOpen, setTrainerProfileOpen] = useState(false);
  const [blockPeriodOpen, setBlockPeriodOpen] = useState(false);
  const [blockDayNoteDialogOpen, setBlockDayNoteDialogOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [welcomeDialogOpen, setWelcomeDialogOpen] = useState(false);
  const [parentChildrenOpen, setParentChildrenOpen] = useState(false);
  const [parentBookOpen, setParentBookOpen] = useState(false);
  const [recurringOpen, setRecurringOpen] = useState(false);
  const [unmarkedOpen, setUnmarkedOpen] = useState(false);
  const [parentBookSlotId, setParentBookSlotId] = useState<string | null>(null);
  const [parentBookedStudentIds, setParentBookedStudentIds] = useState<string[]>([]);
  const [individualWarningOpen, setIndividualWarningOpen] = useState(false);
  const [individualWarningSlotId, setIndividualWarningSlotId] = useState<string | null>(null);

  // Тяжёлые диалоги монтируются только при первом открытии, чтобы их чанки
  // не скачивались на старте; размонтирование отложено на время анимации закрытия Radix.
  const settingsMounted = useLazyMount(settingsOpen);
  const broadcastMounted = useLazyMount(broadcastOpen);
  const recurringMounted = useLazyMount(recurringOpen);
  const unmarkedMounted = useLazyMount(unmarkedOpen);
  const authModalMounted = useLazyMount(authModalOpen);
  const studentsPanelMounted = useLazyMount(studentsPanelOpen);
  const bookDialogMounted = useLazyMount(trainerBookDialogOpen);
  const individualWarningMounted = useLazyMount(individualWarningOpen);
  const blockPeriodMounted = useLazyMount(blockPeriodOpen);
  const profileMounted = useLazyMount(profileOpen);
  const parentChildrenMounted = useLazyMount(parentChildrenOpen);
  const parentBookMounted = useLazyMount(parentBookOpen);
  const trainerProfileMounted = useLazyMount(trainerProfileOpen);
  const {
    currentUser,
    isAuthenticated,
    currentView,
    selectedDate,
    schedule,
    setSchedule,
    setLoading,
    setUser,
    setSelectedDate,
    isTrainer,
  } = useGymStore();

  const mustChangePassword = !!(currentUser as any)?.mustChangePassword;
  const changePasswordMounted = useLazyMount(changePasswordOpen || mustChangePassword);

  const queryClient = useQueryClient();
  useWebSocket();

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type !== "schedule_update") return;
      void queryClient.refetchQueries({ queryKey: ["schedule"] });
      void queryClient.refetchQueries({ queryKey: ["/api/schedule/day"] });
      void queryClient.refetchQueries({ queryKey: ["/api/notifications"] });
    };
    navigator.serviceWorker.addEventListener("message", handleSwMessage);
    return () => navigator.serviceWorker.removeEventListener("message", handleSwMessage);
  }, [queryClient]);

  useEffect(() => {
    void validateStoredUser();
  }, []);

  // Always open on today; if PWA stayed open overnight, jump forward from a past day.
  useEffect(() => {
    const today = getTodayDate();
    setSelectedDate(today);
    // Invalidate schedule queries so they refetch with the correct date
    queryClient.invalidateQueries({ queryKey: ["schedule"] });

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const currentToday = getTodayDate();
      const current = useGymStore.getState().selectedDate;
      if (currentToday.getTime() > current.getTime()) {
        setSelectedDate(currentToday);
      }
      // Always refetch schedule when tab becomes visible (fixes mobile/PWA stale data)
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      queryClient.invalidateQueries({ queryKey: ["/api/schedule/day"] });
      queryClient.invalidateQueries({ queryKey: ["/api/schedule/week"] });
      queryClient.invalidateQueries({ queryKey: ["/api/schedule/month"] });
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [setSelectedDate, queryClient]);

  // One refresh after login/logout (invalidation refetches active queries once).
  useEffect(() => {
    queryClient.invalidateQueries({ queryKey: ["schedule"] });
    queryClient.invalidateQueries({ queryKey: ["/api/parent/children"] });
    queryClient.invalidateQueries({ queryKey: ["/api/schedule/settings"] });
  }, [currentUser?.id, isAuthenticated, queryClient]);

  // Sync recurring bookings once per trainer session (not on every schedule read).
  // Disabled auto-sync on page load to avoid 60s timeout on Layero.
  // Users can manually trigger sync via settings if needed.

  // Refresh approval status when tab regains focus (no background polling).
  const isParentRole = currentUser?.role === "parent";
  const isParentMode = !!(currentUser as any)?.isParent;
  const canManageChildren = !!currentUser && (isParentRole || isParentMode);
  const isAlsoStudent = !!(currentUser as any)?.isAlsoStudent;

  // Вычисляем этап доступа ученика
  const isStudent = currentUser?.role === "student" || (!!currentUser && !currentUser.isParent && currentUser.role !== "trainer");
  const isPendingApproval = !!currentUser?.isPendingApproval;

  const { data: parentChildren = [] } = useQuery<User[]>({
    queryKey: ["/api/parent/children"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/parent/children");
      return r.json();
    },
    enabled: canManageChildren,
    staleTime: 30_000,
  });

  const familyStudentIds = useMemo(() => {
    if (!currentUser) return [];
    const ids = parentChildren.map((c) => c.id);
    if (canManageChildren && currentUser.id) {
      ids.push(currentUser.id);
      return Array.from(new Set(ids));
    }
    if (currentUser.role === "student" && currentUser.id) {
      return [currentUser.id];
    }
    return ids;
  }, [parentChildren, canManageChildren, currentUser]);

  const parentBookSlotDate = useMemo(() => {
    if (!parentBookSlotId) return undefined;
    const slot = schedule
      .flatMap((d) => d.timeSlots)
      .find((s) => s.id === parentBookSlotId);
    return slot?.date;
  }, [parentBookSlotId, schedule]);

  const localDate = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const scheduleRequest = useMemo(() => {
    const mondayOf = (d: Date) => {
      const copy = new Date(d);
      const day = copy.getDay();
      const diff = day === 0 ? -6 : 1 - day;
      copy.setDate(copy.getDate() + diff);
      return localDate(copy);
    };

    if (currentView === "day") {
      const date = localDate(selectedDate);
      return {
        key: ["schedule", "day", date] as const,
        url: `/api/schedule/day/${date}`,
      };
    }

    if (currentView === "week") {
      const startDate = mondayOf(selectedDate);
      return {
        key: ["schedule", "week", startDate] as const,
        url: `/api/schedule/week/${startDate}`,
      };
    }

    const year = selectedDate.getFullYear();
    const month = selectedDate.getMonth() + 1;
    return {
      key: ["schedule", "month", `${year}-${String(month).padStart(2, "0")}`] as const,
      url: `/api/schedule/month/${year}/${month}`,
    };
  }, [currentView, selectedDate]);

  const dayBlockedState = useMemo(() => {
    if (currentView !== "day") return null;
    const dateStr = localDate(selectedDate);
    const day = schedule.find((s) => s.date === dateStr);
    if (!day || day.timeSlots.length === 0) return null;
    const allBlocked = day.timeSlots.every((s) => s.isBlocked);
    return { allBlocked, dateStr };
  }, [currentView, selectedDate, schedule]);

  const blockDayMutation = useMutation({
    mutationFn: async (vars: { date: string; blocked: boolean; blockNote?: string | null }) => {
      const r = await apiRequest("POST", "/api/trainer/block-day", vars);
      return r.json();
    },
    onSuccess: (data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      setBlockDayNoteDialogOpen(false);
    },
    onError: (e: any) => {
      console.error("block day error", e);
    }
  });

  const {
    data: scheduleData,
    isLoading,
    isError,
    isFetching,
    failureCount,
    refetch: refetchSchedule,
  } = useQuery({
    queryKey: scheduleRequest.key,
    staleTime: 5 * 60_000,
    gcTime: 30 * 60_000,
    enabled: true,
    retry: 2,
    retryDelay: (attempt) => Math.min(2_000 * 2 ** attempt, 8_000),
    queryFn: async () => {
      const response = await apiRequest("GET", scheduleRequest.url, undefined, {
        timeoutMs: 90_000,
      });
      return response.json();
    },
  });

  const handleScheduleRetry = useCallback(() => {
    void refetchSchedule();
  }, [refetchSchedule]);

  useStuckLoadRecovery({
    isLoading: isLoading || (isFetching && !scheduleData),
    isError,
    onRetry: handleScheduleRetry,
  });

  const { toast } = useToast();

  const bookMutation = useMutation({
    mutationFn: async ({ timeSlotId, studentId }: { timeSlotId: string; studentId: string }) => {
      const response = await apiRequest("POST", "/api/bookings", {
        timeSlotId,
        studentId,
        notes: "",
      });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
      toast({
        title: "Заявка отправлена",
        description: "Тренер получит вашу заявку и подтвердит запись.",
      });
    },
    onError: (e: any) => {
      console.error("book error", e);
      toast({
        title: "Ошибка записи",
        description: e?.message || "Не удалось записаться. Попробуйте позже.",
        variant: "destructive",
      });
    }
  });

  const cancelMutation = useMutation({
    mutationFn: async ({ bookingId, message }: { bookingId: string; message?: string }) => {
      const response = await apiRequest("PUT", `/api/bookings/${bookingId}/cancel`, {
        cancelledBy: currentUser?.id ?? null,
        message: message ?? undefined,
      });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
    },
    onError: (e: any) => {
      console.error("cancel error", e);
    }
  });

  const confirmMutation = useMutation({
    mutationFn: async (bookingId: string) => {
      const response = await apiRequest("PUT", `/api/bookings/${bookingId}/confirm`);
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedule"] });
    },
    onError: (e: any) => {
      console.error("confirm error", e);
    }
  });

  useEffect(() => {
    if (scheduleData) {
      if (Array.isArray(scheduleData)) {
        setSchedule(scheduleData);
      } else {
        setSchedule([scheduleData]);
      }
    }
    setLoading(isLoading);
  }, [scheduleData, isLoading, setSchedule, setLoading]);

  const handleBook = (timeSlotId: string) => {
    if (!currentUser) { setAuthModalOpen(true); return; }
    if (canManageChildren) {
      if (isParentRole && !isAlsoStudent && parentChildren.length === 0) {
        return;
      }
      const slot = schedule
        .flatMap((d) => d.timeSlots)
        .find((s) => s.id === timeSlotId);
      const bookedIds = slot
        ? slot.bookings
            .filter((b) => b.status !== "cancelled")
            .map((b) => b.studentId)
        : [];
      setParentBookedStudentIds(bookedIds);
      setParentBookSlotId(timeSlotId);
      setParentBookOpen(true);
      return;
    }
    bookMutation.mutate({ timeSlotId, studentId: currentUser.id });
  };

  const handleParentBookConfirm = (studentId: string) => {
    if (!parentBookSlotId) return;
    bookMutation.mutate(
      { timeSlotId: parentBookSlotId, studentId },
      {
        onSuccess: () => {
          setParentBookOpen(false);
          setParentBookSlotId(null);
        },
      },
    );
  };

  const handleCancel = (bookingId: string, message?: string) =>
    cancelMutation.mutate({ bookingId, message });

  const handleLogout = async () => {
    // Без тоста: сообщения «Выход выполнен / Вы успешно вышли из системы» не показываем
    await logoutFromServer();
  };

  const handlePullRefresh = useCallback(async () => {
    await Promise.all([
      queryClient.refetchQueries({ queryKey: ["schedule"] }),
      queryClient.refetchQueries({ queryKey: ["/api/notifications"] }),
      queryClient.refetchQueries({ queryKey: ["/api/schedule/settings"] }),
      currentUser?.id
        ? queryClient.refetchQueries({ queryKey: [`/api/users/${currentUser.id}`] })
        : Promise.resolve(),
      canManageChildren
        ? queryClient.refetchQueries({ queryKey: ["/api/parent/children"] })
        : Promise.resolve(),
    ]);
  }, [queryClient, currentUser?.id, canManageChildren]);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 pb-[env(safe-area-inset-bottom)]">
      <PullToRefresh onRefresh={handlePullRefresh}>
      <CalendarHeader
        onStudentsOpen={() => setStudentsPanelOpen(true)}
        onSettingsOpen={() => setSettingsOpen(true)}
        onUnmarkedOpen={() => setUnmarkedOpen(true)}
        onMyTrainingOpen={() => {
          setSelectedTimeSlotId(null);
          setTrainerBookSelfMode(true);
          setTrainerBookDialogOpen(true);
        }}
        onTrainerProfileOpen={() => setTrainerProfileOpen(true)}
        onProfileOpen={() => setProfileOpen(true)}
        onParentChildrenOpen={() => setParentChildrenOpen(true)}
        onChangePasswordOpen={() => setChangePasswordOpen(true)}
        isParent={canManageChildren}
        onLogin={() => { setAuthModalMode("login"); setAuthModalOpen(true); }}
        onRegister={() => { setAuthModalMode("register"); setAuthModalOpen(true); }}
        onLogout={handleLogout}
        isAuthenticated={isAuthenticated}
        currentUser={currentUser}
      />

      {/* Main content */}
      <div className="p-4">
        {isLoading || (isFetching && !scheduleData) ? (
          <div className="flex flex-col items-center justify-center h-64 gap-2">
            <div className="flex items-center">
              <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
              <span className="ml-2 text-gray-600 dark:text-gray-400">
                {failureCount > 0 || isError ? "Повторная загрузка..." : "Загрузка расписания..."}
              </span>
            </div>
            {(failureCount > 0 || isError) && (
              <p className="text-xs text-gray-500 dark:text-gray-400 text-center max-w-xs">
                Сервер не ответил — пробуем снова автоматически
              </p>
            )}
          </div>
        ) : (
          <>
            <CalendarView
            onBook={handleBook}
            onCancel={handleCancel}
            onConfirm={(bookingId) => confirmMutation.mutate(bookingId)}
            onLoginRequest={(mode = "login") => { setAuthModalMode(mode); setAuthModalOpen(true); }}
          onTrainerBook={(timeSlotId) => {
            setSelectedTimeSlotId(timeSlotId);
            setTrainerBookSelfMode(false);
            setTrainerBookDialogOpen(true);
          }}
          onTrainerBookIndividualWarning={(timeSlotId) => {
            setIndividualWarningSlotId(timeSlotId);
            setIndividualWarningOpen(true);
          }}
            familyStudentIds={familyStudentIds}
          />
          </>
        )}
      </div>
      </PullToRefresh>

      {authModalMounted && (
        <Suspense fallback={null}>
          <AuthModal open={authModalOpen} onOpenChange={setAuthModalOpen} initialMode={authModalMode} />
        </Suspense>
      )}

      {/* Welcome dialog shown when trainer approves student while they wait on page */}
      <WelcomeDialog
        open={welcomeDialogOpen}
        onClose={async () => {
          setWelcomeDialogOpen(false);
          if (currentUser?.id) {
            await apiRequest("POST", `/api/users/${currentUser.id}/mark-welcome-shown`).catch(() => {});
          }
        }}
        userId={currentUser?.id}
        firstName={currentUser?.firstName}
      />
      {studentsPanelMounted && (
        <Suspense fallback={null}>
          <StudentsPanel open={studentsPanelOpen} onOpenChange={setStudentsPanelOpen} />
        </Suspense>
      )}
      {recurringMounted && (
        <Suspense fallback={null}>
          <RecurringBookingsDialog open={recurringOpen} onOpenChange={setRecurringOpen} />
        </Suspense>
      )}
      {unmarkedMounted && (
        <Suspense fallback={null}>
          <UnmarkedBookingsDialog open={unmarkedOpen} onOpenChange={setUnmarkedOpen} />
        </Suspense>
      )}
      {bookDialogMounted && (
        <Suspense fallback={null}>
          <BookStudentDialog
            open={trainerBookDialogOpen}
            onOpenChange={(open) => {
              setTrainerBookDialogOpen(open);
              if (!open) {
                setSelectedTimeSlotId(null);
                setTrainerBookSelfMode(false);
              }
            }}
            preselectedTimeSlotId={selectedTimeSlotId}
            forceSelfMode={trainerBookSelfMode}
          />
        </Suspense>
      )}
      {individualWarningMounted && (
        <Suspense fallback={null}>
          <IndividualTrainingWarningDialog
            open={individualWarningOpen}
            onOpenChange={setIndividualWarningOpen}
            onConfirm={() => {
              setIndividualWarningOpen(false);
              if (individualWarningSlotId) {
                setSelectedTimeSlotId(individualWarningSlotId);
                setTrainerBookSelfMode(false);
                setTrainerBookDialogOpen(true);
              }
            }}
          />
        </Suspense>
      )}
      {changePasswordMounted && (
        <Suspense fallback={null}>
          <ChangePasswordDialog
            open={changePasswordOpen || mustChangePassword}
            onOpenChange={setChangePasswordOpen}
            forced={mustChangePassword}
          />
        </Suspense>
      )}
      {blockPeriodMounted && (
        <Suspense fallback={null}>
          <BlockPeriodDialog open={blockPeriodOpen} onOpenChange={setBlockPeriodOpen} />
        </Suspense>
      )}
      {dayBlockedState && (
        <BlockNoteDialog
          open={blockDayNoteDialogOpen}
          onOpenChange={setBlockDayNoteDialogOpen}
          title="Закрыть день"
          description={`Все слоты ${format(new Date(dayBlockedState.dateStr + "T12:00:00"), "d MMMM yyyy", { locale: ru })} будут закрыты. Существующие записи отменятся.`}
          confirmLabel="Закрыть день"
          pending={blockDayMutation.isPending}
          onConfirm={(note) =>
            blockDayMutation.mutate({
              date: dayBlockedState.dateStr,
              blocked: true,
              blockNote: note,
            })
          }
        />
      )}
      {settingsMounted && (
        <Suspense fallback={null}>
          <ScheduleSettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            dayBlockedState={dayBlockedState}
            blockDayPending={blockDayMutation.isPending}
            onToggleBlockDay={() => {
              if (!dayBlockedState) return;
              if (dayBlockedState.allBlocked) {
                blockDayMutation.mutate({
                  date: dayBlockedState.dateStr,
                  blocked: false,
                });
                return;
              }
              setBlockDayNoteDialogOpen(true);
            }}
            onOpenBlockPeriod={() => setBlockPeriodOpen(true)}
            onOpenBroadcast={() => setBroadcastOpen(true)}
            onOpenAuthModal={(open, mode) => {
              setAuthModalOpen(open);
              if (mode) setAuthModalMode(mode);
            }}
          />
        </Suspense>
      )}
      {broadcastMounted && (
        <Suspense fallback={null}>
          <BroadcastDialog open={broadcastOpen} onOpenChange={setBroadcastOpen} />
        </Suspense>
      )}
      {profileMounted && (
        <Suspense fallback={null}>
          <ProfileDialog open={profileOpen} onOpenChange={setProfileOpen} />
        </Suspense>
      )}
      {parentChildrenMounted && (
        <Suspense fallback={null}>
          <ParentChildrenDialog open={parentChildrenOpen} onOpenChange={setParentChildrenOpen} />
        </Suspense>
      )}
      {parentBookMounted && (
        <Suspense fallback={null}>
          <ParentBookDialog
            open={parentBookOpen}
            onOpenChange={(open) => {
              setParentBookOpen(open);
              if (!open) {
                setParentBookSlotId(null);
                setParentBookedStudentIds([]);
              }
            }}
            children={parentChildren}
            currentUser={currentUser}
            isAlsoStudent={isParentRole ? isAlsoStudent : true}
            bookedStudentIds={parentBookedStudentIds}
            slotDate={parentBookSlotDate}
            loading={bookMutation.isPending}
            onConfirm={handleParentBookConfirm}
          />
        </Suspense>
      )}
      {trainerProfileMounted && (
        <Suspense fallback={null}>
          <TrainerProfileDialog open={trainerProfileOpen} onOpenChange={setTrainerProfileOpen} />
        </Suspense>
      )}
    </div>
  );
}

function WelcomeDialog({ open, onClose, userId, firstName }: {
  open: boolean;
  onClose: () => void;
  userId?: string;
  firstName?: string;
}) {
  const { data: trainerSettings } = useQuery<{ welcomeMessage: string | null }>({
    queryKey: ["/api/schedule/settings"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/schedule/settings");
      return r.json();
    },
    enabled: open,
  });

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-center">Вход в систему</DialogTitle>
          <DialogDescription className="text-center">Добро пожаловать!</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="flex flex-col items-center text-center gap-2 py-2">
            <div className="rounded-full bg-green-100 dark:bg-green-900/40 p-3">
              <MessageSquare className="h-8 w-8 text-green-600 dark:text-green-400" />
            </div>
            <h3 className="font-bold text-lg text-gray-900 dark:text-white">
              Добро пожаловать{firstName ? `, ${firstName}` : ""}!
            </h3>
          </div>
          <div className="rounded-lg border border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-950/20 p-4">
            {trainerSettings?.welcomeMessage ? (
              <>
                <p className="text-xs font-semibold text-green-800 dark:text-green-300 uppercase tracking-wide mb-2">Сообщение от тренера</p>
                <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{trainerSettings.welcomeMessage}</p>
              </>
            ) : (
              <p className="text-sm text-gray-700 dark:text-gray-300 text-center">
                Тренер одобрил вашу регистрацию. Теперь вы можете записываться на тренировки!
              </p>
            )}
          </div>
          <Button className="w-full" onClick={onClose}>
            Понятно, перейти к расписанию
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
