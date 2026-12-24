import { sql } from "drizzle-orm";
import { pgTable, text, varchar, timestamp, boolean, integer, time, date, uuid, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { birthDateValidationError } from "./birth-date";
import { pricingTierSchema, type PricingTier } from "./pricing-tiers";

// QR-код для оплаты зала (название + путь/URL картинки)
export const paymentQrSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1, "Укажите название QR-кода"),
  url: z.string().min(1, "Укажите путь или URL QR-кода"),
});
export type PaymentQr = z.infer<typeof paymentQrSchema>;

// Отметка ученика «Я оплатил» (зал / тренировки тренеру) — чтобы не отправлять повторно.
export type PaymentReport = {
  id: string;
  userId: string;
  kind: "hall" | "trainer";
  amountRub: number | null;
  count: number | null;
  qrName: string | null;
  note: string | null;
  createdAt: Date;
  /** Когда тренер подтвердил оплату (записал ЧВ/БВ, создал абонемент или одобрил регистрацию). */
  confirmedAt: Date | null;
  /** Удобный флаг для клиента: true, если отметка «Я оплатил» уже подтверждена тренером. */
  trainerConfirmed?: boolean;
};

// Users table (students and trainer)
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  phone: text("phone").notNull().unique(),
  firstName: text("first_name").notNull(),
  lastName: text("last_name"),
  middleName: text("middle_name"),
  birthDate: text("birth_date"), // YYYY-MM-DD
  trainerNotes: text("trainer_notes"),
  parentFullName: text("parent_full_name"),
  parentPhone: text("parent_phone"),
  motherFullName: text("mother_full_name"),
  motherPhone: text("mother_phone"),
  fatherFullName: text("father_full_name"),
  fatherPhone: text("father_phone"),
  guardianFullName: text("guardian_full_name"),
  guardianPhone: text("guardian_phone"),
  legalRepresentativeConfirmed: boolean("legal_representative_confirmed").notNull().default(false),
  sickUntil: text("sick_until"), // YYYY-MM-DD; while set, student is on sick leave
  sickNote: text("sick_note"),
  // If true, membership payment is not required for this student.
  exemptMembership: boolean("exempt_membership").notNull().default(false),
  // If true, trainer payment is not required for this student.
  exemptTrainerPayment: boolean("exempt_trainer_payment").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true), // false = student paused/archived
  isPendingApproval: boolean("is_pending_approval").notNull().default(false), // true = self-registered, awaiting trainer approval
  // true = ученик (или тренер за него) выбрал индивидуальные тренировки (цена individualTrainingPriceRub)
  wantsIndividualTraining: boolean("wants_individual_training").notNull().default(false),
  // Индивидуальная цена тренировки для ученика (задаёт тренер).
  // null = цена по общей тарифной шкале; используется при расчёте суммы неоплаченных тренировок.
  customSessionPriceRub: integer("custom_session_price_rub"),
  welcomeShown: boolean("welcome_shown").notNull().default(false), // true = student has seen trainer welcome message
  cvRestartDate: text("cv_restart_date"), // YYYY-MM-DD; when set, ignore ЧВ payments before this date
  role: text("role").notNull().default("student"), // "student" | "trainer" | "parent"
  // Student can enable parent mode without role switch
  isParent: boolean("is_parent").notNull().default(false),
  // Parent who also trains (books slots for themselves using the same account)
  isAlsoStudent: boolean("is_also_student").notNull().default(false),
  // true = ученик выбрал «Ознакомительная тренировка» при регистрации
  // TODO: раскомментировать после применения миграции migrations/add_wants_introductory_training.sql
  // wantsIntroductoryTraining: boolean("wants_introductory_training").notNull().default(false),
  isVerified: boolean("is_verified").notNull().default(false),
  verificationCode: text("verification_code"),
  password: text("password").notNull().default(""),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  lastLogin: timestamp("last_login"),
  selectedServiceId: varchar("selected_service_id"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Trainer services (pricing catalog)
export const trainerServices = pgTable("trainer_services", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  priceRub: integer("price_rub").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  isDefault: boolean("is_default").notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

// Consent documents managed by trainer (rules, agreements, etc.)
export const documents = pgTable("documents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  content: text("content").notNull(),
  /** required = must accept to book; pricing = optional, adds surcharge when not accepted */
  kind: text("kind").notNull().default("required"),
  priceSurchargeRub: integer("price_surcharge_rub"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

// Parent ↔ child links (child is always role=student)
export const parentChildren = pgTable("parent_children", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  parentId: varchar("parent_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  childId: varchar("child_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_parent_children_parent").on(table.parentId),
  index("idx_parent_children_child").on(table.childId),
]);

// Records of which user accepted which document
export const userConsents = pgTable("user_consents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  documentId: varchar("document_id").notNull().references(() => documents.id),
  acceptedAt: timestamp("accepted_at").defaultNow(),
}, (table) => [
  index("idx_user_consents_user").on(table.userId),
]);

// Time slots for the schedule (8:00-20:00)
export const timeSlots = pgTable("time_slots", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  date: date("date").notNull(), // YYYY-MM-DD
  time: time("time").notNull(), // HH:MM format (08:00, 09:00, etc.)
  maxCapacity: integer("max_capacity").notNull().default(2), // current resolved capacity
  isManualCapacity: boolean("is_manual_capacity").notNull().default(false), // true => capacity manually overridden, ignore template/default
  isBlocked: boolean("is_blocked").notNull().default(false), // trainer can block slots
  blockReason: text("block_reason"), // null | 'manual' | 'template' | 'holiday'
  blockNote: text("block_note"), // null | 'manual' | 'template' | 'holiday'
  isIntroductory: boolean("is_introductory").notNull().default(false), // true => introductory training (free, no approval needed)
  createdAt: timestamp("created_at").defaultNow(),
});

// Trainer's schedule settings (singleton)
// weeklyTemplate: { "1": { enabled: true, startHour: 8, endHour: 20 }, ..., "7": {...} }
// Mon=1, Sun=7 (ISO weekday). endHour is exclusive (so 20 means last open slot is 19:00).
export const trainerSettings = pgTable("trainer_settings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  dayStartHour: integer("day_start_hour").notNull().default(8),
  dayEndHour: integer("day_end_hour").notNull().default(20),
  weeklyTemplate: text("weekly_template").notNull().default("{}"), // JSON string
  cancelDeadlineHours: integer("cancel_deadline_hours").notNull().default(3),
  bookingDeadlineHours: integer("booking_deadline_hours").notNull().default(1),
  defaultCapacity: integer("default_capacity").notNull().default(2),
  // Дополнительное напоминание ученикам перед тренировкой (общая настройка для всех).
  // null = выключено; 15|30|60|120 — минут до начала.
  reminderMinutes: integer("reminder_minutes"),
  // Приветственное сообщение — показывается ученику сразу после регистрации.
  welcomeMessage: text("welcome_message"),
  // Прогрессивные тарифы абонементов: JSON-массив PricingTier[] (см. shared/pricing-tiers.ts).
  // "[]" => при чтении подставляются DEFAULT_PRICING_TIERS.
  pricingTiers: text("pricing_tiers").notNull().default("[]"),
  // Цена индивидуальной тренировки за занятие (выборочная опция ученика).
  individualTrainingPriceRub: integer("individual_training_price_rub").notNull().default(1000),
  // Платёжные реквизиты тренера для учеников: телефон (СБП/перевод) и список QR-кодов зала.
  // paymentQrs — JSON-массив PaymentQr[]: [{ id, name, url }]
  paymentPhone: text("payment_phone"),
  paymentQrs: text("payment_qrs").notNull().default("[]"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Holidays — single-day shutdowns
export const holidays = pgTable("holidays", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  date: text("date").notNull().unique(), // YYYY-MM-DD
  name: text("name"),
  createdBy: varchar("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
});

// Recurring booking rules (e.g. "every Tuesday and Thursday at 18:00")
export const recurringBookings = pgTable("recurring_bookings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  studentId: varchar("student_id").notNull().references(() => users.id),
  weekdays: integer("weekdays").array().notNull(), // ISO day numbers 1..7 (Mon=1, Sun=7)
  hour: integer("hour").notNull(), // 8..19
  startDate: text("start_date").notNull(), // YYYY-MM-DD inclusive
  endDate: text("end_date"), // YYYY-MM-DD inclusive, nullable = open-ended
  createdBy: varchar("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
});

/** Skipped dates for a recurring rule (single occurrence cancelled or rescheduled). */
export const recurringBookingExceptions = pgTable("recurring_booking_exceptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  recurringBookingId: varchar("recurring_booking_id")
    .notNull()
    .references(() => recurringBookings.id, { onDelete: "cascade" }),
  date: text("date").notNull(), // YYYY-MM-DD
  createdAt: timestamp("created_at").defaultNow(),
});

// Bookings table
export const bookings = pgTable("bookings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  studentId: varchar("student_id").notNull().references(() => users.id),
  timeSlotId: varchar("time_slot_id").notNull().references(() => timeSlots.id),
  status: text("status").notNull().default("pending"), // "pending", "confirmed", "cancelled"
  bookedBy: varchar("booked_by").notNull().references(() => users.id), // who made the booking (student or trainer)
  notes: text("notes"), // trainer notes
  recurringBookingId: varchar("recurring_booking_id").references(() => recurringBookings.id, {
    onDelete: "set null",
  }),
  // Attendance: null = not yet marked, "attended" | "late" | "excused" | "no_show"
  attendanceStatus: text("attendance_status"),
  attendanceNote: text("attendance_note"), // e.g. "ОРВИ, до 5 мая"
  attendanceMarkedAt: timestamp("attendance_marked_at"),
  // If attendance consumed a trainer subscription session, link is stored here
  consumedTrainerPaymentId: varchar("consumed_trainer_payment_id"),
  // Причина отмены: "block" = отменено блокировкой расписания (отпуск/праздники),
  // такую запись можно автоматически восстановить при снятии блокировки.
  // null = отменено учеником/тренером вручную — восстановление запрещено.
  cancelSource: text("cancel_source"),
  // Посещение оплачено тренеру вне абонемента (подтверждено тренером) —
  // не считается неоплаченной тренировкой (долгом).
  paidOutsideSubscription: boolean("paid_outside_subscription").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
  confirmedAt: timestamp("confirmed_at"),
  cancelledAt: timestamp("cancelled_at"),
});

// Membership payments: ЧВ (monthly) or БВ (one-time)
export const membershipPayments = pgTable("membership_payments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  studentId: varchar("student_id").notNull().references(() => users.id),
  type: text("type").notNull(), // "monthly_cv" | "one_time_bv"
  month: text("month"), // YYYY-MM (only for monthly_cv) — derived from paidDate
  paidDate: text("paid_date"), // YYYY-MM-DD — фактическая дата оплаты ЧВ (только для monthly_cv)
  /** Date when the new period starts (auto-calculated for ЧВ; null = use paidDate for backwards compat). */
  effectiveStartDate: text("effective_start_date"),
  date: text("date"), // YYYY-MM-DD (only for one_time_bv)
  note: text("note"),
  createdBy: varchar("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_membership_payments_student").on(table.studentId),
  index("idx_membership_payments_student_type").on(table.studentId, table.type),
]);

// Trainer payment subscriptions: разовая / неделя / месяц
export const trainerPayments = pgTable("trainer_payments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  studentId: varchar("student_id").notNull().references(() => users.id),
  type: text("type").notNull(), // "single" | "weekly" | "monthly"
  totalSessions: integer("total_sessions").notNull(), // 1, 2..3, 8..13
  startDate: text("start_date").notNull(), // YYYY-MM-DD
  status: text("status").notNull().default("active"), // "active" | "completed" | "cancelled"
  note: text("note"),
  // Цена, зафиксированная при продаже абонемента (по тарифной шкале тренера).
  pricePerSessionRub: integer("price_per_session_rub").notNull().default(0),
  totalPriceRub: integer("total_price_rub").notNull().default(0),
  createdBy: varchar("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  completedAt: timestamp("completed_at"),
}, (table) => [
  index("idx_trainer_payments_student").on(table.studentId),
  index("idx_trainer_payments_student_status").on(table.studentId, table.status),
]);

// Payment requests — student declares they've paid or will pay
export const paymentRequests = pgTable("payment_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  studentId: varchar("student_id").notNull().references(() => users.id),
  type: text("type").notNull(), // "monthly_cv" | "one_time_bv"
  paidDate: text("paid_date"), // YYYY-MM-DD (for monthly_cv — the date they paid)
  date: text("date"), // YYYY-MM-DD (for one_time_bv)
  note: text("note"),
  status: text("status").notNull().default("pending"), // "pending" | "confirmed" | "rejected"
  createdAt: timestamp("created_at").defaultNow(),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: varchar("resolved_by").references(() => users.id),
});

