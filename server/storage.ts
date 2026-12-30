import { 
  type User, 
  type InsertUser, 
  type TimeSlot,
  type InsertTimeSlot,
  type Booking, 
  type InsertBooking,
  type Notification,
  type InsertNotification,
  type TimeSlotWithBookings,
  type BookingWithDetails,
  type DaySchedule,
  type Document,
  type InsertDocument,
  type TrainerService,
  type InsertTrainerService,
  type StudentAccountSummary,
  type UserConsent,
  type StudentWithConsents,
  type RecurringBooking,
  type InsertRecurringBooking,
  type Holiday,
  type TrainerSettings,
  type TrainerSettingsUpdate,
  type WeeklyTemplate,
  type AttendanceStatus,
  type MembershipPayment,
  type MembershipPaymentInput,
  type TrainerPayment,
  type TrainerPaymentInput,
  type TrainerPaymentWithUsage,
  type UnpaidTraining,
  type StudentPaymentStatus,
  type ScheduleBookingStudent,
  type BroadcastLog,
  type ParentChild,
  type InsertParentChild,
  type PaymentQr,
  type PaymentReport,
} from "@shared/schema";
import { DEFAULT_PRICING_TIERS, resolveSessionRate, type PricingTier } from "@shared/pricing-tiers";
import { BOOKING_CANCEL_SOURCE_BLOCK } from "@shared/block-display";
import type { PushSubscriptionData } from "./push";
import { computeSessionPrice, missingRequiredDocumentIds } from "@shared/consents-pricing";
import { resolveBookingSource, type BookingSource } from "@shared/booking-source";
import { randomUUID } from "crypto";
import {
  moscowDateString,
  addDaysToDateStr,
  cvPeriodStartDate,
  cvValidUntilForDate,
  eachDateStrInRange,
  nextCvAllowedDateStr,
} from "./moscow-date";
import { studentIdentityKey, studentFullNameKey, studentLastFirstKey } from "./student-identity";
import {
  findIndividualSlotConflict,
  IndividualSlotConflictError,
  formatSlotLabel,
  slotParticipantName,
  type IndividualConflict,
  type RecurringIndividualConflictNotice,
  type SlotParticipant,
} from "@shared/individual-slot-conflict";
import { getRecoveryPassword } from "./recovery-auth";

export type AttendanceStats = {
  total: number;
  attended: number;
  late: number;
  excused: number;
  noShow: number;
  pending: number; // confirmed past bookings without attendance set
};

/**
 * Прошедшая подтверждённая запись без отметки посещаемости.
 * Используется для напоминания тренеру о пропущенных отметках.
 */
export type UnmarkedBooking = {
  bookingId: string;
  studentId: string;
  studentName: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM */
  time: string;
};

export type BlockedPeriod = {
  id: string;
  startDate: string;
  endDate: string;
  daysCount: number;
};

/** Зафиксированная цена абонемента при продаже (по тарифной шкале тренера). */
export type TrainerPaymentPrice = {
  pricePerSessionRub: number;
  totalPriceRub: number;
};

export interface IStorage {
  // Users
  getUser(id: string): Promise<User | undefined>;
  getUserByPhone(phone: string): Promise<User | undefined>;
  findStudentByFullName(
    firstName: string,
    lastName: string,
    middleName?: string | null,
  ): Promise<User | undefined>;
  findStudentByLastFirst(firstName: string, lastName: string): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  updateUser(id: string, updates: Partial<User>): Promise<User>;
  verifyUser(id: string): Promise<User>;
  /** Включить/выключить индивидуальные тренировки для ученика (только свободные слоты). */
  setWantsIndividualTraining(userId: string, enabled: boolean): Promise<User>;
  deleteUser(id: string): Promise<void>;
  getChildrenByParent(parentId: string): Promise<User[]>;
  getParentsByChild(childId: string): Promise<User[]>;
  addParentChild(link: InsertParentChild): Promise<ParentChild>;
  isParentOfChild(parentId: string, childId: string): Promise<boolean>;

  // Time Slots
  getTimeSlotById(id: string): Promise<TimeSlot | undefined>;
  getTimeSlotsByDate(date: string): Promise<TimeSlotWithBookings[]>;
  getTimeSlotsByDateRange(startDate: string, endDate: string): Promise<TimeSlotWithBookings[]>;
  createTimeSlot(timeSlot: InsertTimeSlot): Promise<TimeSlot>;
  updateTimeSlot(id: string, updates: Partial<TimeSlot>): Promise<TimeSlot>;
  updateSlotCapacity(slotId: string, capacity: number | null): Promise<TimeSlot>;
  generateTimeSlots(date: string): Promise<TimeSlot[]>;
  
  // Bookings
  getBooking(id: string): Promise<BookingWithDetails | undefined>;
  getBookingsByStudent(studentId: string): Promise<BookingWithDetails[]>;
  getBookingsByTimeSlot(timeSlotId: string): Promise<BookingWithDetails[]>;
  /**
   * Наложение индивидуальной тренировки: null — записывать можно,
   * иначе — структурированный конфликт (текст зависит от роли делающего запись).
   */
  findIndividualSlotConflict(
    timeSlotId: string,
    candidateStudentId: string,
    excludeBookingId?: string,
  ): Promise<IndividualConflict | null>;
  listActiveBookings(): Promise<Booking[]>;
  getRawBooking(id: string): Promise<Booking | undefined>;
  rescheduleBooking(bookingId: string, newTimeSlotId: string, byRole: "trainer" | "student"): Promise<Booking>;
  createBooking(booking: InsertBooking): Promise<Booking>;
  updateBooking(id: string, updates: Partial<Booking>): Promise<Booking>;
  confirmBooking(id: string): Promise<Booking>;
  cancelBooking(id: string): Promise<Booking>;
  markAttendance(bookingId: string, status: AttendanceStatus | null, note: string | null): Promise<Booking>;
  getStudentAttendanceStats(studentId: string): Promise<AttendanceStats>;
  /** Завершившиеся подтверждённые записи без отметки за последние `withinDays` дней. */
  getUnmarkedBookings(withinDays?: number): Promise<UnmarkedBooking[]>;
  setStudentSickLeave(studentId: string, sickUntil: string | null, sickNote: string | null, startDate?: string): Promise<{ user: User; affectedCount: number }>;
  
  // Notifications
  getNotificationsByUser(userId: string, limit?: number): Promise<Notification[]>;
  getNotification(id: string): Promise<Notification | undefined>;
  createNotification(notification: InsertNotification): Promise<Notification>;
  wasReminderSentRecently(
    userId: string,
    type: string,
    title: string,
    relatedBookingId: string | null,
    withinMinutes: number,
    message?: string,
  ): Promise<boolean>;
  markNotificationAsRead(id: string): Promise<Notification>;
  markAllNotificationsAsRead(userId: string): Promise<number>;
  deleteReadNotifications(userId: string): Promise<number>;
  deleteReadNotificationsOlderThan(cutoff: Date): Promise<number>;
  markBookingNotificationsAsRead(bookingId: string): Promise<number>;
  markNewStudentNotificationsAsRead(trainerId: string, studentId: string): Promise<number>;
  
  // Documents (consent forms managed by trainer)
  getDocuments(activeOnly?: boolean): Promise<Document[]>;
  getDocument(id: string): Promise<Document | undefined>;
  createDocument(doc: InsertDocument): Promise<Document>;
  updateDocument(id: string, updates: Partial<Document>): Promise<Document>;
  deleteDocument(id: string): Promise<void>;

  // User consents
  getConsentsByUser(userId: string): Promise<(UserConsent & { document: Document })[]>;
  recordConsent(userId: string, documentId: string): Promise<UserConsent>;
  revokeConsent(userId: string, documentId: string): Promise<boolean>;
  getStudentWithConsents(id: string): Promise<StudentWithConsents | undefined>;
  getStudentAccountSummary(studentId: string, todayStr: string): Promise<StudentAccountSummary | undefined>;

  // Trainer services (pricing)
  getTrainerServices(activeOnly?: boolean): Promise<TrainerService[]>;
  getTrainerService(id: string): Promise<TrainerService | undefined>;
  getDefaultTrainerService(): Promise<TrainerService | undefined>;
  createTrainerService(data: InsertTrainerService): Promise<TrainerService>;
  updateTrainerService(id: string, updates: Partial<TrainerService>): Promise<TrainerService>;
  deleteTrainerService(id: string): Promise<void>;
  assignDefaultServiceToUser(userId: string): Promise<void>;

  // Recurring bookings
  getRecurringBookingsByStudent(studentId: string): Promise<RecurringBooking[]>;
  getRecurringBookingsForIdentity(studentId: string): Promise<RecurringBooking[]>;
  getRecurringBooking(id: string): Promise<RecurringBooking | undefined>;
  createRecurringBooking(rule: InsertRecurringBooking): Promise<RecurringBooking>;
  deleteRecurringBooking(id: string): Promise<{ cancelledCount: number }>;
  getRecurringBookingExceptions(recurringBookingId: string): Promise<string[]>;
  addRecurringBookingException(recurringBookingId: string, date: string): Promise<void>;
  removeRecurringBookingException(recurringBookingId: string, date: string): Promise<void>;
  materializeRecurringBookings(
    untilDate: string,
  ): Promise<{ created: number; skipped: number; conflicts: RecurringIndividualConflictNotice[] }>;

  // Slot blocking
  blockSlot(timeSlotId: string, blocked: boolean, blockNote?: string | null): Promise<{ slot: TimeSlot; cancelledBookings: Booking[]; restoredBookings: Booking[] }>;
  blockDate(date: string, blocked: boolean, blockNote?: string | null): Promise<{ slots: TimeSlot[]; cancelledBookings: Booking[]; restoredBookings: Booking[] }>;
  blockDateRange(startDate: string, endDate: string, blocked: boolean, blockNote?: string | null): Promise<{ slots: TimeSlot[]; cancelledBookings: Booking[]; restoredBookings: Booking[] }>;
  getBlockedPeriods(): Promise<BlockedPeriod[]>;

  // Trainer schedule settings
  getTrainerSettings(): Promise<TrainerSettings>;
  updateTrainerSettings(updates: TrainerSettingsUpdate): Promise<{ settings: TrainerSettings; cancelledCount: number }>;

  // Holidays
  getHolidays(): Promise<Holiday[]>;
  addHoliday(date: string, name?: string | null, createdBy?: string | null): Promise<{ holiday: Holiday; cancelledCount: number }>;
  removeHoliday(id: string): Promise<{ restoredBookings: Booking[] }>;

  // Payments — membership (ЧВ/БВ)
  getMembershipPayments(studentId: string): Promise<MembershipPayment[]>;
  addMembershipPayment(studentId: string, input: MembershipPaymentInput, createdBy: string): Promise<MembershipPayment>;
  deleteMembershipPayment(id: string): Promise<void>;
  getNextCvAllowedDate(studentId: string): Promise<string | null>;

  // Payments — trainer subscription
  getTrainerPayments(studentId: string): Promise<TrainerPaymentWithUsage[]>;
  addTrainerPayment(
    studentId: string,
    input: TrainerPaymentInput,
    createdBy: string,
    price?: TrainerPaymentPrice,
  ): Promise<TrainerPaymentWithUsage & { settledDebts: number }>;
  cancelTrainerPayment(id: string): Promise<TrainerPaymentWithUsage>;
  deleteTrainerPayment(id: string): Promise<void>;
  /**
   * Посещения (attended/late) без списанной сессии абонемента — долг ученика
   * за тренировки. Возвращается пустой список, если тренер снял требование оплаты.
   */
  getUnpaidTrainings(studentId: string): Promise<UnpaidTraining[]>;

  // Payments — student «I paid» reports (marker for the student that they already notified)
  recordPaymentReport(
    userId: string,
    input: {
      kind: "hall" | "trainer";
      amountRub?: number;
      count?: number;
      qrName?: string | null;
      note?: string | null;
    },
  ): Promise<void>;
  getLatestPaymentReports(userId: string): Promise<PaymentReport[]>;
  /** Пометить все неподтверждённые отметки «Я оплатил» ученика как подтверждённые тренером. */
  confirmPaymentReports(studentId: string, kind: "hall" | "trainer"): Promise<void>;

  // Payment status for a student on a particular date
  getStudentPaymentStatus(studentId: string, dateStr: string): Promise<StudentPaymentStatus>;

  // Batch: get payment status for multiple students
  getBatchPaymentStatuses(studentIds: string[], dateStr: string): Promise<Map<string, { hasMembership: boolean; hasTrainerPayment: boolean }>>;

  // Batch: fetch consents for multiple users
  getConsentsByUsers(userIds: string[]): Promise<{ userId: string; documentId: string }[]>;

  // Batch: fetch parent-child links for multiple parents
  getParentChildLinksForParents(parentIds: string[]): Promise<{ parentId: string; childId: string }[]>;

  // Student active status
  setUserActiveStatus(id: string, isActive: boolean, resetCv?: boolean): Promise<User>;

  // Student approval (self-registered students)
  approveStudent(id: string): Promise<User>;

  // Mark trainer welcome message as shown to student
  markWelcomeShown(userId: string): Promise<User>;

  // Analytics
  getStudentsList(includeInactive?: boolean): Promise<User[]>;
  getTrainer(): Promise<User | undefined>;
  getScheduleForDate(date: string): Promise<DaySchedule>;
  getScheduleForWeek(startDate: string): Promise<DaySchedule[]>;
  getScheduleForMonth(year: number, month: number): Promise<DaySchedule[]>;
  getScheduleSummaryForMonth(year: number, month: number): Promise<DaySchedule[]>;

  // Broadcast logs
  createBroadcastLog(log: Omit<BroadcastLog, "id" | "sentAt">): Promise<BroadcastLog>;
  getBroadcastLogs(): Promise<BroadcastLog[]>;
  deleteBroadcastLog(id: string): Promise<{ deletedNotifications: number }>;

  // Push subscriptions
  savePushSubscription(sub: PushSubscriptionData): Promise<void>;
  deletePushSubscription(endpoint: string): Promise<void>;
  getPushSubscriptionsByUser(userId: string): Promise<PushSubscriptionData[]>;
  getAllPushSubscriptions(): Promise<PushSubscriptionData[]>;

}

function localDateStr(d: Date): string {
  return moscowDateString(d);
}

/** Дата слота: в MemStorage она хранится строкой, но бывает и Date. */
function slotDateStr(date: string | Date): string {
  return typeof date === "string" ? date : localDateStr(date);
}

function slotHourFromTime(t: string): number {
  const norm = t ? t.slice(0, 5) : t;
  const fromColon = parseInt(norm.slice(0, 2), 10);
  if (!Number.isNaN(fromColon)) return fromColon;
  return parseInt(norm, 10);
}