// Notification system for trainer confirmations
export const notifications = pgTable("notifications", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  type: text("type").notNull(), // "booking_request", "booking_confirmed", "booking_cancelled", "new_student"
  title: text("title").notNull(),
  message: text("message").notNull(),
  isRead: boolean("is_read").notNull().default(false),
  relatedBookingId: varchar("related_booking_id").references(() => bookings.id),
  relatedUserId: varchar("related_user_id").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  // Index for reminder deduplication checks
  index("idx_notifications_dedup").on(
    table.userId,
    table.type,
    table.relatedBookingId,
    table.createdAt.desc(),
  ),
]);

export const pushSubscriptions = pgTable("push_subscriptions", {
  endpoint: text("endpoint").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Insert schemas
export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
  lastLogin: true,
});

export const insertParentChildSchema = createInsertSchema(parentChildren).omit({
  id: true,
  createdAt: true,
});

export const insertTimeSlotSchema = createInsertSchema(timeSlots).omit({
  id: true,
  createdAt: true,
});

export const insertBookingSchema = createInsertSchema(bookings).omit({
  id: true,
  createdAt: true,
  confirmedAt: true,
  cancelledAt: true,
});

export const insertNotificationSchema = createInsertSchema(notifications).omit({
  id: true,
  createdAt: true,
});

export const insertDocumentSchema = createInsertSchema(documents).omit({
  id: true,
  createdAt: true,
});

export const documentKindSchema = z.enum(["required", "pricing"]);

export const documentInputSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  isActive: z.boolean().optional(),
  kind: documentKindSchema.optional(),
  priceSurchargeRub: z.number().int().min(0).nullable().optional(),
});

export const insertTrainerServiceSchema = createInsertSchema(trainerServices).omit({
  id: true,
  createdAt: true,
});

export const trainerServiceInputSchema = z.object({
  name: z.string().min(1).max(120),
  priceRub: z.number().int().min(0).max(1_000_000),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

export const insertUserConsentSchema = createInsertSchema(userConsents).omit({
  id: true,
  acceptedAt: true,
});

// updateStudentProfileSchema живёт в student-profile.ts: клиенту нужна только эта
// zod-схема, а value-импорт отсюда тянул в браузер весь drizzle-orm.
export { updateStudentProfileSchema } from "./student-profile";

export const insertRecurringBookingSchema = createInsertSchema(recurringBookings).omit({
  id: true,
  createdAt: true,
});

export const insertHolidaySchema = createInsertSchema(holidays).omit({
  id: true,
  createdAt: true,
});

export const insertMembershipPaymentSchema = createInsertSchema(membershipPayments).omit({
  id: true,
  createdAt: true,
  effectiveStartDate: true, // auto-calculated
});

export const insertTrainerPaymentSchema = createInsertSchema(trainerPayments).omit({
  id: true,
  createdAt: true,
  completedAt: true,
  status: true,
});

// Membership payment input from API
export const MEMBERSHIP_PAYMENT_TYPES = ["monthly_cv", "one_time_bv"] as const;
export type MembershipPaymentType = (typeof MEMBERSHIP_PAYMENT_TYPES)[number];

export const membershipPaymentInputSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("monthly_cv"),
    paidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Дата оплаты должна быть в формате YYYY-MM-DD"),
    note: z.string().max(300).nullable().optional(),
  }),
  z.object({
    type: z.literal("one_time_bv"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Дата должна быть в формате YYYY-MM-DD"),
    note: z.string().max(300).nullable().optional(),
  }),
]);