function isoWeekday(date: Date): number {
  // Mon=1 .. Sun=7
  const w = date.getDay();
  return w === 0 ? 7 : w;
}

function eachDateInRange(startStr: string, endStr: string): Date[] {
  const out: Date[] = [];
  const start = new Date(startStr + "T00:00:00");
  const end = new Date(endStr + "T00:00:00");
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    out.push(new Date(d));
  }
  return out;
}

function defaultWeeklyTemplate(startHour: number, endHour: number): WeeklyTemplate {
  const out: WeeklyTemplate = {};
  for (let i = 1; i <= 7; i++) {
    out[String(i) as "1"] = { enabled: true, startHour, endHour };
  }
  return out;
}

// Returns true if a slot at this date+hour should be open (working) per the template.
function isWorkingHour(template: WeeklyTemplate, date: string, hour: number): boolean {
  const wd = isoWeekday(new Date(date + "T00:00:00"));
  const entry = template[String(wd) as "1"];
  if (!entry || !entry.enabled) return false;
  if (hour < entry.startHour || hour >= entry.endHour) return false;
  if (entry.breakStartHour != null && entry.breakEndHour != null) {
    if (hour >= entry.breakStartHour && hour < entry.breakEndHour) return false;
  }
  return true;
}

function getDaySlotHourBounds(settings: TrainerSettings, date: string): { startHour: number; endHour: number } {
  const wd = isoWeekday(new Date(date + "T00:00:00"));
  const entry = settings.weeklyTemplate[String(wd) as "1"];
  if (entry?.enabled) {
    return { startHour: entry.startHour, endHour: entry.endHour };
  }
  return { startHour: 0, endHour: 0 };
}

// Returns the resolved capacity for a date based on weekly template + global default.
function resolveCapacity(template: WeeklyTemplate, defaultCapacity: number, date: string): number {
  const wd = isoWeekday(new Date(date + "T00:00:00"));
  const entry = template[String(wd) as "1"];
  if (entry && entry.capacity != null) return entry.capacity;
  return defaultCapacity;
}

interface SickPeriod {
  id: string;
  studentId: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
}

export class MemStorage implements IStorage {
  private users: Map<string, User> = new Map();
  private timeSlots: Map<string, TimeSlot> = new Map();
  private bookings: Map<string, Booking> = new Map();
  private notifications: Map<string, Notification> = new Map();
  private documents: Map<string, Document> = new Map();
  private trainerServicesMap: Map<string, TrainerService> = new Map();
  private consents: Map<string, UserConsent> = new Map();
  private recurringBookings: Map<string, RecurringBooking> = new Map();
  /** Keys: `${recurringBookingId}:${YYYY-MM-DD}` */
  private recurringBookingExceptions: Set<string> = new Set();
  private holidays: Map<string, Holiday> = new Map();
  private blockedPeriods: Map<string, { id: string; startDate: string; endDate: string; createdAt: Date }> = new Map();
  private membershipPayments: Map<string, MembershipPayment> = new Map();
  private trainerPayments: Map<string, TrainerPayment> = new Map();
  private paymentReports: Map<string, PaymentReport> = new Map();
  private sickPeriods: Map<string, SickPeriod> = new Map();
  private broadcastLogs: Map<string, BroadcastLog> = new Map();
  private pushSubscriptions: Map<string, PushSubscriptionData> = new Map();
  private parentChildren: Map<string, ParentChild> = new Map();
  private settings: TrainerSettings = {
    id: randomUUID(),
    dayStartHour: 8,
    dayEndHour: 20,
    weeklyTemplate: defaultWeeklyTemplate(8, 20),
    cancelDeadlineHours: 3,
    bookingDeadlineHours: 1,
    defaultCapacity: 2,
    reminderMinutes: null,
    welcomeMessage: null,
    pricingTiers: DEFAULT_PRICING_TIERS.map((t) => ({ ...t })),
    individualTrainingPriceRub: 1000,
    paymentPhone: null,
    paymentQrs: [],
    updatedAt: new Date(),
  };

  constructor() {
    this.seedData();
  }

  private seedData() {
    // Create trainer user
    const trainerId = randomUUID();
    const trainer: User = {
      id: trainerId,
      phone: "79991234567",
      firstName: "Константин",
      lastName: "Владимирович",
      middleName: null,
      birthDate: null,
      trainerNotes: null,
      parentFullName: null,
      parentPhone: null,
      motherFullName: null,
      motherPhone: null,
      fatherFullName: null,
      fatherPhone: null,
      guardianFullName: null,
      guardianPhone: null,
      legalRepresentativeConfirmed: false,
      sickUntil: null,
      sickNote: null,
      exemptMembership: false,
      exemptTrainerPayment: false,
      isActive: true,
      isPendingApproval: false,
      welcomeShown: true,
      cvRestartDate: null,
      customSessionPriceRub: null,
      role: "trainer",
      isParent: false,
      isAlsoStudent: false,
      wantsIndividualTraining: false,
      isVerified: true,
      verificationCode: null,
      password: getRecoveryPassword(),
      mustChangePassword: false,
      lastLogin: null,
      selectedServiceId: null,
      createdAt: new Date()
    };
    this.users.set(trainerId, trainer);

    // NB: дефолтная услуга больше не создаётся — цена ученика берётся из «Тарифов абонементов».

    const seedDocs: { title: string; content: string; kind: "required" | "pricing"; priceSurchargeRub?: number }[] = [
      {
        title: "Правила техники безопасности в тренажёрном зале",
        kind: "required",
        content: "1. Перед тренировкой обязательно проведите разминку.\n2. Используйте оборудование строго по назначению.\n3. Не допускайте перегрузок, при недомогании немедленно прекратите занятие и сообщите тренеру.\n4. Соблюдайте чистоту, после упражнений возвращайте инвентарь на место.\n5. Запрещено заниматься в состоянии алкогольного или наркотического опьянения.\n\nЯ ознакомлен(а) с правилами техники безопасности и обязуюсь их соблюдать."
      },
      {
        title: "Разрешение на фото- и видеосъёмку",
        kind: "pricing",
        priceSurchargeRub: 500,
        content: "Я даю согласие тренеру и администрации зала на проведение фото- и видеосъёмки во время тренировок, а также на использование полученных материалов в информационных, рекламных и образовательных целях (соцсети, сайт, отчётность).\n\nБез этого согласия стоимость одной тренировки увеличивается на сумму, указанную тренером.\n\nСогласие можно отозвать в любой момент в профиле."
      }
    ];
    for (const d of seedDocs) {
      const id = randomUUID();
      this.documents.set(id, {
        id,
        title: d.title,
        content: d.content,
        kind: d.kind,
        priceSurchargeRub: d.priceSurchargeRub ?? null,
        isActive: true,
        createdAt: new Date()
      });
    }

    // Generate time slots for the next 30 days
    const today = new Date();
    for (let i = 0; i < 30; i++) {
      const date = new Date(today);
      date.setDate(today.getDate() + i);
      this.generateTimeSlotsForDate(date.toISOString().split('T')[0]);
    }
  }

  private generateTimeSlotsForDate(date: string) {
    const { startHour: startH, endHour: endH } = getDaySlotHourBounds(this.settings, date);
    const isHoliday = Array.from(this.holidays.values()).some(h => h.date === date);
    const capacity = resolveCapacity(this.settings.weeklyTemplate, this.settings.defaultCapacity, date);
    for (let hour = startH; hour < endH; hour++) {
      if (this.findSlotsAtHour(date, hour).length > 0) continue;
      const timeSlotId = randomUUID();
      const working = isWorkingHour(this.settings.weeklyTemplate, date, hour);
      let blockReason: string | null = null;
      if (isHoliday) blockReason = "holiday";
      else if (!working) blockReason = "template";
      const timeSlot: TimeSlot = {
        id: timeSlotId,
        date,
        time: `${hour.toString().padStart(2, "0")}:00`,
        maxCapacity: capacity,
        isManualCapacity: false,
        isBlocked: blockReason !== null,
        blockReason,
        blockNote: null,
        isIntroductory: false,
        createdAt: new Date(),
      };
      this.timeSlots.set(timeSlotId, timeSlot);
    }
  }

  async getUser(id: string): Promise<User | undefined> {
    return this.users.get(id);
  }

  async getUserByPhone(phone: string): Promise<User | undefined> {
    return Array.from(this.users.values()).find(user => user.phone === phone);
  }

  async findStudentByFullName(
    firstName: string,
    lastName: string,
    middleName?: string | null,
  ): Promise<User | undefined> {
    const key = studentFullNameKey({ firstName, lastName, middleName });
    if (!key) return undefined;
    return Array.from(this.users.values()).find(
      (user) =>
        studentFullNameKey(user) === key &&
        (user.role === "student" || (user.role === "parent" && user.isAlsoStudent)),
    );
  }

  async findStudentByLastFirst(firstName: string, lastName: string): Promise<User | undefined> {
    const key = studentLastFirstKey({ firstName, lastName });
    if (!key) return undefined;
    return Array.from(this.users.values()).find(
      (user) =>
        studentLastFirstKey(user) === key &&
        (user.role === "student" || (user.role === "parent" && user.isAlsoStudent)),
    );
  }

  async createUser(insertUser: InsertUser): Promise<User> {
    // Защита от второго тренера — как в DbStorage
    if (insertUser.role === "trainer" && (await this.getTrainer())) {
      throw new Error("Тренер уже существует");
    }
    const id = randomUUID();
    const user: User = {
      id,
      phone: insertUser.phone,
      firstName: insertUser.firstName,
      lastName: insertUser.lastName ?? null,
      middleName: insertUser.middleName ?? null,
      birthDate: insertUser.birthDate ?? null,
      trainerNotes: insertUser.trainerNotes ?? null,
      parentFullName: insertUser.parentFullName ?? null,
      parentPhone: insertUser.parentPhone ?? null,
      motherFullName: insertUser.motherFullName ?? null,
      motherPhone: insertUser.motherPhone ?? null,
      fatherFullName: insertUser.fatherFullName ?? null,
      fatherPhone: insertUser.fatherPhone ?? null,
      guardianFullName: insertUser.guardianFullName ?? null,
      guardianPhone: insertUser.guardianPhone ?? null,
      legalRepresentativeConfirmed: (insertUser as any).legalRepresentativeConfirmed ?? false,
      sickUntil: insertUser.sickUntil ?? null,
      sickNote: insertUser.sickNote ?? null,
      exemptMembership: (insertUser as any).exemptMembership ?? false,
      exemptTrainerPayment: (insertUser as any).exemptTrainerPayment ?? false,
      isActive: true,
      isPendingApproval: insertUser.isPendingApproval ?? false,
      cvRestartDate: null,
      role: insertUser.role || "student",
      isParent: (insertUser as any).isParent ?? false,
      isAlsoStudent: (insertUser as any).isAlsoStudent ?? false,
      // wantsIntroductoryTraining: (insertUser as any).wantsIntroductoryTraining ?? false,
      wantsIndividualTraining: (insertUser as any).wantsIndividualTraining ?? false,
      customSessionPriceRub: (insertUser as any).customSessionPriceRub ?? null,
      isVerified: insertUser.isVerified ?? false,
      verificationCode: null,
      password: insertUser.password ?? "",
      mustChangePassword: insertUser.mustChangePassword ?? false,
      welcomeShown: false,
      lastLogin: null,
      selectedServiceId: null,
      createdAt: new Date()
    };
    this.users.set(id, user);
    if (user.role === "student" || user.role === "parent") {
      await this.assignDefaultServiceToUser(id);
    }
    return user;
  }

  async updateUser(id: string, updates: Partial<User>): Promise<User> {
    const user = this.users.get(id);
    if (!user) throw new Error("Пользователь не найден");
    
    const updatedUser = { ...user, ...updates };
    this.users.set(id, updatedUser);
    return updatedUser;
  }

  async setWantsIndividualTraining(userId: string, enabled: boolean): Promise<User> {
    return this.updateUser(userId, { wantsIndividualTraining: enabled === true });
  }

  async verifyUser(id: string): Promise<User> {
    const user = this.users.get(id);
    if (!user) throw new Error("Пользователь не найден");
    
    const verifiedUser = { ...user, isVerified: true, verificationCode: null };
    this.users.set(id, verifiedUser);
    return verifiedUser;
  }

  async getChildrenByParent(parentId: string): Promise<User[]> {
    const childIds = Array.from(this.parentChildren.values())
      .filter((l) => l.parentId === parentId)
      .map((l) => l.childId);
    return childIds
      .map((cid) => this.users.get(cid))
      .filter((u): u is User => !!u && u.role === "student");
  }

  async getParentsByChild(childId: string): Promise<User[]> {
    const parentIds = Array.from(this.parentChildren.values())
      .filter((l) => l.childId === childId)
      .map((l) => l.parentId);
    return parentIds
      .map((pid) => this.users.get(pid))
      .filter((u): u is User => !!u && u.role === "parent");
  }

  async addParentChild(link: InsertParentChild): Promise<ParentChild> {
    const existing = Array.from(this.parentChildren.values()).find(
      (l) => l.parentId === link.parentId && l.childId === link.childId,
    );
    if (existing) return existing;
    const row: ParentChild = {
      id: randomUUID(),
      parentId: link.parentId,
      childId: link.childId,
      createdAt: new Date(),
    };
    this.parentChildren.set(row.id, row);
    return row;
  }

  async isParentOfChild(parentId: string, childId: string): Promise<boolean> {
    return Array.from(this.parentChildren.values()).some(
      (l) => l.parentId === parentId && l.childId === childId,
    );
  }

  async deleteUser(id: string): Promise<void> {
    const user = this.users.get(id);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role === "trainer") throw new Error("Нельзя удалить тренера");

    for (const [lid, link] of Array.from(this.parentChildren.entries())) {
      if (link.parentId === id || link.childId === id) {
        this.parentChildren.delete(lid);
      }
    }