export const membershipPaymentInputWithEffectiveSchema = z.object({
  type: z.literal("monthly_cv"),
  paidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Дата оплаты должна быть в формате YYYY-MM-DD"),
  note: z.string().max(300).nullable().optional(),
});

// Trainer payment subscription input
export const TRAINER_PAYMENT_TYPES = ["single", "weekly", "monthly"] as const;
export type TrainerPaymentType = (typeof TRAINER_PAYMENT_TYPES)[number];

export const trainerPaymentInputSchema = z.object({
  type: z.enum(TRAINER_PAYMENT_TYPES),
  totalSessions: z.number().int().min(1).max(50),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().max(300).nullable().optional(),
  // Ручная цена за одно занятие (переопределяет тарифную шкалу тренера).
  // Если не указана — цена рассчитывается автоматически по тарифам.
  pricePerSessionRub: z.number().int().min(0).max(100000).optional(),
  // По умолчанию true: сессии нового абонемента автоматически списываются
  // в счёт неоплаченных посещений (attended/late без consumedTrainerPaymentId).
  coverDebts: z.boolean().optional(),
}).refine(
  (d) => {
    if (d.type === "single") return d.totalSessions === 1;
    if (d.type === "weekly") return d.totalSessions >= 1 && d.totalSessions <= 7;
    if (d.type === "monthly") return d.totalSessions >= 1 && d.totalSessions <= 31;
    return true;
  },
  { message: "Количество тренировок не подходит под выбранный тип абонемента" },
);

// Per-weekday template entry validation
export const weekdayTemplateEntrySchema = z.object({
  enabled: z.boolean(),
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(1).max(24),
  breakStartHour: z.number().int().min(0).max(23).nullable().optional(),
  breakEndHour: z.number().int().min(1).max(24).nullable().optional(),
  capacity: z.number().int().min(1).max(50).nullable().optional(), // null/undefined => use defaultCapacity
}).refine(d => d.endHour > d.startHour, { message: "Час окончания должен быть позже часа начала" })
  .refine(
    (d) => {
      const hasStart = d.breakStartHour !== undefined && d.breakStartHour !== null;
      const hasEnd = d.breakEndHour !== undefined && d.breakEndHour !== null;
      return hasStart === hasEnd;
    },
    { message: "Начало и конец перерыва должны быть указаны вместе" },
  )
  .refine(
    (d) => {
      if (d.breakStartHour == null || d.breakEndHour == null) return true;
      return (
        d.breakEndHour > d.breakStartHour &&
        d.breakStartHour >= d.startHour &&
        d.breakEndHour <= d.endHour
      );
    },
    { message: "Перерыв должен быть внутри рабочих часов, конец позже начала" },
  );

export const weeklyTemplateSchema = z.record(
  z.enum(["1", "2", "3", "4", "5", "6", "7"]),
  weekdayTemplateEntrySchema,
);

export const trainerSettingsUpdateSchema = z.object({
  dayStartHour: z.number().int().min(0).max(23).optional(),
  dayEndHour: z.number().int().min(1).max(24).optional(),
  weeklyTemplate: weeklyTemplateSchema.optional(),
  // Hours before training when student can no longer cancel (0 = no restriction)
  cancelDeadlineHours: z.number().int().min(0).max(168).optional(),
  // Hours before training when student can no longer book (0 = no restriction)
  bookingDeadlineHours: z.number().int().min(0).max(168).optional(),
  // Default number of student spots per hour (used when weekday template doesn't override)
  defaultCapacity: z.number().int().min(1).max(50).optional(),
  // Дополнительное напоминание о тренировке (общая настройка). null = выключено.
  reminderMinutes: z.union([z.literal(15), z.literal(30), z.literal(60), z.literal(120)]).nullable().optional(),
  // Приветственное сообщение для ученика после регистрации.
  welcomeMessage: z.string().max(2000).nullable().optional(),
  // Прогрессивные тарифы абонементов (см. shared/pricing-tiers.ts)
  pricingTiers: z.array(pricingTierSchema).min(1).optional(),
  // Цена индивидуальной тренировки за занятие.
  individualTrainingPriceRub: z.number().int().min(0).max(1_000_000).optional(),
  // Платёжные реквизиты: телефон и список QR-кодов (зал).
  paymentPhone: z.string().max(30).nullable().optional(),
  paymentQrs: z.array(paymentQrSchema).optional(),
}).refine(
  (d) => d.dayStartHour === undefined || d.dayEndHour === undefined || d.dayEndHour > d.dayStartHour,
  { message: "Час окончания дня должен быть позже часа начала дня" },
);