    // Remove all bookings made by this student
    for (const [bookingId, booking] of Array.from(this.bookings.entries())) {
      if (booking.studentId === id) {
        this.bookings.delete(bookingId);
      }
    }
    // Remove all notifications for this user
    for (const [notifId, notif] of Array.from(this.notifications.entries())) {
      if (notif.userId === id) {
        this.notifications.delete(notifId);
      } else if ((notif as any).relatedUserId === id) {
        // Nullify relatedUserId in trainer notifications referencing this student
        this.notifications.set(notifId, { ...notif, relatedUserId: null } as any);
      }
    }
    // Remove all consents recorded by this user
    for (const [consentId, consent] of Array.from(this.consents.entries())) {
      if (consent.userId === id) {
        this.consents.delete(consentId);
      }
    }
    // Remove recurring rules for this user
    for (const [rid, rule] of Array.from(this.recurringBookings.entries())) {
      if (rule.studentId === id) {
        this.recurringBookings.delete(rid);
      }
    }
    // Remove membership payments for this student
    for (const [pid, payment] of Array.from(this.membershipPayments.entries())) {
      if (payment.studentId === id) {
        this.membershipPayments.delete(pid);
      }
    }
    // Remove trainer payments for this student
    for (const [pid, payment] of Array.from(this.trainerPayments.entries())) {
      if (payment.studentId === id) {
        this.trainerPayments.delete(pid);
      }
    }
    this.users.delete(id);
  }

  // ----- Documents -----
  async getDocuments(activeOnly = false): Promise<Document[]> {
    const all = Array.from(this.documents.values());
    const filtered = activeOnly ? all.filter(d => d.isActive) : all;
    return filtered.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  }

  async getDocument(id: string): Promise<Document | undefined> {
    return this.documents.get(id);
  }

  async createDocument(doc: InsertDocument): Promise<Document> {
    const id = randomUUID();
    const document: Document = {
      id,
      title: doc.title,
      content: doc.content,
      kind: (doc as any).kind ?? "required",
      priceSurchargeRub: (doc as any).priceSurchargeRub ?? null,
      isActive: doc.isActive ?? true,
      createdAt: new Date()
    };
    this.documents.set(id, document);
    return document;
  }

  async updateDocument(id: string, updates: Partial<Document>): Promise<Document> {
    const doc = this.documents.get(id);
    if (!doc) throw new Error("Документ не найден");
    const updated = { ...doc, ...updates };
    this.documents.set(id, updated);
    return updated;
  }

  async deleteDocument(id: string): Promise<void> {
    if (!this.documents.has(id)) throw new Error("Документ не найден");
    // Remove related consents
    for (const [cid, c] of Array.from(this.consents.entries())) {
      if (c.documentId === id) this.consents.delete(cid);
    }
    this.documents.delete(id);
  }

  // ----- Consents -----
  async getConsentsByUser(userId: string): Promise<(UserConsent & { document: Document })[]> {
    const list = Array.from(this.consents.values()).filter(c => c.userId === userId);
    const mapped = list
      .map(c => {
        const doc = this.documents.get(c.documentId);
        if (!doc) return null;
        return { ...c, document: doc };
      })
      .filter(Boolean) as (UserConsent & { document: Document })[];
    const seen = new Set<string>();
    return mapped.filter((row) => {
      if (seen.has(row.documentId)) return false;
      seen.add(row.documentId);
      return true;
    });
  }

  async recordConsent(userId: string, documentId: string): Promise<UserConsent> {
    const existing = Array.from(this.consents.values()).find(
      (c) => c.userId === userId && c.documentId === documentId,
    );
    if (existing) return existing;

    const id = randomUUID();
    const consent: UserConsent = {
      id,
      userId,
      documentId,
      acceptedAt: new Date()
    };
    this.consents.set(id, consent);
    return consent;
  }

  async getStudentWithConsents(id: string): Promise<StudentWithConsents | undefined> {
    const user = this.users.get(id);
    if (!user) return undefined;
    const consents = await this.getConsentsByUser(id);
    return { ...user, consents };
  }

  async revokeConsent(userId: string, documentId: string): Promise<boolean> {
    let removed = false;
    for (const [cid, c] of Array.from(this.consents.entries())) {
      if (c.userId === userId && c.documentId === documentId) {
        this.consents.delete(cid);
        removed = true;
      }
    }
    return removed;
  }

  async getTrainerServices(activeOnly = false): Promise<TrainerService[]> {
    const all = Array.from(this.trainerServicesMap.values());
    const filtered = activeOnly ? all.filter((s) => s.isActive) : all;
    return filtered.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }

  async getTrainerService(id: string): Promise<TrainerService | undefined> {
    return this.trainerServicesMap.get(id);
  }

  async getDefaultTrainerService(): Promise<TrainerService | undefined> {
    const all = await this.getTrainerServices(true);
    return all.find((s) => s.isDefault) ?? all[0];
  }

  async createTrainerService(data: InsertTrainerService): Promise<TrainerService> {
    const id = randomUUID();
    if (data.isDefault) {
      for (const s of Array.from(this.trainerServicesMap.values())) {
        if (s.isDefault) this.trainerServicesMap.set(s.id, { ...s, isDefault: false });
      }
    }
    const service: TrainerService = {
      id,
      name: data.name,
      priceRub: data.priceRub ?? 0,
      isActive: data.isActive ?? true,
      isDefault: data.isDefault ?? false,
      sortOrder: data.sortOrder ?? 0,
      createdAt: new Date(),
    };
    this.trainerServicesMap.set(id, service);
    return service;
  }

  async updateTrainerService(id: string, updates: Partial<TrainerService>): Promise<TrainerService> {
    const cur = this.trainerServicesMap.get(id);
    if (!cur) throw new Error("Услуга не найдена");
    if (updates.isDefault) {
      for (const s of Array.from(this.trainerServicesMap.values())) {
        if (s.id !== id && s.isDefault) this.trainerServicesMap.set(s.id, { ...s, isDefault: false });
      }
    }
    const updated = { ...cur, ...updates };
    this.trainerServicesMap.set(id, updated);
    return updated;
  }

  async deleteTrainerService(id: string): Promise<void> {
    const cur = this.trainerServicesMap.get(id);
    if (!cur) throw new Error("Услуга не найдена");
    if (cur.isDefault) throw new Error("Нельзя удалить услугу по умолчанию");
    const active = (await this.getTrainerServices(true)).filter((s) => s.id !== id);
    if (active.length === 0) throw new Error("Должна остаться хотя бы одна активная услуга");
    const fallback = active.find((s) => s.isDefault) ?? active[0];
    for (const u of Array.from(this.users.values())) {
      if (u.selectedServiceId === id) {
        this.users.set(u.id, { ...u, selectedServiceId: fallback.id });
      }
    }
    this.trainerServicesMap.delete(id);
  }

  async assignDefaultServiceToUser(userId: string): Promise<void> {
    const user = this.users.get(userId);
    if (!user || user.selectedServiceId) return;
    const def = await this.getDefaultTrainerService();
    if (!def) return;
    this.users.set(userId, { ...user, selectedServiceId: def.id });
  }

  async getStudentAccountSummary(studentId: string, todayStr: string): Promise<StudentAccountSummary | undefined> {
    const user = this.users.get(studentId);
    if (!user) return undefined;
    await this.assignDefaultServiceToUser(studentId);
    const refreshed = this.users.get(studentId)!;
    const activeDocs = await this.getDocuments(true);
    const consents = await this.getConsentsByUser(studentId);
    const signedDocumentIds = new Set(consents.map((c) => c.documentId));
    // Цена сессии берётся из «Тарифов абонементов» (+ индивидуальная опция), а не из услуг.
    const payStatus = await this.getStudentPaymentStatus(studentId, todayStr);
    const activePay = payStatus.activeTrainerPayment;
    const subCount = activePay?.totalSessions ?? 1;
    let rate = resolveSessionRate(
      this.settings.pricingTiers,
      this.settings.individualTrainingPriceRub,
      refreshed.wantsIndividualTraining === true,
      subCount,
    );
    // Если при продаже абонемента цена за занятие была задана вручную (отличается от тарифа),
    // используем её как ставку сессии, пока абонемент активен.
    if (activePay && activePay.pricePerSessionRub > 0 && activePay.pricePerSessionRub !== rate.pricePerSessionRub) {
      rate = { label: rate.label, pricePerSessionRub: activePay.pricePerSessionRub };
    }
    const sessionPrice = computeSessionPrice({
      service: { id: null, name: rate.label, priceRub: rate.pricePerSessionRub },
      documents: activeDocs,
      signedDocumentIds,
    });
    let trainerPaymentRemaining: number | null = null;
    let trainerPaymentTotal: number | null = null;
    if (payStatus.activeTrainerPayment) {
      const p = payStatus.activeTrainerPayment;
      trainerPaymentTotal = p.totalSessions;
      trainerPaymentRemaining = Math.max(0, p.totalSessions - p.usedSessions);
    }
    return {
      sessionPrice,
      signedDocumentIds: Array.from(signedDocumentIds),
      pendingRequiredCount: missingRequiredDocumentIds(activeDocs, signedDocumentIds).length,
      trainerPaymentRemaining,
      trainerPaymentTotal,
      exemptTrainerPayment: refreshed.exemptTrainerPayment === true,
      exemptMembership: refreshed.exemptMembership === true,
      wantsIndividualTraining: refreshed.wantsIndividualTraining === true,
    };
  }

  async getTimeSlotById(id: string): Promise<TimeSlot | undefined> {
    return this.timeSlots.get(id);
  }

  async getTimeSlotsByDate(date: string): Promise<TimeSlotWithBookings[]> {
    const slots = Array.from(this.timeSlots.values()).filter(slot => slot.date === date);
    
    return Promise.all(slots.map(async slot => {
      const bookings = await this.getBookingsByTimeSlot(slot.id);
      const activeBookings = bookings.filter(b => b.status !== "cancelled");
      const confirmedBookings = bookings.filter(b => b.status === "confirmed");
      const withSource = this.attachBookingSources(activeBookings);
      
      return {
        ...slot,
        bookings: withSource,
        availableSpots: Math.max(0, slot.maxCapacity - confirmedBookings.length)
      };
    }));
  }

  private attachBookingSources<T extends Booking & { student: ScheduleBookingStudent }>(
    bookings: T[],
  ): (T & { bookingSource: BookingSource })[] {
    return bookings.map((booking) => {
      const bookedByUser = this.users.get(booking.bookedBy);
      return {
        ...booking,
        bookingSource: resolveBookingSource(booking, bookedByUser),
      };
    });
  }

  async getTimeSlotsByDateRange(startDate: string, endDate: string): Promise<TimeSlotWithBookings[]> {
    const slots = Array.from(this.timeSlots.values()).filter(slot => 
      slot.date >= startDate && slot.date <= endDate
    );
    
    return Promise.all(slots.map(async slot => {
      const bookings = await this.getBookingsByTimeSlot(slot.id);
      const activeBookings = bookings.filter(b => b.status !== "cancelled");
      const confirmedBookings = bookings.filter(b => b.status === "confirmed");
      const withSource = this.attachBookingSources(activeBookings);
      
      return {
        ...slot,
        bookings: withSource,
        availableSpots: Math.max(0, slot.maxCapacity - confirmedBookings.length)
      };
    }));
  }

  async createTimeSlot(insertTimeSlot: InsertTimeSlot): Promise<TimeSlot> {
    const id = randomUUID();
    const timeSlot: TimeSlot = {
      ...insertTimeSlot,
      id,
      maxCapacity: insertTimeSlot.maxCapacity || resolveCapacity(this.settings.weeklyTemplate, this.settings.defaultCapacity, insertTimeSlot.date),
      isManualCapacity: insertTimeSlot.isManualCapacity ?? false,
      isBlocked: insertTimeSlot.isBlocked || false,
      blockReason: insertTimeSlot.blockReason ?? null,
      blockNote: insertTimeSlot.blockNote ?? null,
      isIntroductory: insertTimeSlot.isIntroductory ?? false,
      createdAt: new Date()
    };
    this.timeSlots.set(id, timeSlot);
    return timeSlot;
  }

  async updateTimeSlot(id: string, updates: Partial<TimeSlot>): Promise<TimeSlot> {
    const timeSlot = this.timeSlots.get(id);
    if (!timeSlot) throw new Error("Временной слот не найден");
    
    const updatedTimeSlot = { ...timeSlot, ...updates };
    this.timeSlots.set(id, updatedTimeSlot);
    return updatedTimeSlot;
  }

  async generateTimeSlots(date: string): Promise<TimeSlot[]> {
    this.generateTimeSlotsForDate(date);
    return Array.from(this.timeSlots.values()).filter(slot => slot.date === date);
  }

  async getBooking(id: string): Promise<BookingWithDetails | undefined> {
    const booking = this.bookings.get(id);
    if (!booking) return undefined;

    const student = await this.getUser(booking.studentId);
    const timeSlot = this.timeSlots.get(booking.timeSlotId);
    
    if (!student || !timeSlot) return undefined;

    return {
      ...booking,
      student: {
        firstName: student.firstName,
        lastName: student.lastName || "",
        phone: student.phone,
        role: student.role,
        exemptMembership: student.exemptMembership ?? false,
        exemptTrainerPayment: student.exemptTrainerPayment ?? false,
        sickUntil: student.sickUntil ?? null,
        wantsIndividualTraining: student.wantsIndividualTraining ?? false,
      },
      timeSlot
    };
  }

  async getBookingsByStudent(studentId: string): Promise<BookingWithDetails[]> {
    const bookings = Array.from(this.bookings.values()).filter(b => b.studentId === studentId);
    
    const bookingsWithDetails = await Promise.all(
      bookings.map(async booking => {
        const student = await this.getUser(booking.studentId);
        const timeSlot = this.timeSlots.get(booking.timeSlotId);
        
        if (!student || !timeSlot) return null;

        return {
          ...booking,
          student: {
            firstName: student.firstName,
            lastName: student.lastName || "",
            phone: student.phone,
            role: student.role,
            exemptMembership: student.exemptMembership ?? false,
            exemptTrainerPayment: student.exemptTrainerPayment ?? false,
            sickUntil: student.sickUntil ?? null,
          },
          timeSlot
        };
      })
    );

    return bookingsWithDetails.filter(Boolean) as BookingWithDetails[];
  }

  async listActiveBookings(): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(b => b.status !== "cancelled");
  }

  async getBookingsByTimeSlot(timeSlotId: string): Promise<BookingWithDetails[]> {
    const bookings = Array.from(this.bookings.values()).filter(b => b.timeSlotId === timeSlotId);
    
    const bookingsWithDetails = await Promise.all(
      bookings.map(async booking => {
        const student = await this.getUser(booking.studentId);
        const timeSlot = this.timeSlots.get(booking.timeSlotId);
        
        if (!student || !timeSlot) return null;

        return {
          ...booking,
          student: {
            firstName: student.firstName,
            lastName: student.lastName || "",
            phone: student.phone,
            role: student.role,
            exemptMembership: student.exemptMembership ?? false,
            exemptTrainerPayment: student.exemptTrainerPayment ?? false,
            sickUntil: student.sickUntil ?? null,
            wantsIndividualTraining: student.wantsIndividualTraining ?? false,
          },
          timeSlot
        };
      })
    );

    return bookingsWithDetails.filter(Boolean) as BookingWithDetails[];
  }

  /** Активные записи слота — участники для проверки наложения индивидуальной тренировки. */
  private slotOccupants(timeSlotId: string, excludeBookingId?: string): SlotParticipant[] {
    const out: SlotParticipant[] = [];
    for (const b of Array.from(this.bookings.values())) {
      if (b.timeSlotId !== timeSlotId || b.status === "cancelled") continue;
      if (excludeBookingId && b.id === excludeBookingId) continue;
      const user = this.users.get(b.studentId);
      if (!user) continue;
      out.push({
        studentId: b.studentId,
        identity: studentIdentityKey(user),
        individual: user.wantsIndividualTraining === true,
        name: slotParticipantName(user),
      });
    }
    return out;
  }

  private individualConflictFor(
    timeSlotId: string,
    candidateStudentId: string,
    excludeBookingId?: string,
  ): IndividualConflict | null {
    const candidate = this.users.get(candidateStudentId);
    const slot = this.timeSlots.get(timeSlotId);
    if (!candidate || !slot) return null;
    return findIndividualSlotConflict(
      {
        studentId: candidateStudentId,
        identity: studentIdentityKey(candidate),
        individual: candidate.wantsIndividualTraining === true,
      },
      this.slotOccupants(timeSlotId, excludeBookingId),
    );
  }

  async findIndividualSlotConflict(
    timeSlotId: string,
    candidateStudentId: string,
    excludeBookingId?: string,
  ): Promise<IndividualConflict | null> {
    return this.individualConflictFor(timeSlotId, candidateStudentId, excludeBookingId);
  }

  /** Бросает IndividualSlotConflictError, если индивидуальная тренировка пересекается с чужой записью. */
  private assertIndividualSlotFree(
    timeSlotId: string,
    candidateStudentId: string,
    excludeBookingId?: string,
  ): void {
    const conflict = this.individualConflictFor(timeSlotId, candidateStudentId, excludeBookingId);
    if (!conflict) return;
    const slot = this.timeSlots.get(timeSlotId);
    throw new IndividualSlotConflictError(
      conflict,
      slot ? formatSlotLabel(slot.date, slot.time) : "",
    );
  }

  async createBooking(insertBooking: InsertBooking): Promise<Booking> {
    const duplicate = Array.from(this.bookings.values()).find(
      (b) =>
        b.studentId === insertBooking.studentId &&
        b.timeSlotId === insertBooking.timeSlotId &&
        b.status !== "cancelled",
    );
    if (duplicate) {
      throw new Error("Ученик уже записан на это время");
    }
    this.assertIndividualSlotFree(insertBooking.timeSlotId, insertBooking.studentId);

    const id = randomUUID();
    const status = insertBooking.status || "pending";
    const booking: Booking = {
      ...insertBooking,
      id,
      status,
      notes: insertBooking.notes || null,
      recurringBookingId: insertBooking.recurringBookingId || null,
      attendanceStatus: null,
      attendanceNote: null,
      attendanceMarkedAt: null,
      consumedTrainerPaymentId: null,
      cancelSource: null,
      paidOutsideSubscription: false,
      createdAt: new Date(),
      confirmedAt: status === "confirmed" ? new Date() : null,
      cancelledAt: null
    };
    this.bookings.set(id, booking);
    return booking;
  }

  async updateBooking(id: string, updates: Partial<Booking>): Promise<Booking> {
    const booking = this.bookings.get(id);
    if (!booking) throw new Error("Запись не найдена");
    
    const updatedBooking = { ...booking, ...updates };
    this.bookings.set(id, updatedBooking);
    return updatedBooking;
  }

  async confirmBooking(id: string): Promise<Booking> {
    const booking = this.bookings.get(id);
    if (!booking) throw new Error("Запись не найдена");
    
    const confirmedBooking = { 
      ...booking, 
      status: "confirmed" as const, 
      confirmedAt: new Date() 
    };
    this.bookings.set(id, confirmedBooking);
    return confirmedBooking;
  }

  async getRawBooking(id: string): Promise<Booking | undefined> {
    return this.bookings.get(id);
  }

  async rescheduleBooking(bookingId: string, newTimeSlotId: string, byRole: "trainer" | "student"): Promise<Booking> {
    const booking = this.bookings.get(bookingId);
    if (!booking) throw new Error("Запись не найдена");
    if (booking.status === "cancelled") throw new Error("Нельзя перенести отменённую запись");

    const newSlot = this.timeSlots.get(newTimeSlotId);
    if (!newSlot) throw new Error("Слот не найден");
    if (newSlot.isBlocked) throw new Error("Выбранный слот заблокирован");

    // Check new slot is in the future
    const slotStartMs = new Date(`${newSlot.date}T${newSlot.time.slice(0,5)}:00+03:00`).getTime();
    if (slotStartMs <= Date.now()) throw new Error("Нельзя перенести на прошедшее время");

    // Check capacity in new slot
    const occupiedInNewSlot = Array.from(this.bookings.values()).filter(
      b => b.id !== bookingId && b.timeSlotId === newTimeSlotId && b.status !== "cancelled"
    ).length;
    if (occupiedInNewSlot >= newSlot.maxCapacity) throw new Error("В выбранном слоте нет свободных мест");

    // Check student doesn't already have a booking at this exact new slot
    const existingInNewSlot = Array.from(this.bookings.values()).find(b => {
      if (b.id === bookingId || b.studentId !== booking.studentId || b.status === "cancelled") return false;
      return b.timeSlotId === newTimeSlotId;
    });
    if (existingInNewSlot) throw new Error("У ученика уже есть запись на этот час");

    this.assertIndividualSlotFree(newTimeSlotId, booking.studentId, bookingId);

    // If student-initiated reschedule of a confirmed booking → back to pending
    const newStatus =
      byRole === "student" && booking.status === "confirmed" ? "pending" : booking.status;
    const newConfirmedAt = newStatus === "pending" ? null : booking.confirmedAt;

    if (booking.recurringBookingId) {
      const oldSlot = this.timeSlots.get(booking.timeSlotId);
      if (oldSlot) {
        await this.addRecurringBookingException(booking.recurringBookingId, oldSlot.date);
      }
    }

    const updated: Booking = {
      ...booking,
      timeSlotId: newTimeSlotId,
      status: newStatus as Booking["status"],
      confirmedAt: newConfirmedAt,
      recurringBookingId: booking.recurringBookingId ? null : booking.recurringBookingId,
    };
    this.bookings.set(bookingId, updated);
    return updated;
  }

  async cancelBooking(id: string): Promise<Booking> {
    const booking = this.bookings.get(id);
    if (!booking) throw new Error("Запись не найдена");

    if (booking.recurringBookingId) {
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (slot) {
        await this.addRecurringBookingException(booking.recurringBookingId, slot.date);
      }
    }

    // If this booking had consumed a trainer session, refund it
    let consumedId = booking.consumedTrainerPaymentId ?? null;
    if (consumedId) {
      this.refundTrainerSession(consumedId);
      consumedId = null;
    }

    const cancelledBooking = {
      ...booking,
      status: "cancelled" as const,
      cancelledAt: new Date(),
      consumedTrainerPaymentId: consumedId,
      // Ручная отмена: сбрасываем отметку блокировки, чтобы запись не восстановилась автоматически.
      cancelSource: null,
    };
    this.bookings.set(id, cancelledBooking);
    return cancelledBooking;
  }

  async markAttendance(
    bookingId: string,
    status: AttendanceStatus | null,
    note: string | null,
  ): Promise<Booking> {
    const booking = this.bookings.get(bookingId);
    if (!booking) throw new Error("Запись не найдена");

    const wasConsuming = booking.attendanceStatus === "attended" || booking.attendanceStatus === "late";
    const willConsume = status === "attended" || status === "late";

    let consumedId: string | null = booking.consumedTrainerPaymentId ?? null;

    // Refund previously consumed session if attendance no longer counts
    if (wasConsuming && !willConsume && consumedId) {
      this.refundTrainerSession(consumedId);
      consumedId = null;
    }

    // Consume a session if newly counting attendance and not yet linked to a subscription
    if (willConsume && !consumedId) {
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (slot) {
        const sub = this.findActiveTrainerSubscriptionFor(booking.studentId, slot.date);
        if (sub) {
          consumedId = sub.id;
          this.consumeTrainerSession(sub.id);
        }
      }
    }

    const updated: Booking = {
      ...booking,
      attendanceStatus: status,
      attendanceNote: status ? (note ?? null) : null,
      attendanceMarkedAt: status ? new Date() : null,
      consumedTrainerPaymentId: consumedId,
    };
    this.bookings.set(bookingId, updated);
    return updated;
  }

  // ----- Trainer subscription helpers -----
  private countUsedSessions(subscriptionId: string): number {
    let used = 0;
    for (const b of Array.from(this.bookings.values())) {
      if (b.consumedTrainerPaymentId === subscriptionId) used++;
    }
    return used;
  }

  private findActiveTrainerSubscriptionFor(studentId: string, dateStr: string): TrainerPayment | null {
    // Pick the oldest active subscription with remaining capacity, started on/before date
    const candidates = Array.from(this.trainerPayments.values())
      .filter(p => p.studentId === studentId && p.status === "active" && p.startDate <= dateStr)
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
    for (const p of candidates) {
      if (this.countUsedSessions(p.id) < p.totalSessions) return p;
    }
    return null;
  }

  /** Subscription already consumed for a training on this date (after attendance). */
  private findConsumedTrainerPaymentForDate(studentId: string, dateStr: string): TrainerPayment | null {
    for (const booking of Array.from(this.bookings.values())) {
      if (booking.studentId !== studentId || !booking.consumedTrainerPaymentId) continue;
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (!slot || slot.date !== dateStr) continue;
      const sub = this.trainerPayments.get(booking.consumedTrainerPaymentId);
      if (sub) return sub;
    }
    return null;
  }

  private consumeTrainerSession(subscriptionId: string) {
    const sub = this.trainerPayments.get(subscriptionId);
    if (!sub) return;
    const used = this.countUsedSessions(subscriptionId);
    if (used >= sub.totalSessions && sub.status === "active") {
      this.trainerPayments.set(subscriptionId, {
        ...sub,
        status: "completed",
        completedAt: new Date(),
      });
    }
  }

  private refundTrainerSession(subscriptionId: string) {
    const sub = this.trainerPayments.get(subscriptionId);
    if (!sub) return;
    // After refund the subscription should be active again if it was completed
    if (sub.status === "completed") {
      this.trainerPayments.set(subscriptionId, {
        ...sub,
        status: "active",
        completedAt: null,
      });
    }
  }

  async getStudentAttendanceStats(studentId: string): Promise<AttendanceStats> {
    const stats: AttendanceStats = {
      total: 0,
      attended: 0,
      late: 0,
      excused: 0,
      noShow: 0,
      pending: 0,
    };
    const nowMs = Date.now();
    for (const booking of Array.from(this.bookings.values())) {
      if (booking.studentId !== studentId) continue;
      // Count any booking that has an attendance status, even if cancelled (excused via sick-leave)
      if (booking.attendanceStatus) {
        stats.total++;
        switch (booking.attendanceStatus) {
          case "attended": stats.attended++; break;
          case "late": stats.late++; break;
          case "excused": stats.excused++; break;
          case "no_show": stats.noShow++; break;
        }
        continue;
      }
      // Pending: confirmed booking that already happened
      if (booking.status === "confirmed") {
        const slot = this.timeSlots.get(booking.timeSlotId);
        if (!slot) continue;
        const slotMs = new Date(`${slot.date}T${slot.time.slice(0, 5)}:00+03:00`).getTime();
        if (!isNaN(slotMs) && slotMs + 60 * 60 * 1000 < nowMs) {
          stats.pending++;
          stats.total++;
        }
      }
    }
    return stats;
  }

  async getUnmarkedBookings(withinDays = 60): Promise<UnmarkedBooking[]> {
    const nowMs = Date.now();
    const fromMs = nowMs - Math.max(1, withinDays) * 24 * 60 * 60 * 1000;
    const result: UnmarkedBooking[] = [];
    for (const booking of Array.from(this.bookings.values())) {
      if (booking.status !== "confirmed" || booking.attendanceStatus) continue;
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (!slot) continue;
      const slotMs = new Date(`${slot.date}T${slot.time.slice(0, 5)}:00+03:00`).getTime();
      if (isNaN(slotMs)) continue;
      // Тренировка уже закончилась (длительность 1 час), но отметки нет.
      if (slotMs + 60 * 60 * 1000 >= nowMs) continue;
      if (slotMs < fromMs) continue;
      const student = this.users.get(booking.studentId);
      // Больной ученик — не пропущенная отметка: место освобождено до снятия больничного.
      if (student?.sickUntil && slot.date <= student.sickUntil) continue;
      const name = [student?.firstName, student?.lastName].filter(Boolean).join(" ").trim();
      result.push({
        bookingId: booking.id,
        studentId: booking.studentId,
        studentName: name || "Ученик",
        date: slot.date,
        time: slot.time.slice(0, 5),
      });
    }
    result.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    return result;
  }

  async setStudentSickLeave(
    studentId: string,
    sickUntil: string | null,
    sickNote: string | null,
    startDate?: string,
  ): Promise<{ user: User; affectedCount: number }> {
    const user = this.users.get(studentId);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role !== "student") throw new Error("Только ученики могут уходить на больничный");

    const updatedUser: User = {
      ...user,
      sickUntil,
      sickNote: sickUntil ? (sickNote ?? null) : null,
    };
    this.users.set(studentId, updatedUser);

    // Track sick period history for ЧВ date calculation
    if (sickUntil) {
      const fromStr = startDate || localDateStr(new Date());
      // Update existing open period with same startDate, or create new one
      const existing = Array.from(this.sickPeriods.values()).find(
        p => p.studentId === studentId && p.startDate === fromStr,
      );
      if (existing) {
        this.sickPeriods.set(existing.id, { ...existing, endDate: sickUntil });
      } else {
        const spId = randomUUID();
        this.sickPeriods.set(spId, { id: spId, studentId, startDate: fromStr, endDate: sickUntil });
      }
    }

    let affectedCount = 0;
    if (sickUntil) {
      const fromStr = startDate || localDateStr(new Date());
      for (const [bid, booking] of Array.from(this.bookings.entries())) {
        if (booking.studentId !== studentId) continue;
        if (booking.status === "cancelled") continue;
        const slot = this.timeSlots.get(booking.timeSlotId);
        if (!slot) continue;
        if (slot.date < fromStr || slot.date > sickUntil) continue;
        // Refund any consumed trainer session: excused doesn't count
        let consumedId = booking.consumedTrainerPaymentId ?? null;
        if (consumedId) {
          this.refundTrainerSession(consumedId);
          consumedId = null;
        }
        // Запись НЕ отменяется: ученик остаётся в слоте с пометкой «болен»,
        // место временно может занять другой ученик (запись — только тренером).
        const marked: Booking = {
          ...booking,
          attendanceStatus: "excused",
          attendanceNote: sickNote ? `Болезнь: ${sickNote}` : "Болезнь",
          attendanceMarkedAt: new Date(),
          consumedTrainerPaymentId: consumedId,
        };
        this.bookings.set(bid, marked);
        affectedCount++;
      }
    }
    return { user: updatedUser, affectedCount };
  }

  // ====== Payments: membership (ЧВ/БВ) ======
  async getMembershipPayments(studentId: string): Promise<MembershipPayment[]> {
    return Array.from(this.membershipPayments.values())
      .filter(p => p.studentId === studentId)
      .sort((a, b) => {
        const ka = a.month || a.date || "";
        const kb = b.month || b.date || "";
        return kb.localeCompare(ka);
      });
  }

  async addMembershipPayment(
    studentId: string,
    input: MembershipPaymentInput,
    createdBy: string,
  ): Promise<MembershipPayment> {
    const user = this.users.get(studentId);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role !== "student" && !(user.role === "parent" && user.isAlsoStudent)) {
      throw new Error("Абонементы доступны только ученикам");
    }

    let derivedMonth: string | null = null;
    let effectiveStartDate: string | null = null;
    if (input.type === "monthly_cv") {
      derivedMonth = input.paidDate.slice(0, 7);
      // Досрочная оплата — новый месяц со дня после окончания текущего периода.
      // Оплата с опозданием — новый месяц со дня самой оплаты.
      const nextAllowed = await this.getNextCvAllowedDate(studentId);
      effectiveStartDate = nextAllowed
        ? (input.paidDate > nextAllowed ? input.paidDate : nextAllowed)
        : input.paidDate;
    } else {
      const dup = Array.from(this.membershipPayments.values()).find(
        p => p.studentId === studentId && p.type === "one_time_bv" && p.date === input.date,
      );
      if (dup) throw new Error("DUPLICATE_DATE");
    }

    const id = randomUUID();
    const payment: MembershipPayment = {
      id,
      studentId,
      type: input.type,
      month: input.type === "monthly_cv" ? derivedMonth : null,
      paidDate: input.type === "monthly_cv" ? input.paidDate : null,
      effectiveStartDate,
      date: input.type === "one_time_bv" ? input.date : null,
      note: input.note ?? null,
      createdBy,
      createdAt: new Date(),
    };
    this.membershipPayments.set(id, payment);
    return payment;
  }

  async deleteMembershipPayment(id: string): Promise<void> {
    if (!this.membershipPayments.has(id)) throw new Error("Payment not found");
    this.membershipPayments.delete(id);
  }

  async getNextCvAllowedDate(studentId: string): Promise<string | null> {
    const student = this.users.get(studentId);
    const cvRestartDate = student?.cvRestartDate ?? null;

    // Find the most recent monthly_cv payment (ignoring those before cvRestartDate if set)
    const cvPayments = Array.from(this.membershipPayments.values())
      .filter(p =>
        p.studentId === studentId &&
        p.type === "monthly_cv" &&
        p.paidDate &&
        (!cvRestartDate || p.paidDate >= cvRestartDate),
      )
      .sort((a, b) => (b.paidDate! > a.paidDate! ? 1 : -1));

    const last = cvPayments[0];
    if (!last?.paidDate) return null;

    // Начало периода: досрочная оплата стартует после текущего периода,
    // а оплата с опозданием — от своей даты (пропуск срока не съедает месяц).
    const baseDate = cvPeriodStartDate(last.paidDate, last.effectiveStartDate);
    const sickDays = this.collectSickDaysAfter(studentId, baseDate);
    return nextCvAllowedDateStr(baseDate, sickDays.size);
  }

  private collectSickDaysAfter(studentId: string, afterDate: string): Set<string> {
    const sickDays = new Set<string>();
    const dayAfterPaid = addDaysToDateStr(afterDate, 1);
    const studentPeriods = Array.from(this.sickPeriods.values()).filter(
      (p) => p.studentId === studentId && p.endDate > afterDate,
    );
    for (const period of studentPeriods) {
      const startStr = period.startDate > dayAfterPaid ? period.startDate : dayAfterPaid;
      for (const day of eachDateStrInRange(startStr, period.endDate)) {
        // Limit: max 15 sick days per calendar month count toward ЧВ extension
        const monthKey = day.slice(0, 7); // "YYYY-MM"
        const countInMonth = Array.from(sickDays).filter((d) => d.slice(0, 7) === monthKey).length;
        if (countInMonth < 15) {
          sickDays.add(day);
        }
      }
    }
    return sickDays;
  }

  // ====== Payments: trainer subscription ======
  private withUsage(p: TrainerPayment): TrainerPaymentWithUsage {
    return { ...p, usedSessions: this.countUsedSessions(p.id) };
  }

  async recordPaymentReport(
    userId: string,
    input: {
      kind: "hall" | "trainer";
      amountRub?: number;
      count?: number;
      qrName?: string | null;
      note?: string | null;
    },
  ): Promise<void> {
    const report: PaymentReport = {
      id: randomUUID(),
      userId,
      kind: input.kind,
      amountRub: input.amountRub ?? null,
      count: input.count ?? null,
      qrName: input.qrName ?? null,
      note: input.note ?? null,
      createdAt: new Date(),
      confirmedAt: null,
    };
    this.paymentReports.set(report.id, report);
  }

  async confirmPaymentReports(studentId: string, kind: "hall" | "trainer"): Promise<void> {
    const now = new Date();
    for (const [pid, r] of Array.from(this.paymentReports.entries())) {
      if (r.userId === studentId && r.kind === kind && r.confirmedAt == null) {
        this.paymentReports.set(pid, { ...r, confirmedAt: now });
      }
    }
  }

  async getLatestPaymentReports(userId: string): Promise<PaymentReport[]> {
    const all = Array.from(this.paymentReports.values())
      .filter((r) => r.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const latestByKey = new Map<string, PaymentReport>();
    for (const r of all) {
      const key = r.kind === "hall" ? `hall:${r.qrName ?? ""}` : "trainer";
      if (!latestByKey.has(key)) latestByKey.set(key, r);
    }
    return Array.from(latestByKey.values()).map((r) => ({
      ...r,
      trainerConfirmed: r.confirmedAt != null,
    }));
  }

  async getTrainerPayments(studentId: string): Promise<TrainerPaymentWithUsage[]> {
    return Array.from(this.trainerPayments.values())
      .filter(p => p.studentId === studentId)
      .sort((a, b) => b.startDate.localeCompare(a.startDate))
      .map(p => this.withUsage(p));
  }

  async addTrainerPayment(
    studentId: string,
    input: TrainerPaymentInput,
    createdBy: string,
    price?: TrainerPaymentPrice,
  ): Promise<TrainerPaymentWithUsage & { settledDebts: number }> {
    const user = this.users.get(studentId);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role !== "student" && !(user.role === "parent" && user.isAlsoStudent)) {
      throw new Error("Подписки доступны только ученикам");
    }

    const id = randomUUID();
    const payment: TrainerPayment = {
      id,
      studentId,
      type: input.type,
      totalSessions: input.totalSessions,
      startDate: input.startDate,
      status: "active",
      note: input.note ?? null,
      pricePerSessionRub: price?.pricePerSessionRub ?? 0,
      totalPriceRub: price?.totalPriceRub ?? 0,
      createdBy,
      createdAt: new Date(),
      completedAt: null,
    };
    this.trainerPayments.set(id, payment);
    // По умолчанию сессии нового абонемента гасят неоплаченные посещения.
    const settledDebts =
      input.coverDebts === false ? 0 : await this.settleUnpaidTrainings(studentId, id, payment.totalSessions);
    return { ...(await this.withUsage(payment)), settledDebts };
  }

  async getUnpaidTrainings(studentId: string): Promise<UnpaidTraining[]> {
    const user = this.users.get(studentId);
    if (!user || user.exemptTrainerPayment === true) return [];
    const items: UnpaidTraining[] = [];
    for (const b of Array.from(this.bookings.values())) {
      if (b.studentId !== studentId) continue;
      if (b.status === "cancelled") continue;
      if (b.attendanceStatus !== "attended" && b.attendanceStatus !== "late") continue;
      if (b.consumedTrainerPaymentId) continue;
      if (b.paidOutsideSubscription) continue;
      const slot = this.timeSlots.get(b.timeSlotId);
      if (!slot || slot.isIntroductory) continue;
      items.push({
        bookingId: b.id,
        slotId: slot.id,
        date: slot.date,
        time: slot.time,
        attendanceStatus: b.attendanceStatus,
        attendanceNote: b.attendanceNote ?? null,
      });
    }
    items.sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date)));
    return items;
  }

  /** Списать сессии нового абонемента в счёт неоплаченных посещений (по возрастанию даты). */
  private async settleUnpaidTrainings(studentId: string, paymentId: string, totalSessions: number): Promise<number> {
    const debts = await this.getUnpaidTrainings(studentId);
    if (debts.length === 0) return 0;
    const limit = Math.max(0, Math.floor(totalSessions));
    let settled = 0;
    for (const d of debts) {
      if (settled >= limit) break;
      const b = this.bookings.get(d.bookingId);
      if (!b) continue;
      this.bookings.set(d.bookingId, { ...b, consumedTrainerPaymentId: paymentId });
      settled++;
    }
    const sub = this.trainerPayments.get(paymentId);
    if (sub && sub.status === "active" && this.countUsedSessions(paymentId) >= sub.totalSessions) {
      this.trainerPayments.set(paymentId, { ...sub, status: "completed", completedAt: new Date() });
    }
    return settled;
  }

  async cancelTrainerPayment(id: string): Promise<TrainerPaymentWithUsage> {
    const sub = this.trainerPayments.get(id);
    if (!sub) throw new Error("Subscription not found");
    const updated: TrainerPayment = {
      ...sub,
      status: "cancelled",
      completedAt: new Date(),
    };
    this.trainerPayments.set(id, updated);
    return this.withUsage(updated);
  }

  async deleteTrainerPayment(id: string): Promise<void> {
    const sub = this.trainerPayments.get(id);
    if (!sub) throw new Error("Subscription not found");
    // Clear consumption links from bookings
    for (const [bid, b] of Array.from(this.bookings.entries())) {
      if (b.consumedTrainerPaymentId === id) {
        this.bookings.set(bid, { ...b, consumedTrainerPaymentId: null });
      }
    }
    this.trainerPayments.delete(id);
  }

  async getStudentPaymentStatus(studentId: string, dateStr: string): Promise<StudentPaymentStatus> {
    const student = this.users.get(studentId);
    const cvRestartDate = student?.cvRestartDate ?? null;

    // ЧВ оплачивается на месяц от даты оплаты (paidDate + 1 месяц + дни больничных
    // строго после paidDate). Та же семантика, что и в getNextCvAllowedDate.
    const cvPayments = Array.from(this.membershipPayments.values()).filter(
      (p) =>
        p.studentId === studentId &&
        p.type === "monthly_cv" &&
        !!p.paidDate &&
        (!cvRestartDate || p.paidDate! >= cvRestartDate),
    );

    // Возвращает дату окончания действия ЧВ (включительно) для платежа,
    // если он покрывает dateStr. Иначе — null.
    const cvCoveringEndDate = (payment: MembershipPayment): string | null => {
      // Начало периода: досрочная оплата — после текущего периода,
      // оплата с опозданием — от своей даты.
      const baseDate = cvPeriodStartDate(payment.paidDate!, payment.effectiveStartDate);
      const sickDays = this.collectSickDaysAfter(studentId, baseDate);
      return cvValidUntilForDate(baseDate, dateStr, sickDays.size);
    };

    let membershipKind: "monthly_cv" | "one_time_bv" | null = null;
    let cvPaidDate: string | null = null;
    let cvValidUntil: string | null = null;
    for (const p of cvPayments) {
      const validUntil = cvCoveringEndDate(p);
      if (validUntil) {
        membershipKind = "monthly_cv";
        cvPaidDate = p.paidDate!;
        cvValidUntil = validUntil;
        break;
      }
    }

    if (membershipKind === null) {
      // Разовая оплата БВ — действует только в свою дату.
      for (const p of Array.from(this.membershipPayments.values())) {
        if (p.studentId !== studentId) continue;
        if (p.type === "one_time_bv" && p.date === dateStr) {
          membershipKind = "one_time_bv";
          cvPaidDate = p.date;
          cvValidUntil = p.date;
          break;
        }
      }
    }

    const exemptMembership = student?.exemptMembership === true;
    const exemptTrainerPayment = student?.exemptTrainerPayment === true;
    let sub = exemptTrainerPayment ? null : this.findActiveTrainerSubscriptionFor(studentId, dateStr);
    if (!sub && !exemptTrainerPayment) {
      sub = this.findConsumedTrainerPaymentForDate(studentId, dateStr);
    }

    const todayStr = moscowDateString();
    let hasMembershipToday = exemptMembership;
    if (!hasMembershipToday) {
      for (const p of cvPayments) {
        const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
        const sickDays = this.collectSickDaysAfter(studentId, baseDate);
        if (cvValidUntilForDate(baseDate, todayStr, sickDays.size)) {
          hasMembershipToday = true;
          break;
        }
      }
      if (!hasMembershipToday) {
        for (const p of Array.from(this.membershipPayments.values())) {
          if (
            p.studentId === studentId &&
            p.type === "one_time_bv" &&
            p.date === todayStr
          ) {
            hasMembershipToday = true;
            break;
          }
        }
      }
    }

    // Просроченный ЧВ блокирует запись сразу, без льготных дней:
    // пока оплата действительна (или ещё не наступил срок) — ученик может записаться.
    const membershipBookingAllowed = hasMembershipToday;

    // Проверяем, есть ли оплата на следующий месяц (после cvValidUntil)
    let nextMonthAlreadyPaid = false;
    if (cvValidUntil) {
      const nextDayStr = addDaysToDateStr(cvValidUntil, 1);
      for (const p of cvPayments) {
        const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
        const sickDays = this.collectSickDaysAfter(studentId, baseDate);
        if (cvValidUntilForDate(baseDate, nextDayStr, sickDays.size)) {
          nextMonthAlreadyPaid = true;
          break;
        }
      }
    }

    return {
      hasMembership: exemptMembership ? true : membershipKind !== null,
      membershipKind,
      cvPaidDate,
      cvValidUntil,
      hasTrainerPayment: exemptTrainerPayment ? true : sub !== null,
      activeTrainerPayment: sub ? this.withUsage(sub) : null,
      membershipBookingAllowed,
      nextMonthAlreadyPaid,
    };
  }

  // Batch: get payment status for multiple students (in-memory)
  async getBatchPaymentStatuses(studentIds: string[], dateStr: string): Promise<Map<string, { hasMembership: boolean; hasTrainerPayment: boolean }>> {
    const result = new Map<string, { hasMembership: boolean; hasTrainerPayment: boolean }>();

    const cvByStudent = new Map<string, MembershipPayment[]>();
    const bvByStudent = new Map<string, MembershipPayment[]>();
    const subsByStudent = new Map<string, TrainerPayment[]>();

    for (const payment of Array.from(this.membershipPayments.values())) {
      if (!studentIds.includes(payment.studentId)) continue;
      if (payment.type === "monthly_cv") {
        if (!cvByStudent.has(payment.studentId)) cvByStudent.set(payment.studentId, []);
        cvByStudent.get(payment.studentId)!.push(payment);
      } else if (payment.type === "one_time_bv" && payment.date === dateStr) {
        if (!bvByStudent.has(payment.studentId)) bvByStudent.set(payment.studentId, []);
        bvByStudent.get(payment.studentId)!.push(payment);
      }
    }

    for (const sub of Array.from(this.trainerPayments.values())) {
      if (!studentIds.includes(sub.studentId)) continue;
      if (!subsByStudent.has(sub.studentId)) subsByStudent.set(sub.studentId, []);
      subsByStudent.get(sub.studentId)!.push(sub);
    }

    for (const studentId of studentIds) {
      const student = this.users.get(studentId);
      if (!student) continue;

      const cvPayments = (cvByStudent.get(studentId) ?? [])
        .filter(p => p.paidDate && (!student.cvRestartDate || p.paidDate >= student.cvRestartDate));

      let hasMembership = student.exemptMembership === true;
      if (!hasMembership) {
        if ((bvByStudent.get(studentId) ?? []).length > 0) {
          hasMembership = true;
        } else {
          for (const p of cvPayments) {
            const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
            if (cvValidUntilForDate(baseDate, dateStr, 0)) {
              hasMembership = true;
              break;
            }
          }
        }
      }

      let hasTrainerPayment = student.exemptTrainerPayment === true;
      if (!hasTrainerPayment) {
        const subs = subsByStudent.get(studentId) ?? [];
        for (const sub of subs) {
          if (sub.status === "active" || sub.status === "completed") {
            hasTrainerPayment = true;
            break;
          }
        }
      }

      result.set(studentId, { hasMembership, hasTrainerPayment });
    }

    return result;
  }

  // Batch: fetch consents for multiple users (in-memory)
  async getConsentsByUsers(userIds: string[]): Promise<{ userId: string; documentId: string }[]> {
    return Array.from(this.consents.values())
      .filter((c: UserConsent) => userIds.includes(c.userId))
      .map((c: UserConsent) => ({ userId: c.userId, documentId: c.documentId }));
  }

  // Batch: fetch parent-child links for multiple parents (in-memory)
  async getParentChildLinksForParents(parentIds: string[]): Promise<{ parentId: string; childId: string }[]> {
    return Array.from(this.parentChildren.values())
      .filter(l => parentIds.includes(l.parentId))
      .map(l => ({ parentId: l.parentId, childId: l.childId }));
  }

  async getNotificationsByUser(userId: string, limit: number = 50): Promise<Notification[]> {
    return Array.from(this.notifications.values())
      .filter(n => n.userId === userId)
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
      .slice(0, limit);
  }

  async getNotification(id: string): Promise<Notification | undefined> {
    return this.notifications.get(id);
  }

  async createNotification(insertNotification: InsertNotification): Promise<Notification> {
    const id = randomUUID();
    const notification: Notification = {
      ...insertNotification,
      id,
      isRead: false,
      relatedBookingId: insertNotification.relatedBookingId ?? null,
      relatedUserId: insertNotification.relatedUserId ?? null,
      createdAt: new Date()
    };
    this.notifications.set(id, notification);
    return notification;
  }

  async wasReminderSentRecently(
    userId: string,
    type: string,
    title: string,
    relatedBookingId: string | null,
    withinMinutes: number,
    message?: string,
  ): Promise<boolean> {
    const cutoff = Date.now() - withinMinutes * 60_000;
    return Array.from(this.notifications.values()).some(
      (n) =>
        n.userId === userId &&
        n.type === type &&
        n.title === title &&
        (relatedBookingId == null || n.relatedBookingId === relatedBookingId) &&
        n.createdAt &&
        new Date(n.createdAt).getTime() >= cutoff,
    );
  }

  async markNotificationAsRead(id: string): Promise<Notification> {
    const notification = this.notifications.get(id);
    if (!notification) throw new Error("Notification not found");
    
    const readNotification = { ...notification, isRead: true };
    this.notifications.set(id, readNotification);
    return readNotification;
  }

  async markAllNotificationsAsRead(userId: string): Promise<number> {
    let count = 0;
    for (const [id, notif] of Array.from(this.notifications.entries())) {
      if (notif.userId === userId && !notif.isRead) {
        this.notifications.set(id, { ...notif, isRead: true });
        count++;
      }
    }
    return count;
  }

  async markBookingNotificationsAsRead(bookingId: string): Promise<number> {
    let count = 0;
    for (const [id, notif] of Array.from(this.notifications.entries())) {
      if (notif.relatedBookingId === bookingId && !notif.isRead) {
        this.notifications.set(id, { ...notif, isRead: true });
        count++;
      }
    }
    return count;
  }

  async markNewStudentNotificationsAsRead(trainerId: string, studentId: string): Promise<number> {
    let count = 0;
    for (const [id, notif] of Array.from(this.notifications.entries())) {
      if (
        notif.userId === trainerId &&
        (notif as any).type === "new_student" &&
        (notif as any).relatedUserId === studentId &&
        !notif.isRead
      ) {
        this.notifications.set(id, { ...notif, isRead: true });
        count++;
      }
    }
    return count;
  }

  async deleteReadNotifications(userId: string): Promise<number> {
    let count = 0;
    for (const [id, notif] of Array.from(this.notifications.entries())) {
      if (notif.userId === userId && notif.isRead) {
        this.notifications.delete(id);
        count++;
      }
    }
    return count;
  }

  async deleteReadNotificationsOlderThan(cutoff: Date): Promise<number> {
    let count = 0;
    const reminderTypes = new Set([
      "training_reminder",
      "trainer_training_reminder",
      "cv_expiry_reminder",
      "trainer_subscription_reminder",
      "birthday_reminder",
    ]);
    for (const [id, notif] of Array.from(this.notifications.entries())) {
      if (notif.isRead && notif.createdAt && notif.createdAt < cutoff && reminderTypes.has(notif.type)) {
        this.notifications.delete(id);
        count++;
      }
    }
    return count;
  }

  async getStudentsList(includeInactive = false): Promise<User[]> {
    return Array.from(this.users.values()).filter(
      (user) =>
        (user.role === "student" || (user.role === "parent" && user.isAlsoStudent)) &&
        (includeInactive || user.isActive !== false),
    );
  }

  async setUserActiveStatus(id: string, isActive: boolean, resetCv = false): Promise<User> {
    const user = this.users.get(id);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role === "trainer") throw new Error("Нельзя изменить статус тренера");
    const today = localDateStr(new Date());
    const updated: User = {
      ...user,
      isActive,
      cvRestartDate: resetCv && isActive ? today : user.cvRestartDate,
    };
    this.users.set(id, updated);
    return updated;
  }

  async approveStudent(id: string): Promise<User> {
    const user = this.users.get(id);
    if (!user) throw new Error("Пользователь не найден");
    const updated: User = { ...user, isPendingApproval: false };
    this.users.set(id, updated);
    return updated;
  }

  async markWelcomeShown(userId: string): Promise<User> {
    const user = this.users.get(userId);
    if (!user) throw new Error("Пользователь не найден");
    const updated: User = { ...user, welcomeShown: true };
    this.users.set(userId, updated);
    return updated;
  }

  async getTrainer(): Promise<User | undefined> {
    return Array.from(this.users.values()).find(user => user.role === "trainer");
  }

  async getScheduleForDate(date: string): Promise<DaySchedule> {
    // Часы шаблона досоздаются всегда: часть слотов могла появиться только из
    // постоянных записей, и остальные часы дня иначе не создаются.
    this.generateTimeSlotsForDate(date);
    this.repairScheduleIntegrity(date);
    const timeSlots = await this.getTimeSlotsByDate(date);
    return {
      date,
      timeSlots: timeSlots.sort((a, b) => a.time.localeCompare(b.time))
    };
  }

  async getScheduleForWeek(startDate: string): Promise<DaySchedule[]> {
    const schedules: DaySchedule[] = [];
    const start = new Date(startDate);
    
    for (let i = 0; i < 7; i++) {
      const currentDate = new Date(start);
      currentDate.setDate(start.getDate() + i);
      const dateStr = currentDate.toISOString().split('T')[0];
      
      const schedule = await this.getScheduleForDate(dateStr);
      schedules.push(schedule);
    }
    
    return schedules;
  }

  async getScheduleForMonth(year: number, month: number): Promise<DaySchedule[]> {
    const schedules: DaySchedule[] = [];
    const daysInMonth = new Date(year, month, 0).getDate();
    
    for (let day = 1; day <= daysInMonth; day++) {
      const date = new Date(year, month - 1, day);
      const dateStr = localDateStr(date);
      
      const schedule = await this.getScheduleForDate(dateStr);
      schedules.push(schedule);
    }
    
    return schedules;
  }

  async getScheduleSummaryForMonth(year: number, month: number): Promise<DaySchedule[]> {
    return this.getScheduleForMonth(year, month);
  }

  // ----- Recurring bookings -----
  private findSlotsAtHour(date: string, hour: number): TimeSlot[] {
    return Array.from(this.timeSlots.values()).filter(
      s => s.date === date && slotHourFromTime(s.time) === hour,
    );
  }

  private dedupeTimeSlotsForDate(date: string): void {
    const slotsForDay = Array.from(this.timeSlots.values()).filter(s => s.date === date);
    const byHour = new Map<number, TimeSlot[]>();
    for (const slot of slotsForDay) {
      const hour = slotHourFromTime(slot.time);
      const list = byHour.get(hour) ?? [];
      list.push(slot);
      byHour.set(hour, list);
    }

    for (const group of Array.from(byHour.values())) {
      if (group.length <= 1) continue;

      const scored = group.map((slot: TimeSlot) => {
        const slotBookings = Array.from(this.bookings.values()).filter(b => b.timeSlotId === slot.id);
        const confirmed = slotBookings.filter(b => b.status === "confirmed").length;
        const active = slotBookings.filter(b => b.status !== "cancelled").length;
        return { slot, confirmed, active };
      });

      scored.sort((a: { confirmed: number; active: number; slot: TimeSlot }, b: { confirmed: number; active: number; slot: TimeSlot }) => {
        if (b.confirmed !== a.confirmed) return b.confirmed - a.confirmed;
        if (b.active !== a.active) return b.active - a.active;
        if (a.slot.isBlocked !== b.slot.isBlocked) return a.slot.isBlocked ? 1 : -1;
        const aCreated = a.slot.createdAt?.getTime() ?? 0;
        const bCreated = b.slot.createdAt?.getTime() ?? 0;
        return aCreated - bCreated;
      });

      const keeper = scored[0].slot;
      for (const { slot: dup } of scored.slice(1)) {
        this.mergeDuplicateSlotInto(keeper.id, dup.id);
      }
    }
  }

  private mergeDuplicateSlotInto(keeperId: string, dupId: string): void {
    const keeper = this.timeSlots.get(keeperId);
    if (!keeper) return;

    for (const [bid, b] of Array.from(this.bookings.entries())) {
      if (b.timeSlotId !== dupId || b.status === "cancelled") continue;
      const onKeeper = Array.from(this.bookings.values()).find(
        (existing) =>
          existing.studentId === b.studentId &&
          existing.timeSlotId === keeperId &&
          existing.status !== "cancelled",
      );
      if (onKeeper) {
        if (b.consumedTrainerPaymentId) {
          this.refundTrainerSession(b.consumedTrainerPaymentId);
        }
        this.bookings.set(bid, {
          ...b,
          status: "cancelled",
          cancelledAt: new Date(),
          consumedTrainerPaymentId: null,
        });
        continue;
      }
      this.bookings.set(bid, { ...b, timeSlotId: keeperId });
    }

    const dupBookingIds = Array.from(this.bookings.entries())
      .filter(([, b]) => b.timeSlotId === dupId)
      .map(([id]) => id);
    for (const bid of dupBookingIds) {
      for (const [nid, n] of Array.from(this.notifications.entries())) {
        if (n.relatedBookingId === bid) {
          this.notifications.set(nid, { ...n, relatedBookingId: null });
        }
      }
      this.bookings.delete(bid);
    }

    const dup = this.timeSlots.get(dupId);
    if (dup) {
      const confirmedOnKeeper = Array.from(this.bookings.values()).filter(
        b => b.timeSlotId === keeperId && b.status === "confirmed",
      ).length;
      this.timeSlots.set(keeperId, {
        ...keeper,
        maxCapacity: Math.max(keeper.maxCapacity, dup.maxCapacity, confirmedOnKeeper),
        isManualCapacity: keeper.isManualCapacity || dup.isManualCapacity,
      });
    }

    this.timeSlots.delete(dupId);
  }

  private findSlot(date: string, hour: number): TimeSlot | undefined {
    const slots = this.findSlotsAtHour(date, hour);
    return slots[0];
  }

  private ensureSlot(date: string, hour: number): TimeSlot {
    let slots = this.findSlotsAtHour(date, hour);
    if (slots.length > 1) {
      this.dedupeTimeSlotsForDate(date);
      slots = this.findSlotsAtHour(date, hour);
    }
    let slot = slots[0];
    if (!slot) {
      const id = randomUUID();
      const isHoliday = Array.from(this.holidays.values()).some(h => h.date === date);
      const working = isWorkingHour(this.settings.weeklyTemplate, date, hour);
      let blockReason: string | null = null;
      if (isHoliday) blockReason = "holiday";
      else if (!working) blockReason = "template";
      slot = {
        id,
        date,
        time: `${String(hour).padStart(2, "0")}:00`,
        maxCapacity: resolveCapacity(this.settings.weeklyTemplate, this.settings.defaultCapacity, date),
        isManualCapacity: false,
        isBlocked: blockReason !== null,
        blockReason,
        blockNote: null,
        isIntroductory: false,
        createdAt: new Date(),
      };
      this.timeSlots.set(id, slot);
    }
    return slot;
  }

  async getRecurringBookingsByStudent(studentId: string): Promise<RecurringBooking[]> {
    return Array.from(this.recurringBookings.values())
      .filter(r => r.studentId === studentId)
      .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  }

  async getRecurringBookingsForIdentity(studentId: string): Promise<RecurringBooking[]> {
    const student = await this.getUser(studentId);
    if (!student) return [];
    const identity = studentIdentityKey(student);
    const rules = Array.from(this.recurringBookings.values());
    const matches: RecurringBooking[] = [];
    for (const rule of rules) {
      const user = await this.getUser(rule.studentId);
      if (user && studentIdentityKey(user) === identity) matches.push(rule);
    }
    return matches.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  }

  async getRecurringBooking(id: string): Promise<RecurringBooking | undefined> {
    return this.recurringBookings.get(id);
  }

  async createRecurringBooking(rule: InsertRecurringBooking): Promise<RecurringBooking> {
    const id = randomUUID();
    const r: RecurringBooking = {
      id,
      studentId: rule.studentId,
      weekdays: rule.weekdays,
      hour: rule.hour,
      startDate: rule.startDate,
      endDate: rule.endDate ?? null,
      createdBy: rule.createdBy,
      createdAt: new Date(),
    };
    this.recurringBookings.set(id, r);
    return r;
  }

  async deleteRecurringBooking(id: string): Promise<{ cancelledCount: number }> {
    const rule = this.recurringBookings.get(id);
    if (!rule) throw new Error("Recurring booking not found");
    const today = localDateStr(new Date());
    let cancelled = 0;
    for (const [bid, booking] of Array.from(this.bookings.entries())) {
      if (booking.recurringBookingId !== id) continue;
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (booking.status !== "cancelled" && slot && slot.date >= today) {
        await this.cancelBooking(bid);
        cancelled++;
      }
    }
    for (const [bid, booking] of Array.from(this.bookings.entries())) {
      if (booking.recurringBookingId === id) {
        this.bookings.set(bid, { ...booking, recurringBookingId: null });
      }
    }
    this.recurringBookings.delete(id);
    for (const key of Array.from(this.recurringBookingExceptions)) {
      if (key.startsWith(`${id}:`)) this.recurringBookingExceptions.delete(key);
    }
    return { cancelledCount: cancelled };
  }

  async getRecurringBookingExceptions(recurringBookingId: string): Promise<string[]> {
    const prefix = `${recurringBookingId}:`;
    return Array.from(this.recurringBookingExceptions)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .sort();
  }

  async addRecurringBookingException(recurringBookingId: string, date: string): Promise<void> {
    this.recurringBookingExceptions.add(`${recurringBookingId}:${date}`);
  }

  async removeRecurringBookingException(recurringBookingId: string, date: string): Promise<void> {
    this.recurringBookingExceptions.delete(`${recurringBookingId}:${date}`);
  }

  private recurringMembershipCache = new Map<string, Map<string, boolean>>();

  private async studentHasMembershipForDate(studentId: string, dateStr: string): Promise<boolean> {
    let byStudent = this.recurringMembershipCache.get(studentId);
    if (!byStudent) {
      byStudent = new Map();
      this.recurringMembershipCache.set(studentId, byStudent);
    }
    if (byStudent.has(dateStr)) return byStudent.get(dateStr)!;
    const status = await this.getStudentPaymentStatus(studentId, dateStr);
    byStudent.set(dateStr, status.hasMembership);
    return status.hasMembership;
  }

  private async releaseRecurringBookingForMissingMembership(bookingId: string): Promise<void> {
    const booking = this.bookings.get(bookingId);
    if (!booking || booking.status !== "confirmed" || !booking.recurringBookingId) return;
    if (booking.consumedTrainerPaymentId) {
      this.refundTrainerSession(booking.consumedTrainerPaymentId);
    }
    this.bookings.set(bookingId, {
      ...booking,
      status: "cancelled",
      cancelledAt: new Date(),
      consumedTrainerPaymentId: null,
    });
  }

  private async cancelRecurringBookingsWithoutMembership(untilDate: string): Promise<void> {
    const today = localDateStr(new Date());
    for (const booking of Array.from(this.bookings.values())) {
      if (!booking.recurringBookingId || booking.status !== "confirmed") continue;
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (!slot) continue;
      const dateStr = slot.date;
      if (dateStr < today || dateStr > untilDate) continue;
      if (!(await this.studentHasMembershipForDate(booking.studentId, dateStr))) {
        await this.releaseRecurringBookingForMissingMembership(booking.id);
      }
    }
  }

  private studentHasActiveBookingAtHour(studentId: string, dateStr: string, hour: number): boolean {
    const student = this.users.get(studentId);
    if (!student) return false;
    const identity = studentIdentityKey(student);
    for (const slot of Array.from(this.timeSlots.values())) {
      if (slot.date !== dateStr || slotHourFromTime(slot.time) !== hour) continue;
      for (const booking of Array.from(this.bookings.values())) {
        if (booking.timeSlotId !== slot.id || booking.status === "cancelled") continue;
        const user = this.users.get(booking.studentId);
        if (user && studentIdentityKey(user) === identity) return true;
      }
    }
    return false;
  }

  private bookingKeepPriority(b: Booking): number {
    if (b.recurringBookingId) return 0;
    if (b.status === "confirmed") return 1;
    return 2;
  }

  private cancelDuplicateBooking(duplicate: Booking): void {
    if (duplicate.consumedTrainerPaymentId) {
      this.refundTrainerSession(duplicate.consumedTrainerPaymentId);
    }
    this.bookings.set(duplicate.id, {
      ...duplicate,
      status: "cancelled",
      cancelledAt: new Date(),
      consumedTrainerPaymentId: null,
    });
  }

  private dedupeDuplicateStudentSlotBookings(): void {
    const groups = new Map<string, Booking[]>();
    for (const booking of Array.from(this.bookings.values())) {
      if (booking.status === "cancelled") continue;
      const key = `${booking.studentId}:${booking.timeSlotId}`;
      const list = groups.get(key) ?? [];
      list.push(booking);
      groups.set(key, list);
    }
    for (const list of Array.from(groups.values())) {
      if (list.length <= 1) continue;
      list.sort(
        (a, b) =>
          this.bookingKeepPriority(a) - this.bookingKeepPriority(b) ||
          (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
          a.id.localeCompare(b.id),
      );
      for (const duplicate of list.slice(1)) {
        this.cancelDuplicateBooking(duplicate);
      }
    }
  }

  private dedupeDuplicateStudentHourBookings(date: string): void {
    const groups = new Map<string, Booking[]>();
    for (const booking of Array.from(this.bookings.values())) {
      if (booking.status === "cancelled") continue;
      const slot = this.timeSlots.get(booking.timeSlotId);
      if (!slot || slot.date !== date) continue;
      const user = this.users.get(booking.studentId);
      if (!user) continue;
      const hour = slotHourFromTime(slot.time);
      const key = `${studentIdentityKey(user)}:${date}:${hour}`;
      const list = groups.get(key) ?? [];
      list.push(booking);
      groups.set(key, list);
    }
    for (const list of Array.from(groups.values())) {
      if (list.length <= 1) continue;
      list.sort(
        (a, b) =>
          this.bookingKeepPriority(a) - this.bookingKeepPriority(b) ||
          (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
          a.id.localeCompare(b.id),
      );
      for (const duplicate of list.slice(1)) {
        this.cancelDuplicateBooking(duplicate);
      }
    }
  }

  private repairScheduleIntegrity(date: string): void {
    this.dedupeTimeSlotsForDate(date);
    this.dedupeDuplicateStudentHourBookings(date);
    this.dedupeDuplicateStudentSlotBookings();
  }

  async materializeRecurringBookings(
    untilDate: string,
  ): Promise<{ created: number; skipped: number; conflicts: RecurringIndividualConflictNotice[] }> {
    this.recurringMembershipCache.clear();
    this.dedupeDuplicateStudentSlotBookings();
    let created = 0;
    let skipped = 0;
    const conflicts: RecurringIndividualConflictNotice[] = [];
    const today = localDateStr(new Date());
    const rules = Array.from(this.recurringBookings.values());
    for (const rule of rules) {
      const ruleStudent = this.users.get(rule.studentId);
      const start = rule.startDate > today ? rule.startDate : today;
      const end = rule.endDate && rule.endDate < untilDate ? rule.endDate : untilDate;
      if (start > end) continue;
      const dates = eachDateInRange(start, end);
      for (const d of dates) {
        const wd = isoWeekday(d);
        if (!rule.weekdays.includes(wd)) continue;
        const dateStr = localDateStr(d);
        if (this.recurringBookingExceptions.has(`${rule.id}:${dateStr}`)) {
          skipped++;
          continue;
        }
        // Пропускаем даты, когда ученик на больничном
        if (ruleStudent?.sickUntil && dateStr <= ruleStudent.sickUntil) {
          skipped++;
          continue;
        }
        this.dedupeTimeSlotsForDate(dateStr);
        this.generateTimeSlotsForDate(dateStr);
        if (!isWorkingHour(this.settings.weeklyTemplate, dateStr, rule.hour)) {
          skipped++;
          continue;
        }
        const slot = this.ensureSlot(dateStr, rule.hour);
        if (slot.isBlocked) { skipped++; continue; }
        // Already has active booking for this rule on this slot?
        const anyForRule = Array.from(this.bookings.values()).find(
          (b) =>
            b.recurringBookingId === rule.id &&
            b.timeSlotId === slot.id &&
            b.status !== "cancelled",
        );
        if (anyForRule) continue;
        if (this.studentHasActiveBookingAtHour(rule.studentId, dateStr, rule.hour)) {
          skipped++;
          continue;
        }
        // Slot full?
        const confirmed = Array.from(this.bookings.values()).filter(b =>
          b.timeSlotId === slot.id && b.status === "confirmed"
        );
        if (confirmed.length >= slot.maxCapacity) { skipped++; continue; }
        const dupActive = Array.from(this.bookings.values()).find(
          (b) =>
            b.studentId === rule.studentId &&
            b.timeSlotId === slot.id &&
            b.status !== "cancelled",
        );
        if (dupActive) {
          skipped++;
          continue;
        }
        // В слоте уже индивидуальная тренировка — постоянную не подсаживаем,
        // иначе наложение уйдёт в расписание молча.
        const individualConflict = this.individualConflictFor(slot.id, rule.studentId);
        if (individualConflict) {
          skipped++;
          conflicts.push({
            recurringBookingId: rule.id,
            studentId: rule.studentId,
            studentName: ruleStudent ? slotParticipantName(ruleStudent) : "Ученик",
            date: dateStr,
            hour: rule.hour,
            blockingName: individualConflict.blockingName,
          });
          continue;
        }
        const bid = randomUUID();
        this.bookings.set(bid, {
          id: bid,
          studentId: rule.studentId,
          timeSlotId: slot.id,
          status: "confirmed",
          bookedBy: rule.createdBy,
          notes: "Постоянная запись",
          recurringBookingId: rule.id,
          attendanceStatus: null,
          attendanceNote: null,
          attendanceMarkedAt: null,
          consumedTrainerPaymentId: null,
          cancelSource: null,
          paidOutsideSubscription: false,
          createdAt: new Date(),
          confirmedAt: new Date(),
          cancelledAt: null,
        });
        created++;
      }
    }
    this.dedupeDuplicateStudentSlotBookings();
    return { created, skipped, conflicts };
  }

  // ----- Slot blocking -----
  async blockSlot(
    timeSlotId: string,
    blocked: boolean,
    blockNote?: string | null,
  ): Promise<{ slot: TimeSlot; cancelledBookings: Booking[]; restoredBookings: Booking[] }> {
    const slot = this.timeSlots.get(timeSlotId);
    if (!slot) throw new Error("Временной слот не найден");
    const updated: TimeSlot = {
      ...slot,
      isBlocked: blocked,
      blockReason: blocked ? "manual" : null,
      blockNote: blocked ? (blockNote ?? null) : null,
    };
    this.timeSlots.set(timeSlotId, updated);
    const cancelled: Booking[] = [];
    if (blocked) {
      for (const [bid, b] of Array.from(this.bookings.entries())) {
        if (b.timeSlotId === timeSlotId && b.status !== "cancelled") {
          const c = {
            ...b,
            status: "cancelled" as const,
            cancelledAt: new Date(),
            cancelSource: BOOKING_CANCEL_SOURCE_BLOCK,
          };
          this.bookings.set(bid, c);
          cancelled.push(c);
        }
      }
      return { slot: updated, cancelledBookings: cancelled, restoredBookings: [] };
    }
    // Блокировку сняли — возвращаем то, что отменила именно она.
    return {
      slot: updated,
      cancelledBookings: cancelled,
      restoredBookings: this.restoreBlockCancelledBookings(timeSlotId),
    };
  }

  /**
   * Возвращает записи, отменённые блокировкой расписания (cancel_source = "block").
   * Ручные отмены ученика/тренера не трогаются.
   */
  private restoreBlockCancelledBookings(timeSlotId: string): Booking[] {
    const current = this.timeSlots.get(timeSlotId);
    if (!current || current.isBlocked) return [];

    const dateStr = slotDateStr(current.date);
    const hour = parseInt(String(current.time).slice(0, 2), 10);
    const slotStartMs = new Date(`${dateStr}T${String(hour).padStart(2, "0")}:00:00+03:00`).getTime();
    if (Number.isNaN(slotStartMs) || slotStartMs <= Date.now()) return [];

    const candidates = Array.from(this.bookings.values())
      .filter(
        (b) =>
          b.timeSlotId === timeSlotId &&
          b.status === "cancelled" &&
          b.cancelSource === BOOKING_CANCEL_SOURCE_BLOCK,
      )
      .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));

    const restored: Booking[] = [];
    for (const b of candidates) {
      const student = this.users.get(b.studentId);
      if (!student) continue;
      if (student.sickUntil && dateStr <= student.sickUntil) continue;
      // То же правило, что при записи: не больше одной тренировки в день.
      if (this.studentHasActiveBookingOnDate(b.studentId, dateStr)) continue;
      const confirmed = Array.from(this.bookings.values()).filter(
        (x) => x.timeSlotId === timeSlotId && x.status === "confirmed",
      );
      if (confirmed.length >= (current.maxCapacity ?? 1)) continue;
      if (this.individualConflictFor(timeSlotId, b.studentId, b.id)) continue;

      const r: Booking = {
        ...b,
        status: b.confirmedAt ? "confirmed" : "pending",
        cancelledAt: null,
        cancelSource: null,
      };
      this.bookings.set(b.id, r);
      restored.push(r);
    }
    return restored;
  }

  /** Есть ли у ученика активная запись на указанный день. */
  private studentHasActiveBookingOnDate(studentId: string, dateStr: string): boolean {
    for (const b of Array.from(this.bookings.values())) {
      if (b.studentId !== studentId || b.status === "cancelled") continue;
      const slot = this.timeSlots.get(b.timeSlotId);
      if (slot && slotDateStr(slot.date) === dateStr) return true;
    }
    return false;
  }

  // Cancel any non-cancelled bookings on the given slot, returning the cancelled list.
  private cancelBookingsOnSlot(
    timeSlotId: string,
    cancelSource: string = BOOKING_CANCEL_SOURCE_BLOCK,
  ): Booking[] {
    const cancelled: Booking[] = [];
    for (const [bid, b] of Array.from(this.bookings.entries())) {
      if (b.timeSlotId === timeSlotId && b.status !== "cancelled") {
        const c = { ...b, status: "cancelled" as const, cancelledAt: new Date(), cancelSource };
        this.bookings.set(bid, c);
        cancelled.push(c);
      }
    }
    return cancelled;
  }

  private removeOutOfRangeSlot(slot: TimeSlot): Booking[] {
    if (slot.blockReason === "manual") return [];

    const hasActive = Array.from(this.bookings.values()).some(
      b => b.timeSlotId === slot.id && b.status !== "cancelled"
    );
    if (hasActive) {
      if (slot.isBlocked) return [];
      // Отмена из-за рабочих часов, а не из-за отпуска: не восстанавливать автоматически.
      const cancelled = this.cancelBookingsOnSlot(slot.id, "template");
      this.timeSlots.set(slot.id, { ...slot, isBlocked: true, blockReason: "template" });
      return cancelled;
    }

    const slotBookingIds: string[] = [];
    for (const [bid, b] of Array.from(this.bookings.entries())) {
      if (b.timeSlotId === slot.id) {
        slotBookingIds.push(bid);
        this.bookings.delete(bid);
      }
    }
    for (const [nid, n] of Array.from(this.notifications.entries())) {
      if (n.relatedBookingId && slotBookingIds.includes(n.relatedBookingId)) {
        this.notifications.set(nid, { ...n, relatedBookingId: null });
      }
    }
    this.timeSlots.delete(slot.id);
    return [];
  }

  async blockDate(
    date: string,
    blocked: boolean,
    blockNote?: string | null,
  ): Promise<{ slots: TimeSlot[]; cancelledBookings: Booking[]; restoredBookings: Booking[] }> {
    // Make sure all hours within current settings exist for this date
    for (let h = this.settings.dayStartHour; h < this.settings.dayEndHour; h++) {
      this.ensureSlot(date, h);
    }

    const slots = Array.from(this.timeSlots.values()).filter(s => s.date === date);
    const updatedSlots: TimeSlot[] = [];
    const cancelled: Booking[] = [];
    const restored: Booking[] = [];
    for (const s of slots) {
      const r = await this.blockSlot(s.id, blocked, blockNote);
      updatedSlots.push(r.slot);
      cancelled.push(...r.cancelledBookings);
      restored.push(...r.restoredBookings);
    }
    return { slots: updatedSlots, cancelledBookings: cancelled, restoredBookings: restored };
  }

  async blockDateRange(
    startDate: string,
    endDate: string,
    blocked: boolean,
    blockNote?: string | null,
  ): Promise<{ slots: TimeSlot[]; cancelledBookings: Booking[]; restoredBookings: Booking[] }> {
    const dates = eachDateInRange(startDate, endDate).map(localDateStr);
    const allSlots: TimeSlot[] = [];
    const allCancelled: Booking[] = [];
    const allRestored: Booking[] = [];
    for (const d of dates) {
      const r = await this.blockDate(d, blocked, blockNote);
      allSlots.push(...r.slots);
      allCancelled.push(...r.cancelledBookings);
      allRestored.push(...r.restoredBookings);
    }
    if (blocked) {
      const id = randomUUID();
      this.blockedPeriods.set(id, {
        id,
        startDate,
        endDate,
        createdAt: new Date(),
      });
    } else {
      for (const [id, p] of Array.from(this.blockedPeriods.entries())) {
        if (p.startDate === startDate && p.endDate === endDate) {
          this.blockedPeriods.delete(id);
        }
      }
    }
    return {
      slots: allSlots,
      cancelledBookings: allCancelled,
      restoredBookings: allRestored,
    };
  }

  async getBlockedPeriods(): Promise<BlockedPeriod[]> {
    const today = localDateStr(new Date());
    return Array.from(this.blockedPeriods.values())
      .filter((p) => p.endDate >= today)
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
      .map((p) => {
        const days = eachDateInRange(p.startDate, p.endDate).length;
        return { id: p.id, startDate: p.startDate, endDate: p.endDate, daysCount: days };
      });
  }

  // ----- Trainer schedule settings -----
  async getTrainerSettings(): Promise<TrainerSettings> {
    return {
      ...this.settings,
      weeklyTemplate: { ...this.settings.weeklyTemplate },
      pricingTiers: this.settings.pricingTiers.map((t) => ({ ...t })),
      paymentQrs: this.settings.paymentQrs.map((q) => ({ ...q })),
    };
  }

  async updateTrainerSettings(updates: TrainerSettingsUpdate): Promise<{ settings: TrainerSettings; cancelledCount: number }> {
    const next: TrainerSettings = {
      ...this.settings,
      dayStartHour: updates.dayStartHour ?? this.settings.dayStartHour,
      dayEndHour: updates.dayEndHour ?? this.settings.dayEndHour,
      weeklyTemplate: updates.weeklyTemplate
        ? { ...this.settings.weeklyTemplate, ...updates.weeklyTemplate }
        : this.settings.weeklyTemplate,
      cancelDeadlineHours:
        updates.cancelDeadlineHours ?? this.settings.cancelDeadlineHours,
      bookingDeadlineHours:
        updates.bookingDeadlineHours ?? this.settings.bookingDeadlineHours,
      defaultCapacity:
        updates.defaultCapacity ?? this.settings.defaultCapacity,
      reminderMinutes:
        updates.reminderMinutes !== undefined
          ? updates.reminderMinutes
          : this.settings.reminderMinutes,
      welcomeMessage:
        updates.welcomeMessage !== undefined
          ? updates.welcomeMessage
          : this.settings.welcomeMessage,
      pricingTiers: updates.pricingTiers
        ? updates.pricingTiers.map((t) => ({ ...t }))
        : this.settings.pricingTiers,
      individualTrainingPriceRub:
        updates.individualTrainingPriceRub !== undefined
          ? updates.individualTrainingPriceRub
          : this.settings.individualTrainingPriceRub,
      paymentPhone:
        updates.paymentPhone !== undefined ? updates.paymentPhone : this.settings.paymentPhone,
      paymentQrs: updates.paymentQrs
        ? updates.paymentQrs.map((q) => ({ ...q }))
        : this.settings.paymentQrs,
      updatedAt: new Date(),
    };
    if (next.dayEndHour <= next.dayStartHour) {
      throw new Error("Окончание рабочего дня должно быть позже начала");
    }
    this.settings = next;

    // Re-apply template to all today/future slots, only for slots blocked by 'template' or 'null'.
    // Manual blocks and holiday blocks are preserved.
    const today = localDateStr(new Date());
    const cancelled: Booking[] = [];

    // Identify all dates currently in the system (today or later)
    const futureDates = new Set<string>();
    for (const s of Array.from(this.timeSlots.values())) {
      if (s.date >= today) futureDates.add(s.date);
    }

    for (const date of Array.from(futureDates)) {
      // 1) Drop existing slots that are now outside this day's template window (or all slots on day off)
      const { startHour: dayStart, endHour: dayEnd } = getDaySlotHourBounds(next, date);
      const slotsForDay = Array.from(this.timeSlots.values()).filter(s => s.date === date);
      for (const s of slotsForDay) {
        const hour = parseInt(s.time.slice(0, 2), 10);
        const inRange = hour >= dayStart && hour < dayEnd;
        if (!inRange) {
          cancelled.push(...this.removeOutOfRangeSlot(s));
        }
      }

      // 2) Ensure all hours in the new range exist
      for (let h = dayStart; h < dayEnd; h++) {
        this.ensureSlot(date, h);
      }

      // 3) Re-apply template-derived blocks
      const isHolidayDay = Array.from(this.holidays.values()).some(h => h.date === date);
      const refreshed = Array.from(this.timeSlots.values()).filter(s => s.date === date);
      for (const s of refreshed) {
        if (s.blockReason === "manual" || s.blockReason === "holiday") continue;
        const hour = parseInt(s.time.slice(0, 2), 10);
        const working = !isHolidayDay && isWorkingHour(next.weeklyTemplate, date, hour);
        if (working) {
          if (s.isBlocked) {
            this.timeSlots.set(s.id, { ...s, isBlocked: false, blockReason: null, blockNote: null });
          }
        } else {
          if (!s.isBlocked) {
            const c = this.cancelBookingsOnSlot(s.id);
            cancelled.push(...c);
          }
          this.timeSlots.set(s.id, { ...s, isBlocked: true, blockReason: isHolidayDay ? "holiday" : "template" });
        }
      }

      // 4) Re-apply capacity for slots that aren't manually overridden.
      //    Don't reduce below the number of confirmed bookings — keep the higher value.
      const newCapacity = resolveCapacity(next.weeklyTemplate, next.defaultCapacity, date);
      const finalSlots = Array.from(this.timeSlots.values()).filter(s => s.date === date);
      for (const s of finalSlots) {
        if (s.isManualCapacity) continue;
        const confirmed = Array.from(this.bookings.values()).filter(
          b => b.timeSlotId === s.id && b.status === "confirmed",
        ).length;
        const target = Math.max(newCapacity, confirmed);
        if (s.maxCapacity !== target) {
          this.timeSlots.set(s.id, { ...s, maxCapacity: target });
        }
      }

      this.dedupeTimeSlotsForDate(date);
    }

    return { settings: await this.getTrainerSettings(), cancelledCount: cancelled.length };
  }

  // Per-slot capacity override.
  // capacity = null  => clear override and resolve from template/default.
  // capacity = number => set explicit value, mark slot as manually overridden.
  async updateSlotCapacity(slotId: string, capacity: number | null): Promise<TimeSlot> {
    const slot = this.timeSlots.get(slotId);
    if (!slot) throw new Error("Слот не найден");

    const confirmed = Array.from(this.bookings.values()).filter(
      b => b.timeSlotId === slotId && b.status === "confirmed",
    ).length;

    let nextCapacity: number;
    let manual: boolean;
    if (capacity === null) {
      nextCapacity = resolveCapacity(this.settings.weeklyTemplate, this.settings.defaultCapacity, slot.date);
      manual = false;
    } else {
      nextCapacity = capacity;
      manual = true;
    }

    if (nextCapacity < confirmed) {
      throw new Error(`Нельзя задать ${nextCapacity} мест: уже подтверждено записей — ${confirmed}`);
    }

    const updated: TimeSlot = { ...slot, maxCapacity: nextCapacity, isManualCapacity: manual };
    this.timeSlots.set(slotId, updated);
    return updated;
  }

  // ----- Holidays -----
  async getHolidays(): Promise<Holiday[]> {
    return Array.from(this.holidays.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  async addHoliday(date: string, name?: string | null, createdBy?: string | null): Promise<{ holiday: Holiday; cancelledCount: number }> {
    // Reject duplicates
    const existing = Array.from(this.holidays.values()).find(h => h.date === date);
    if (existing) throw new Error("Этот день уже отмечен как праздничный");

    const id = randomUUID();
    const holiday: Holiday = {
      id,
      date,
      name: name ?? null,
      createdBy: createdBy ?? null,
      createdAt: new Date(),
    };
    this.holidays.set(id, holiday);

    // Block all slots that day with reason 'holiday'
    for (let h = this.settings.dayStartHour; h < this.settings.dayEndHour; h++) {
      this.ensureSlot(date, h);
    }
    const cancelled: Booking[] = [];
    const slots = Array.from(this.timeSlots.values()).filter(s => s.date === date);
    for (const s of slots) {
      if (s.blockReason === "manual") continue; // preserve manual
      if (!s.isBlocked) {
        cancelled.push(...this.cancelBookingsOnSlot(s.id));
      }
      this.timeSlots.set(s.id, { ...s, isBlocked: true, blockReason: "holiday" });
    }
    return { holiday, cancelledCount: cancelled.length };
  }

  async removeHoliday(id: string): Promise<{ restoredBookings: Booking[] }> {
    const h = this.holidays.get(id);
    if (!h) throw new Error("Праздник не найден");
    this.holidays.delete(id);
    // Re-evaluate slots that day: unblock those that are working per template
    const slots = Array.from(this.timeSlots.values()).filter(s => s.date === h.date);
    const restoredBookings: Booking[] = [];
    for (const s of slots) {
      if (s.blockReason !== "holiday") continue;
      const hour = parseInt(s.time.slice(0, 2), 10);
      const working = isWorkingHour(this.settings.weeklyTemplate, h.date, hour);
      if (working) {
        this.timeSlots.set(s.id, { ...s, isBlocked: false, blockReason: null, blockNote: null });
        restoredBookings.push(...this.restoreBlockCancelledBookings(s.id));
      } else {
        this.timeSlots.set(s.id, { ...s, isBlocked: true, blockReason: "template" });
      }
    }
    return { restoredBookings };
  }

  async createBroadcastLog(log: Omit<BroadcastLog, "id" | "sentAt">): Promise<BroadcastLog> {
    const entry: BroadcastLog = {
      id: randomUUID(),
      sentAt: new Date(),
      ...log,
    };
    this.broadcastLogs.set(entry.id, entry);
    return entry;
  }

  async getBroadcastLogs(): Promise<BroadcastLog[]> {
    return Array.from(this.broadcastLogs.values()).sort(
      (a, b) => b.sentAt.getTime() - a.sentAt.getTime()
    );
  }

  async deleteBroadcastLog(id: string): Promise<{ deletedNotifications: number }> {
    const log = this.broadcastLogs.get(id);
    if (!log) throw new Error("Рассылка не найдена");

    const recipientSet = new Set(log.recipientIds);
    let deletedNotifications = 0;

    for (const [notifId, notif] of Array.from(this.notifications.entries())) {
      if (notif.type === "broadcast" && recipientSet.has(notif.userId)) {
        const sentAt = log.sentAt.getTime();
        const createdAt = notif.createdAt ? new Date(notif.createdAt).getTime() : 0;
        if (Math.abs(createdAt - sentAt) < 60_000) {
          this.notifications.delete(notifId);
          deletedNotifications++;
        }
      }
    }

    this.broadcastLogs.delete(id);
    return { deletedNotifications };
  }

  async savePushSubscription(sub: PushSubscriptionData): Promise<void> {
    this.pushSubscriptions.set(sub.endpoint, sub);
  }

  async deletePushSubscription(endpoint: string): Promise<void> {
    this.pushSubscriptions.delete(endpoint);
  }

  async getPushSubscriptionsByUser(userId: string): Promise<PushSubscriptionData[]> {
    return Array.from(this.pushSubscriptions.values()).filter((s) => s.userId === userId);
  }

  async getAllPushSubscriptions(): Promise<PushSubscriptionData[]> {
    return Array.from(this.pushSubscriptions.values());
  }

}

export const storage = new MemStorage();