export const slotCapacityUpdateSchema = z.object({
  capacity: z.number().int().min(1).max(50).nullable(), // null => reset to template/default
});

// Attendance
export const ATTENDANCE_STATUSES = ["attended", "late", "excused", "no_show"] as const;
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];

export const attendanceUpdateSchema = z.object({
  status: z.enum(ATTENDANCE_STATUSES).nullable(), // null => clear
  note: z.string().max(500).nullable().optional(),
});

export const sickLeaveUpdateSchema = z.object({
  sickUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), // null => recovered
  sickNote: z.string().max(500).nullable().optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // when set: start auto-cancel from this date (default = today)
});

// Validation schemas
export const phoneVerificationSchema = z.object({
  phone: z.string().regex(/^\+?[1-9]\d{1,14}$/, "Неверный формат номера телефона"),
  code: z.string().length(6, "Код подтверждения должен состоять из 6 цифр"),
});

export const studentRegistrationSchema = z.object({
  phone: z.string().regex(/^\+?[1-9]\d{1,14}$/, "Неверный формат номера телефона"),
  firstName: z.string().min(2, "Имя должно содержать минимум 2 символа"),
  lastName: z.string().min(2, "Фамилия должна содержать минимум 2 символа"),
});

export const trainerLoginSchema = z.object({
  phone: z.string(),
  password: z.string().min(6, "Пароль должен содержать минимум 6 символов"),
});

export const bookingRequestSchema = z.object({
  timeSlotId: z.string(),
  notes: z.string().optional(),
});

// Inferred types
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;
export type InsertParentChild = z.infer<typeof insertParentChildSchema>;
export type ParentChild = typeof parentChildren.$inferSelect;
export type InsertTimeSlot = z.infer<typeof insertTimeSlotSchema>;
export type TimeSlot = typeof timeSlots.$inferSelect;
export type InsertBooking = z.infer<typeof insertBookingSchema>;
export type Booking = typeof bookings.$inferSelect;
export type InsertNotification = z.infer<typeof insertNotificationSchema>;
export type Notification = typeof notifications.$inferSelect;
export type InsertDocument = z.infer<typeof insertDocumentSchema>;
export type Document = typeof documents.$inferSelect;
export type InsertTrainerService = z.infer<typeof insertTrainerServiceSchema>;
export type TrainerService = typeof trainerServices.$inferSelect;
export type StudentAccountSummary = {
  sessionPrice: import("./consents-pricing").SessionPriceBreakdown;
  signedDocumentIds: string[];
  pendingRequiredCount: number;
  trainerPaymentRemaining: number | null;
  trainerPaymentTotal: number | null;
  exemptTrainerPayment: boolean;
  /** Тренер снял требование членского взноса (ЧВ/БВ). */
  exemptMembership: boolean;
  /** Ученик выбрал индивидуальные тренировки. */
  wantsIndividualTraining: boolean;
};
export type InsertUserConsent = z.infer<typeof insertUserConsentSchema>;
export type UserConsent = typeof userConsents.$inferSelect;
export type StudentWithConsents = User & { consents: (UserConsent & { document: Document })[] };
export type InsertRecurringBooking = z.infer<typeof insertRecurringBookingSchema>;
export type RecurringBooking = typeof recurringBookings.$inferSelect;
export type RecurringBookingException = typeof recurringBookingExceptions.$inferSelect;
export type RecurringBookingWithExceptions = RecurringBooking & { exceptions: string[] };
export type Holiday = typeof holidays.$inferSelect;
export type InsertHoliday = z.infer<typeof insertHolidaySchema>;
export type MembershipPayment = typeof membershipPayments.$inferSelect;
export type InsertMembershipPayment = z.infer<typeof insertMembershipPaymentSchema>;
export type MembershipPaymentInput = z.infer<typeof membershipPaymentInputSchema>;
export type TrainerPayment = typeof trainerPayments.$inferSelect;
export type InsertTrainerPayment = z.infer<typeof insertTrainerPaymentSchema>;
export type TrainerPaymentInput = z.infer<typeof trainerPaymentInputSchema>;
export type TrainerPaymentWithUsage = TrainerPayment & { usedSessions: number };

/**
 * Посещение (attended/late), за которое не списалась сессия абонемента:
 * ученик должен оплатить тренировку. Долг погашается автоматически при
 * создании тренером абонемента с достаточным числом сессий.
 */
export type UnpaidTraining = {
  bookingId: string;
  slotId: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM */
  time: string;
  attendanceStatus: "attended" | "late";
  attendanceNote: string | null;
};
export type StudentPaymentStatus = {
  hasMembership: boolean; // ЧВ за текущий месяц или БВ на дату
  membershipKind: "monthly_cv" | "one_time_bv" | null;
  cvPaidDate: string | null; // YYYY-MM-DD — дата оплаты текущего ЧВ
  cvValidUntil: string | null; // YYYY-MM-DD — последний день действия текущего ЧВ (включительно)
  hasTrainerPayment: boolean; // есть активный абонемент с остатком
  activeTrainerPayment: TrainerPaymentWithUsage | null;
  /** Просроченный ЧВ = сразу блокируются запись, отмена и перенос (льготных дней нет). */
  membershipBookingAllowed: boolean;
  /** Следующий месяц уже оплачен — не показывать предупреждение «скоро нужна оплата» */
  nextMonthAlreadyPaid: boolean;
};
export type WeekdayTemplateEntry = z.infer<typeof weekdayTemplateEntrySchema>;
export type WeeklyTemplate = Partial<Record<"1" | "2" | "3" | "4" | "5" | "6" | "7", WeekdayTemplateEntry>>;
export type TrainerSettings = {
  id: string;
  dayStartHour: number;
  dayEndHour: number;
  weeklyTemplate: WeeklyTemplate;
  cancelDeadlineHours: number;
  bookingDeadlineHours: number;
  defaultCapacity: number;
  reminderMinutes: number | null;
  welcomeMessage: string | null;
  pricingTiers: PricingTier[];
  individualTrainingPriceRub: number;
  paymentPhone: string | null;
  paymentQrs: PaymentQr[];
  updatedAt: Date | null;
};
export type TrainerSettingsUpdate = z.infer<typeof trainerSettingsUpdateSchema>;
export type SlotCapacityUpdate = z.infer<typeof slotCapacityUpdateSchema>;

import type { BookingSource } from "./booking-source";
export type ScheduleBookingStudent = Pick<
  User,
  | "firstName"
  | "lastName"
  | "phone"
  | "role"
  | "exemptMembership"
  | "exemptTrainerPayment"
  | "sickUntil"
  | "wantsIndividualTraining"
>;

export type ScheduleBooking = Booking & {
  student: ScheduleBookingStudent;
  bookingSource?: BookingSource;
};

export type TimeSlotWithBookings = TimeSlot & {
  bookings: ScheduleBooking[];
  availableSpots: number;
};

export type { BookingSource } from "./booking-source";

export type BookingWithDetails = Booking & {
  student: ScheduleBookingStudent;
  timeSlot: TimeSlot;
};

export type DaySchedule = {
  date: string;
  timeSlots: TimeSlotWithBookings[];
};

// Phone verification types
export type PhoneVerification = z.infer<typeof phoneVerificationSchema>;
export type StudentRegistration = z.infer<typeof studentRegistrationSchema>;
export type TrainerLogin = z.infer<typeof trainerLoginSchema>;

// Broadcast log (in-memory only)
export type BroadcastLog = {
  id: string;
  title: string;
  message: string;
  recipientType: "all" | "date" | "specific";
  recipientCount: number;
  recipientIds: string[];
  date: string | null;
  sentAt: Date;
};
export type BookingRequest = z.infer<typeof bookingRequestSchema>;

// Payment request types
export const insertPaymentRequestSchema = createInsertSchema(paymentRequests).omit({
  id: true,
  createdAt: true,
  resolvedAt: true,
  resolvedBy: true,
  status: true,
});
export type PaymentRequest = typeof paymentRequests.$inferSelect;
export type InsertPaymentRequest = z.infer<typeof insertPaymentRequestSchema>;

export type PaymentRequestWithStudent = PaymentRequest & {
  student: Pick<User, "id" | "firstName" | "lastName" | "phone">;
};