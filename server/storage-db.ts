import { eq, and, or, ne, asc, desc, inArray, gte, lte, lt, isNull, sql as drizzleSql } from "drizzle-orm";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@shared/schema";
import { getDatabaseUrl } from "./db-url";

// Create DB pool and drizzle instance at module load time.
// Имя переменной — именно `db`: все методы DbStorage обращаются к ней напрямую.
//
// Импорт статический, а инициализация синхронная: раньше здесь был
// `await import("pg")`, и из-за top-level await esbuild не мог собрать
// ни CJS (формат не поддерживает TLA), ни корректный ESM-бандл для Layero.
//
// db типизирован как NodePgDatabase<typeof schema>, а не any: тогда цепочки
// .select().from().where() возвращают реальные типы строк, и параметры
// колбэков .map/.filter выводятся сами. Иначе TS даёт «implicitly has 'any'
// type» в 40+ местах и теряет проверку запросов к схеме.
//
// drizzle() не открывает соединение, поэтому инстанс создаётся всегда —
// даже без DATABASE_URL. Запросы тогда падают с ошибкой подключения на
// месте, где раньше падали с «Cannot read properties of null»: тип без
// `| null` освобождает 3000 строк от проверок, которых код и так не делал.
type Db = NodePgDatabase<typeof schema>;

let pool: Pool | null = null;
const databaseUrl = getDatabaseUrl();
if (databaseUrl) {
  try {
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 15000,
    });
    pool.on("error", (err) => {
      console.error("[storage-db] pg pool idle client error:", err.message);
    });
    console.log("[storage-db] PostgreSQL pool created");
  } catch (err: any) {
    console.error("[storage-db] Failed to create PostgreSQL:", err?.message || err);
    pool = null;
  }
} else {
  console.log("[storage-db] DATABASE_URL not set");
}

const db: Db = drizzle(pool ?? new Pool({ connectionString: "" }), { schema });
console.log("[storage-db] Drizzle instance created, db:", typeof db);
import { pgTable, varchar, text, timestamp } from "drizzle-orm/pg-core";
import {
  users, documents, userConsents, trainerServices, parentChildren, timeSlots, trainerSettings,
  holidays, recurringBookings, recurringBookingExceptions, bookings, membershipPayments, trainerPayments, notifications,
  pushSubscriptions,
  type User, type InsertUser,
  type TimeSlot, type InsertTimeSlot,
  type Booking, type InsertBooking,
  type Notification, type InsertNotification,
  type Document, type InsertDocument,
  type TrainerService, type InsertTrainerService, type StudentAccountSummary,
  type UserConsent,
  type StudentWithConsents,
  type RecurringBooking, type InsertRecurringBooking,
  type Holiday,
  type TrainerSettings, type TrainerSettingsUpdate, type WeeklyTemplate,
  type AttendanceStatus,
  type MembershipPayment, type MembershipPaymentInput,
  type TrainerPayment, type TrainerPaymentInput, type TrainerPaymentWithUsage,
  type UnpaidTraining,
  type StudentPaymentStatus,
  type TimeSlotWithBookings, type BookingWithDetails, type DaySchedule, type ScheduleBookingStudent,
  type BroadcastLog,
  type ParentChild,
  type InsertParentChild,
  type PaymentQr,
  type PaymentReport,
} from "@shared/schema";
import { randomUUID } from "crypto";
import { hashPassword } from "./auth";
import { getRecoveryPassword } from "./recovery-auth";
import type { IStorage, AttendanceStats, BlockedPeriod, UnmarkedBooking } from "./storage";
import type { PushSubscriptionData } from "./push";
import {
  moscowDateString,
  addDaysToDateStr,
  cvPeriodStartDate,
  cvValidUntilForDate,
  eachDateStrInRange,
  nextCvAllowedDateStr,
} from "./moscow-date";
import { cvPeriodValidUntilInclusive } from "./membership-grace";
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
import { computeSessionPrice, missingRequiredDocumentIds } from "@shared/consents-pricing";
import { resolveBookingSource, type BookingSource } from "@shared/booking-source";
import {
  DEFAULT_PRICING_TIERS,
  resolveSessionRate,
  parsePricingTiers,
  serializePricingTiers,
} from "@shared/pricing-tiers";
import { BOOKING_CANCEL_SOURCE_BLOCK } from "@shared/block-display";
import type { TrainerPaymentPrice } from "./storage";

/** Разбор списка QR-кодов зала из JSON-строки настроек. */
function parsePaymentQrs(raw: string | null | undefined): PaymentQr[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (q): q is PaymentQr =>
          !!q &&
          typeof (q as PaymentQr).id === "string" &&
          typeof (q as PaymentQr).name === "string" &&
          typeof (q as PaymentQr).url === "string",
      )
      .map((q) => ({ id: String(q.id), name: String(q.name), url: String(q.url) }));
  } catch {
    return [];
  }
}

// Sick periods table (not in shared schema, defined locally)
const sickPeriods = pgTable("sick_periods", {
  id: varchar("id").primaryKey().default(drizzleSql`gen_random_uuid()`),
  studentId: varchar("student_id").notNull(),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

const blockedPeriods = pgTable("blocked_periods", {
  id: varchar("id").primaryKey().default(drizzleSql`gen_random_uuid()`),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// ---------- helpers ----------

function localDateStr(d: Date): string {
  return moscowDateString(d);
}

function bookingStudentFromUser(u: {
  firstName: string;
  lastName: string | null;
  phone: string;
  role: string;
  exemptMembership: boolean | null;
  exemptTrainerPayment: boolean | null;
  sickUntil: string | null;
  wantsIndividualTraining?: boolean | null;
}): ScheduleBookingStudent {
  return {
    firstName: u.firstName,
    lastName: u.lastName || "",
    phone: u.phone,
    role: u.role as ScheduleBookingStudent["role"],
    exemptMembership: u.exemptMembership ?? false,
    exemptTrainerPayment: u.exemptTrainerPayment ?? false,
    sickUntil: u.sickUntil ?? null,
    wantsIndividualTraining: u.wantsIndividualTraining ?? false,
  };
}

function isoWeekday(date: Date): number {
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

/**
 * Hours that exist as rows for this date.
 * - Working day → only that weekday's template window (not expanded by global dayStart/dayEnd).
 * - Day off (`enabled: false`) → empty range (no gray "blocked" filler slots).
 */
function getDaySlotHourBounds(settings: TrainerSettings, date: string): { startHour: number; endHour: number } {
  const wd = isoWeekday(new Date(date + "T00:00:00"));
  const entry = settings.weeklyTemplate[String(wd) as "1"];
  if (entry?.enabled) {
    return { startHour: entry.startHour, endHour: entry.endHour };
  }
  return { startHour: 0, endHour: 0 };
}

function resolveCapacity(template: WeeklyTemplate, defaultCapacity: number, date: string): number {
  const wd = isoWeekday(new Date(date + "T00:00:00"));
  const entry = template[String(wd) as "1"];
  if (entry && entry.capacity != null) return entry.capacity;
  return defaultCapacity;
}

function normalizeTime(t: string): string {
  return t ? t.slice(0, 5) : t;
}

function slotHourFromTime(t: string): number {
  const norm = normalizeTime(t);
  const fromColon = parseInt(norm.slice(0, 2), 10);
  if (!Number.isNaN(fromColon)) return fromColon;
  return parseInt(norm, 10);
}

function normalizeSlot(s: TimeSlot): TimeSlot {
  return { ...s, time: normalizeTime(s.time), date: typeof s.date === 'object' ? localDateStr(s.date as any) : String(s.date) };
}

export class DbStorage implements IStorage {
  private settingsCache: TrainerSettings | null = null;
  private broadcastLogs: Map<string, BroadcastLog> = new Map();
  private recurringExceptionsSchemaReady = false;
  private blockedPeriodsSchemaReady = false;
  private bookingCancelSourceSchemaReady = false;
  private paidOutsideSubscriptionSchemaReady = false;
  private servicesDocsSchemaReady = false;
  private sickPeriodsSchemaReady = false;
  private pushSubscriptionsSchemaReady = false;
  private paymentReportsSchemaReady = false;

  private async ensurePushSubscriptionsSchema(): Promise<void> {
    if (this.pushSubscriptionsSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint text PRIMARY KEY,
          user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          p256dh text NOT NULL,
          auth text NOT NULL,
          created_at timestamp DEFAULT now()
        )
      `);
    } catch { /* ignore */ }
    this.pushSubscriptionsSchemaReady = true;
  }

  private async ensureRecurringExceptionsSchema(): Promise<void> {
    if (this.recurringExceptionsSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS recurring_booking_exceptions (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          recurring_booking_id varchar NOT NULL REFERENCES recurring_bookings(id) ON DELETE CASCADE,
          date text NOT NULL,
          created_at timestamp DEFAULT now()
        )
      `);
      await db.execute(drizzleSql`
        CREATE UNIQUE INDEX IF NOT EXISTS recurring_booking_exceptions_rule_date
        ON recurring_booking_exceptions (recurring_booking_id, date)
      `);
    } catch { /* ignore */ }
    this.recurringExceptionsSchemaReady = true;
  }

  private async ensureServicesAndDocsSchema(): Promise<void> {
    if (this.servicesDocsSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS trainer_services (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          name text NOT NULL,
          price_rub integer NOT NULL DEFAULT 0,
          is_active boolean NOT NULL DEFAULT true,
          is_default boolean NOT NULL DEFAULT false,
          sort_order integer NOT NULL DEFAULT 0,
          created_at timestamp DEFAULT now()
        )
      `);
      await db.execute(drizzleSql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'required'`);
      await db.execute(drizzleSql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS price_surcharge_rub integer`);
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS selected_service_id varchar`);
      await db.execute(drizzleSql`ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS block_note text`);
      await db.execute(drizzleSql`
        UPDATE documents SET kind = 'pricing', price_surcharge_rub = COALESCE(price_surcharge_rub, 500)
        WHERE title ILIKE '%фото%' OR title ILIKE '%видео%'
      `);
    } catch { /* ignore */ }
    this.servicesDocsSchemaReady = true;
  }

  private async ensureBlockedPeriodsSchema(): Promise<void> {
    if (this.blockedPeriodsSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS blocked_periods (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          start_date text NOT NULL,
          end_date text NOT NULL,
          created_at timestamp DEFAULT now()
        )
      `);
      this.blockedPeriodsSchemaReady = true;
    } catch {
      // ignore schema race/fallback issues
    }
  }

  /**
   * bookings.cancel_source — отметка «отменено блокировкой расписания».
   * Нужна, чтобы при снятии блокировки вернуть только те записи, которые
   * отменила блокировка, и не трогать отменённые учеником или тренером.
   */
  private async ensureBookingCancelSourceSchema(): Promise<void> {
    if (this.bookingCancelSourceSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_source text
      `);
      this.bookingCancelSourceSchemaReady = true;
    } catch {
      // ignore schema race/fallback issues
    }
  }

  /**
   * bookings.paid_outside_subscription — отметка «посещение оплачено тренеру
   * вне абонемента». Такие посещения не считаются неоплаченными (долгом) и не
   * блокируют запись ученика.
   */
  private async ensurePaidOutsideSubscriptionSchema(): Promise<void> {
    if (this.paidOutsideSubscriptionSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_outside_subscription boolean NOT NULL DEFAULT false
      `);
      this.paidOutsideSubscriptionSchemaReady = true;
    } catch {
      // ignore schema race/fallback issues
    }
  }

  private async ensureSickPeriodsSchema(): Promise<void> {
    if (this.sickPeriodsSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS sick_periods (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          student_id varchar NOT NULL,
          start_date text NOT NULL,
          end_date text NOT NULL,
          created_at timestamp DEFAULT now()
        )
      `);
      await db.execute(drizzleSql`
        CREATE INDEX IF NOT EXISTS sick_periods_student_id_idx
        ON sick_periods (student_id)
      `);
      this.sickPeriodsSchemaReady = true;
    } catch {
      // ignore schema race/fallback issues
    }
  }

  private async ensurePaymentReportsSchema(): Promise<void> {
    if (this.paymentReportsSchemaReady) return;
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS payment_reports (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind text NOT NULL,
          amount_rub integer,
          count integer,
          qr_name text,
          note text,
          created_at timestamp DEFAULT now()
        )
      `);
      await db.execute(drizzleSql`
        ALTER TABLE payment_reports ADD COLUMN IF NOT EXISTS confirmed_at timestamp
      `);
      await db.execute(drizzleSql`
        CREATE INDEX IF NOT EXISTS payment_reports_user_id_idx
        ON payment_reports (user_id)
      `);
      this.paymentReportsSchemaReady = true;
    } catch {
      // ignore schema race/fallback issues
    }
  }

  // ======================== SETTINGS ========================

  private async loadSettings(): Promise<TrainerSettings> {
    if (this.settingsCache) return this.settingsCache;
    const rows = await db.select().from(trainerSettings).limit(1);
    if (rows.length === 0) {
      const wt = defaultWeeklyTemplate(8, 20);
      const inserted = await db.insert(trainerSettings).values({
        dayStartHour: 8,
        dayEndHour: 20,
        weeklyTemplate: JSON.stringify(wt),
        cancelDeadlineHours: 3,
        bookingDeadlineHours: 1,
        defaultCapacity: 2,
        reminderMinutes: null,
        pricingTiers: serializePricingTiers(DEFAULT_PRICING_TIERS),
        individualTrainingPriceRub: 1000,
      }).returning();
      this.settingsCache = this.mapSettings(inserted[0]);
    } else {
      this.settingsCache = this.mapSettings(rows[0]);
    }
    return this.settingsCache!;
  }

  private mapSettings(row: typeof trainerSettings.$inferSelect): TrainerSettings {
    return {
      id: row.id,
      dayStartHour: row.dayStartHour,
      dayEndHour: row.dayEndHour,
      weeklyTemplate: row.weeklyTemplate ? JSON.parse(row.weeklyTemplate) : defaultWeeklyTemplate(8, 20),
      cancelDeadlineHours: (row as any).cancelDeadlineHours ?? 3,
      bookingDeadlineHours: (row as any).bookingDeadlineHours ?? 1,
      defaultCapacity: (row as any).defaultCapacity ?? 2,
      reminderMinutes: row.reminderMinutes ?? null,
      welcomeMessage: (row as any).welcomeMessage ?? null,
      pricingTiers: parsePricingTiers((row as any).pricingTiers ?? null),
      individualTrainingPriceRub: (row as any).individualTrainingPriceRub ?? 1000,
      paymentPhone: (row as any).paymentPhone ?? null,
      paymentQrs: parsePaymentQrs((row as any).paymentQrs ?? null),
      updatedAt: row.updatedAt ?? null,
    };
  }

  async getTrainerSettings(): Promise<TrainerSettings> {
    return this.loadSettings();
  }

  // ======================== SEED ========================

  /**
   * Безопасные миграции колонок тарифов абонементов.
   * Вызывается всегда, включая production, где seed() пропускается.
   */
  async ensurePricingSchema(): Promise<void> {
    try {
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS wants_individual_training boolean NOT NULL DEFAULT false`);
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_session_price_rub integer`);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`ALTER TABLE trainer_settings ADD COLUMN IF NOT EXISTS pricing_tiers text NOT NULL DEFAULT '[]'`);
      await db.execute(drizzleSql`ALTER TABLE trainer_settings ADD COLUMN IF NOT EXISTS individual_training_price_rub integer NOT NULL DEFAULT 1000`);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`ALTER TABLE trainer_payments ADD COLUMN IF NOT EXISTS price_per_session_rub integer NOT NULL DEFAULT 0`);
      await db.execute(drizzleSql`ALTER TABLE trainer_payments ADD COLUMN IF NOT EXISTS total_price_rub integer NOT NULL DEFAULT 0`);
    } catch { /* ignore */ }
    // Услуги больше не участвуют в ценообразовании — отключаем старые записи (напр. «Тренировка» 550 ₽).
    try {
      await db.execute(drizzleSql`UPDATE trainer_services SET is_active = false WHERE is_active = true`);
    } catch { /* ignore */ }
    // Платёжные реквизиты тренера (телефон + список QR зала) для учеников.
    try {
      await db.execute(drizzleSql`ALTER TABLE trainer_settings ADD COLUMN IF NOT EXISTS payment_phone text`);
      await db.execute(drizzleSql`ALTER TABLE trainer_settings ADD COLUMN IF NOT EXISTS payment_qrs text NOT NULL DEFAULT '[]'`);
    } catch { /* ignore */ }
  }

  /**
   * В БД должен быть ровно один тренер. Вызывается при каждом старте сервера
   * (в том числе в production, где seed() пропускается), поэтому случайные
   * дубликаты-«админы» не переживают деплой.
   */
  async ensureTrainerConstraints(): Promise<void> {
    try {
      const trainers = await db
        .select()
        .from(users)
        .where(eq(users.role, "trainer"))
        .orderBy(asc(users.createdAt));

      if (trainers.length > 1) {
        for (const duplicate of trainers.slice(1)) {
          try {
            await db.delete(users).where(eq(users.id, duplicate.id));
            console.log(`[storage] удалён дубликат тренера ${duplicate.phone}`);
          } catch {
            // У дубликата есть связанные записи (записи в расписание, платежи,
            // уведомления) — удаление разобьётся о внешние ключи. Тогда просто
            // снимаем роль тренера и архивируем аккаунт.
            await db
              .update(users)
              .set({ role: "student", isActive: false })
              .where(eq(users.id, duplicate.id));
            console.log(`[storage] дубликат тренера ${duplicate.phone} понижен до ученика`);
          }
        }
      }

      if (trainers.length === 0) {
        await db.insert(users).values({
          phone: "79991234567",
          firstName: "Константин",
          lastName: "Владимирович",
          role: "trainer",
          isVerified: true,
          password: await hashPassword(getRecoveryPassword()),
          mustChangePassword: true,
          isActive: true,
          exemptMembership: true,
          exemptTrainerPayment: true,
        });
        console.log("[storage] создан единственный тренер (нужна смена пароля)");
      }

      // Страховка на уровне БД: второй тренер не появится даже прямым SQL.
      await db.execute(drizzleSql`
        CREATE UNIQUE INDEX IF NOT EXISTS users_only_one_trainer
        ON users (role) WHERE role = 'trainer'
      `);
    } catch (err) {
      console.error("[storage] ensureTrainerConstraints error:", err);
    }
  }

  async seed(): Promise<void> {
    await this.ensureServicesAndDocsSchema();
    await this.ensurePricingSchema();
    await this.ensurePaymentReportsSchema();
    await this.ensureTrainerConstraints();

    // Ensure DB columns exist (safe migrations)
    try {
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_pending_approval boolean NOT NULL DEFAULT false`);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS exempt_membership boolean NOT NULL DEFAULT false`);
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS exempt_trainer_payment boolean NOT NULL DEFAULT false`);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_parent boolean NOT NULL DEFAULT false`);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_also_student boolean NOT NULL DEFAULT false`);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_representative_confirmed boolean NOT NULL DEFAULT false`);
    } catch { /* ignore */ }
    // Отметка «отменено блокировкой» — нужна для авто-восстановления записей.
    await this.ensureBookingCancelSourceSchema();
    // Отметка «оплачено вне абонемента» — чтобы оплаченные посещения не считались долгом.
    await this.ensurePaidOutsideSubscriptionSchema();
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS parent_children (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          parent_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          child_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at timestamp DEFAULT now(),
          UNIQUE(parent_id, child_id)
        )
      `);
    } catch { /* ignore */ }
    try {
      await db.execute(drizzleSql`
        CREATE TABLE IF NOT EXISTS recurring_booking_exceptions (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          recurring_booking_id varchar NOT NULL REFERENCES recurring_bookings(id) ON DELETE CASCADE,
          date text NOT NULL,
          created_at timestamp DEFAULT now()
        )
      `);
      await db.execute(drizzleSql`
        CREATE UNIQUE INDEX IF NOT EXISTS recurring_booking_exceptions_rule_date
        ON recurring_booking_exceptions (recurring_booking_id, date)
      `);
    } catch { /* ignore */ }

    // Ensure default documents exist
    const docs = await db.select().from(documents);
    if (docs.length === 0) {
      await db.insert(documents).values([
        {
          title: "Правила техники безопасности в тренажёрном зале",
          kind: "required",
          content: "1. Перед тренировкой обязательно проведите разминку.\n2. Используйте оборудование строго по назначению.\n3. Не допускайте перегрузок, при недомогании немедленно прекратите занятие и сообщите тренеру.\n4. Соблюдайте чистоту, после упражнений возвращайте инвентарь на место.\n5. Запрещено заниматься в состоянии алкогольного или наркотического опьянения.\n\nЯ ознакомлен(а) с правилами техники безопасности и обязуюсь их соблюдать.",
          isActive: true,
        },
        {
          title: "Разрешение на фото- и видеосъёмку",
          kind: "pricing",
          priceSurchargeRub: 500,
          content: "Я даю согласие тренеру и администрации зала на проведение фото- и видеосъёмки во время тренировок, а также на использование полученных материалов в информационных, рекламных и образовательных целях (соцсети, сайт, отчётность).\n\nБез этого согласия стоимость одной тренировки увеличивается на сумму, указанную тренером.\n\nСогласие можно отозвать в любой момент в профиле.",
          isActive: true,
        },
      ]);
    }
    // Ensure time slots exist for next 30 days (skip when already seeded — faster local startup)
    const [{ slotCount }] = await db
      .select({ slotCount: drizzleSql<number>`count(*)::int` })
      .from(timeSlots);
    if ((slotCount ?? 0) < 50) {
      const settings = await this.loadSettings();
      const today = new Date();
      for (let i = 0; i < 30; i++) {
        const d = new Date(today);
        d.setDate(today.getDate() + i);
        await this.generateTimeSlotsForDate(localDateStr(d), settings);
      }
    }

    try {
      if (process.env.NODE_ENV !== "development") {
        await this.repairAllScheduleIntegrity();
        await this.repairDuplicateStudentAccounts();
      }
      await db.execute(drizzleSql`
        CREATE UNIQUE INDEX IF NOT EXISTS bookings_one_active_per_student_slot
        ON bookings (student_id, time_slot_id)
        WHERE status <> 'cancelled'
      `);
    } catch (err) {
      console.error("[storage] booking integrity repair:", err);
    }
    // Ensure time_slots has is_introductory column
    try {
      await db.execute(drizzleSql`ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS is_introductory boolean NOT NULL DEFAULT false`);
    } catch (err) {
      console.error("[storage] introductory column migration:", err);
    }
  }

  // ======================== USERS ========================

  async getUser(id: string): Promise<User | undefined> {
    const rows = await db.select().from(users).where(eq(users.id, id));
    return rows[0];
  }

  async getUserByPhone(phone: string): Promise<User | undefined> {
    const rows = await db.select().from(users).where(eq(users.phone, phone));
    return rows[0];
  }

  async findStudentByFullName(
    firstName: string,
    lastName: string,
    middleName?: string | null,
  ): Promise<User | undefined> {
    const key = studentFullNameKey({ firstName, lastName, middleName });
    if (!key) return undefined;
    const candidates = await this.getStudentsList(true);
    return candidates.find(
      (student) =>
        studentFullNameKey(student) === key &&
        (student.role === "student" || (student.role === "parent" && student.isAlsoStudent)),
    );
  }

  async findStudentByLastFirst(firstName: string, lastName: string): Promise<User | undefined> {
    const key = studentLastFirstKey({ firstName, lastName });
    if (!key) return undefined;
    const candidates = await this.getStudentsList(true);
    return candidates.find(
      (student) =>
        studentLastFirstKey(student) === key &&
        (student.role === "student" || (student.role === "parent" && student.isAlsoStudent)),
    );
  }

  private async studentMergeScore(userId: string): Promise<number> {
    const activeBookings = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.studentId, userId), ne(bookings.status, "cancelled")));
    const recurring = await db
      .select({ id: recurringBookings.id })
      .from(recurringBookings)
      .where(eq(recurringBookings.studentId, userId));
    const membership = await db
      .select({ id: membershipPayments.id })
      .from(membershipPayments)
      .where(eq(membershipPayments.studentId, userId));
    const trainerPay = await db
      .select({ id: trainerPayments.id })
      .from(trainerPayments)
      .where(eq(trainerPayments.studentId, userId));
    return (
      activeBookings.length * 10 +
      recurring.length * 8 +
      membership.length * 5 +
      trainerPay.length * 5
    );
  }

  private async mergeStudentInto(keeperId: string, dupId: string): Promise<void> {
    if (keeperId === dupId) return;

    const dupBookings = await db.select().from(bookings).where(eq(bookings.studentId, dupId));
    for (const booking of dupBookings) {
      if (booking.status === "cancelled") continue;
      const onKeeper = await db.select().from(bookings).where(
        and(
          eq(bookings.studentId, keeperId),
          eq(bookings.timeSlotId, booking.timeSlotId),
          ne(bookings.status, "cancelled"),
        ),
      );
      if (onKeeper.length > 0) {
        if (booking.consumedTrainerPaymentId) {
          await this.refundTrainerSession(booking.consumedTrainerPaymentId);
        }
        await db.update(bookings).set({
          status: "cancelled",
          cancelledAt: new Date(),
          consumedTrainerPaymentId: null,
        }).where(eq(bookings.id, booking.id));
        continue;
      }
      await db.update(bookings).set({ studentId: keeperId }).where(eq(bookings.id, booking.id));
    }

    await db.update(recurringBookings).set({ studentId: keeperId }).where(eq(recurringBookings.studentId, dupId));
    await db.update(membershipPayments).set({ studentId: keeperId }).where(eq(membershipPayments.studentId, dupId));
    await db.update(trainerPayments).set({ studentId: keeperId }).where(eq(trainerPayments.studentId, dupId));
    await this.ensureSickPeriodsSchema();
    await db.update(sickPeriods).set({ studentId: keeperId }).where(eq(sickPeriods.studentId, dupId));
    await db.update(notifications).set({ userId: keeperId }).where(eq(notifications.userId, dupId));
    await db.update(notifications).set({ relatedUserId: keeperId }).where(eq(notifications.relatedUserId, dupId));

    const dupConsents = await db.select().from(userConsents).where(eq(userConsents.userId, dupId));
    for (const consent of dupConsents) {
      const exists = await db.select().from(userConsents).where(
        and(eq(userConsents.userId, keeperId), eq(userConsents.documentId, consent.documentId)),
      );
      if (exists.length === 0) {
        await db.update(userConsents).set({ userId: keeperId }).where(eq(userConsents.id, consent.id));
      } else {
        await db.delete(userConsents).where(eq(userConsents.id, consent.id));
      }
    }

    await db.delete(parentChildren).where(
      or(eq(parentChildren.parentId, dupId), eq(parentChildren.childId, dupId)),
    );

    const keeper = await this.getUser(keeperId);
    const dup = await this.getUser(dupId);
    if (keeper && dup) {
      await this.updateUser(keeperId, {
        exemptMembership: keeper.exemptMembership || dup.exemptMembership,
        exemptTrainerPayment: keeper.exemptTrainerPayment || dup.exemptTrainerPayment,
        isPendingApproval: keeper.isPendingApproval || dup.isPendingApproval,
        middleName: keeper.middleName || dup.middleName,
        birthDate: keeper.birthDate || dup.birthDate,
        trainerNotes: [keeper.trainerNotes, dup.trainerNotes].filter(Boolean).join("\n") || keeper.trainerNotes,
      });
    }

    await db.delete(users).where(eq(users.id, dupId));
  }

  async repairDuplicateStudentAccounts(): Promise<{ merged: number }> {
    const students = await this.getStudentsList(true);
    const groups = new Map<string, User[]>();
    for (const student of students) {
      const key = studentFullNameKey(student);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push(student);
      groups.set(key, list);
    }

    let merged = 0;
    for (const list of Array.from(groups.values())) {
      if (list.length <= 1) continue;
      const scored = await Promise.all(
        list.map(async (student) => ({
          student,
          score: await this.studentMergeScore(student.id),
          createdAt: student.createdAt?.getTime() ?? 0,
        })),
      );
      scored.sort((a, b) => b.score - a.score || a.createdAt - b.createdAt);
      const keeper = scored[0].student;
      for (const { student: dup } of scored.slice(1)) {
        await this.mergeStudentInto(keeper.id, dup.id);
        merged++;
      }
    }
    if (merged > 0) {
      console.log(`[storage] merged ${merged} duplicate student account(s)`);
    }
    return { merged };
  }

  async createUser(insertUser: InsertUser): Promise<User> {
    // Защита от второго тренера
    if (insertUser.role === "trainer") {
      const existing = await this.getTrainer();
      if (existing) {
        throw new Error("Тренер уже существует");
      }
    }
    const rows = await db.insert(users).values({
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
      isVerified: insertUser.isVerified ?? false,
      verificationCode: null,
      password: insertUser.password ?? "",
      mustChangePassword: insertUser.mustChangePassword ?? false,
    }).returning();
    const user = rows[0];
    if (user.role === "student" || user.role === "parent") {
      await this.assignDefaultServiceToUser(user.id);
      return (await this.getUser(user.id))!;
    }
    return user;
  }

  async updateUser(id: string, updates: Partial<User>): Promise<User> {
    const rows = await db.update(users).set(updates).where(eq(users.id, id)).returning();
    if (!rows[0]) throw new Error("Пользователь не найден");
    return rows[0];
  }

  async setWantsIndividualTraining(userId: string, enabled: boolean): Promise<User> {
    return this.updateUser(userId, { wantsIndividualTraining: enabled === true });
  }

  async verifyUser(id: string): Promise<User> {
    return this.updateUser(id, { isVerified: true, verificationCode: null });
  }

  async getChildrenByParent(parentId: string): Promise<User[]> {
    const links = await db.select().from(parentChildren).where(eq(parentChildren.parentId, parentId));
    if (links.length === 0) return [];
    const childIds = links.map((l) => l.childId);
    const rows = await db.select().from(users).where(inArray(users.id, childIds));
    return rows.filter((u) => u.role === "student");
  }

  async getParentsByChild(childId: string): Promise<User[]> {
    const links = await db.select().from(parentChildren).where(eq(parentChildren.childId, childId));
    if (links.length === 0) return [];
    const parentIds = links.map((l) => l.parentId);
    const rows = await db.select().from(users).where(inArray(users.id, parentIds));
    return rows.filter((u) => u.role === "parent");
  }

  async addParentChild(link: InsertParentChild): Promise<ParentChild> {
    const existing = await db.select().from(parentChildren).where(
      and(eq(parentChildren.parentId, link.parentId), eq(parentChildren.childId, link.childId)),
    );
    if (existing[0]) return existing[0];
    const rows = await db.insert(parentChildren).values(link).returning();
    return rows[0];
  }

  async isParentOfChild(parentId: string, childId: string): Promise<boolean> {
    const rows = await db.select().from(parentChildren).where(
      and(eq(parentChildren.parentId, parentId), eq(parentChildren.childId, childId)),
    );
    return rows.length > 0;
  }

  async deleteUser(id: string): Promise<void> {
    const user = await this.getUser(id);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role === "trainer") throw new Error("Нельзя удалить тренера");
    await db.delete(parentChildren).where(
      or(eq(parentChildren.parentId, id), eq(parentChildren.childId, id)),
    );
    // Get all booking IDs for this student so we can nullify FK references in notifications
    const studentBookingRows = await db.select({ id: bookings.id }).from(bookings).where(eq(bookings.studentId, id));
    const studentBookingIds = studentBookingRows.map(r => r.id);

    await db.delete(userConsents).where(eq(userConsents.userId, id));
    // Delete student's own notifications
    await db.delete(notifications).where(eq(notifications.userId, id));
    // Nullify relatedUserId in any notifications referencing this student
    await db.update(notifications).set({ relatedUserId: null }).where(eq(notifications.relatedUserId, id));
    // Nullify relatedBookingId in any notifications referencing this student's bookings (FK constraint)
    if (studentBookingIds.length > 0) {
      await db.update(notifications).set({ relatedBookingId: null }).where(inArray(notifications.relatedBookingId, studentBookingIds));
    }
    // Delete membership and trainer payment records for this student
    await db.delete(membershipPayments).where(eq(membershipPayments.studentId, id));
    await db.delete(trainerPayments).where(eq(trainerPayments.studentId, id));
    // Delete sick periods for this student
    await this.ensureSickPeriodsSchema();
    await db.delete(sickPeriods).where(eq(sickPeriods.studentId, id));
    await db.update(bookings).set({ recurringBookingId: null }).where(eq(bookings.studentId, id));
    await db.delete(recurringBookings).where(eq(recurringBookings.studentId, id));
    await db.delete(bookings).where(eq(bookings.studentId, id));
    await db.delete(users).where(eq(users.id, id));
  }

  // ======================== DOCUMENTS ========================

  async getDocuments(activeOnly = false): Promise<Document[]> {
    const rows = activeOnly
      ? await db.select().from(documents).where(eq(documents.isActive, true)).orderBy(asc(documents.createdAt))
      : await db.select().from(documents).orderBy(asc(documents.createdAt));
    return rows;
  }

  async getDocument(id: string): Promise<Document | undefined> {
    const rows = await db.select().from(documents).where(eq(documents.id, id));
    return rows[0];
  }

  async createDocument(doc: InsertDocument): Promise<Document> {
    await this.ensureServicesAndDocsSchema();
    const rows = await db.insert(documents).values({
      title: doc.title,
      content: doc.content,
      kind: (doc as any).kind ?? "required",
      priceSurchargeRub: (doc as any).priceSurchargeRub ?? null,
      isActive: doc.isActive ?? true,
    }).returning();
    return rows[0];
  }

  async updateDocument(id: string, updates: Partial<Document>): Promise<Document> {
    const rows = await db.update(documents).set(updates).where(eq(documents.id, id)).returning();
    if (!rows[0]) throw new Error("Документ не найден");
    return rows[0];
  }

  async deleteDocument(id: string): Promise<void> {
    const doc = await this.getDocument(id);
    if (!doc) throw new Error("Документ не найден");
    await db.delete(userConsents).where(eq(userConsents.documentId, id));
    await db.delete(documents).where(eq(documents.id, id));
  }

  // ======================== CONSENTS ========================

  async getConsentsByUser(userId: string): Promise<(UserConsent & { document: Document })[]> {
    const rows = await db.select().from(userConsents)
      .innerJoin(documents, eq(userConsents.documentId, documents.id))
      .where(eq(userConsents.userId, userId));
    const mapped = rows.map(r => ({ ...r.user_consents, document: r.documents }));
    const seen = new Set<string>();
    return mapped.filter((row) => {
      if (seen.has(row.documentId)) return false;
      seen.add(row.documentId);
      return true;
    });
  }

  // Batch: fetch consents for multiple users in ONE query
  async getConsentsByUsers(userIds: string[]): Promise<{ userId: string; documentId: string }[]> {
    if (userIds.length === 0) return [];
    const rows = await db.select({ userId: userConsents.userId, documentId: userConsents.documentId })
      .from(userConsents)
      .where(inArray(userConsents.userId, userIds));
    return rows;
  }

  // Batch: fetch parent-child links for multiple parents in ONE query
  async getParentChildLinksForParents(parentIds: string[]): Promise<{ parentId: string; childId: string }[]> {
    if (parentIds.length === 0) return [];
    const rows = await db.select({ parentId: parentChildren.parentId, childId: parentChildren.childId })
      .from(parentChildren)
      .where(inArray(parentChildren.parentId, parentIds));
    return rows;
  }

  async recordConsent(userId: string, documentId: string): Promise<UserConsent> {
    const existing = await db
      .select()
      .from(userConsents)
      .where(and(eq(userConsents.userId, userId), eq(userConsents.documentId, documentId)))
      .limit(1);
    if (existing[0]) return existing[0];

    const rows = await db.insert(userConsents).values({ userId, documentId }).returning();
    return rows[0];
  }

  async getStudentWithConsents(id: string): Promise<StudentWithConsents | undefined> {
    const user = await this.getUser(id);
    if (!user) return undefined;
    const consents = await this.getConsentsByUser(id);
    return { ...user, consents };
  }

  async revokeConsent(userId: string, documentId: string): Promise<boolean> {
    const existing = await db
      .select()
      .from(userConsents)
      .where(and(eq(userConsents.userId, userId), eq(userConsents.documentId, documentId)))
      .limit(1);
    if (!existing[0]) return false;
    await db
      .delete(userConsents)
      .where(and(eq(userConsents.userId, userId), eq(userConsents.documentId, documentId)));
    return true;
  }

  async getTrainerServices(activeOnly = false): Promise<TrainerService[]> {
    await this.ensureServicesAndDocsSchema();
    const rows = activeOnly
      ? await db.select().from(trainerServices).where(eq(trainerServices.isActive, true)).orderBy(asc(trainerServices.sortOrder), asc(trainerServices.name))
      : await db.select().from(trainerServices).orderBy(asc(trainerServices.sortOrder), asc(trainerServices.name));
    return rows;
  }

  async getTrainerService(id: string): Promise<TrainerService | undefined> {
    await this.ensureServicesAndDocsSchema();
    const rows = await db.select().from(trainerServices).where(eq(trainerServices.id, id));
    return rows[0];
  }

  async getDefaultTrainerService(): Promise<TrainerService | undefined> {
    const all = await this.getTrainerServices(true);
    return all.find((s) => s.isDefault) ?? all[0];
  }

  async createTrainerService(data: InsertTrainerService): Promise<TrainerService> {
    await this.ensureServicesAndDocsSchema();
    if (data.isDefault) {
      await db.update(trainerServices).set({ isDefault: false });
    }
    const rows = await db.insert(trainerServices).values({
      name: data.name,
      priceRub: data.priceRub ?? 0,
      isActive: data.isActive ?? true,
      isDefault: data.isDefault ?? false,
      sortOrder: data.sortOrder ?? 0,
    }).returning();
    return rows[0];
  }

  async updateTrainerService(id: string, updates: Partial<TrainerService>): Promise<TrainerService> {
    await this.ensureServicesAndDocsSchema();
    if (updates.isDefault) {
      await db.update(trainerServices).set({ isDefault: false }).where(ne(trainerServices.id, id));
    }
    const rows = await db.update(trainerServices).set(updates).where(eq(trainerServices.id, id)).returning();
    if (!rows[0]) throw new Error("Услуга не найдена");
    return rows[0];
  }

  async deleteTrainerService(id: string): Promise<void> {
    await this.ensureServicesAndDocsSchema();
    const cur = await this.getTrainerService(id);
    if (!cur) throw new Error("Услуга не найдена");
    if (cur.isDefault) throw new Error("Нельзя удалить услугу по умолчанию");
    const active = (await this.getTrainerServices(true)).filter((s) => s.id !== id);
    if (active.length === 0) throw new Error("Должна остаться хотя бы одна активная услуга");
    const fallback = active.find((s) => s.isDefault) ?? active[0];
    await db.update(users).set({ selectedServiceId: fallback.id }).where(eq(users.selectedServiceId, id));
    await db.delete(trainerServices).where(eq(trainerServices.id, id));
  }

  async assignDefaultServiceToUser(userId: string): Promise<void> {
    await this.ensureServicesAndDocsSchema();
    const user = await this.getUser(userId);
    if (!user?.selectedServiceId) {
      const def = await this.getDefaultTrainerService();
      if (def) await db.update(users).set({ selectedServiceId: def.id }).where(eq(users.id, userId));
    }
  }

  async getStudentAccountSummary(studentId: string, todayStr: string): Promise<StudentAccountSummary | undefined> {
    await this.ensureServicesAndDocsSchema();
    const user = await this.getUser(studentId);
    if (!user) return undefined;
    await this.assignDefaultServiceToUser(studentId);
    const refreshed = (await this.getUser(studentId))!;
    const activeDocs = await this.getDocuments(true);
    const consents = await this.getConsentsByUser(studentId);
    const signedDocumentIds = new Set(consents.map((c) => c.documentId));
    // Цена сессии берётся из «Тарифов абонементов» (+ индивидуальная опция), а не из услуг.
    const payStatus = await this.getStudentPaymentStatus(studentId, todayStr);
    const activePay = payStatus.activeTrainerPayment;
    const subCount = activePay?.totalSessions ?? 1;
    const settings = await this.loadSettings();
    let rate = resolveSessionRate(
      settings.pricingTiers,
      settings.individualTrainingPriceRub,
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

  // ======================== TIME SLOTS ========================

  async getTimeSlotById(id: string): Promise<TimeSlot | undefined> {
    const rows = await db.select().from(timeSlots).where(eq(timeSlots.id, id));
    return rows[0] ? normalizeSlot(rows[0]) : undefined;
  }

  async getTimeSlotsByDate(date: string): Promise<TimeSlotWithBookings[]> {
    const slots = await db.select().from(timeSlots).where(eq(timeSlots.date, date)).orderBy(asc(timeSlots.time));
    return this.enrichSlots(slots.map(normalizeSlot));
  }

  async getTimeSlotsByDateRange(startDate: string, endDate: string): Promise<TimeSlotWithBookings[]> {
    const slots = await db.select().from(timeSlots)
      .where(and(gte(timeSlots.date, startDate), lte(timeSlots.date, endDate)))
      .orderBy(asc(timeSlots.date), asc(timeSlots.time));
    return this.enrichSlots(slots.map(normalizeSlot));
  }

  private async enrichSlots(slots: TimeSlot[]): Promise<TimeSlotWithBookings[]> {
    if (slots.length === 0) return [];

    const slotById = new Map(slots.map((slot) => [slot.id, slot]));
    const rows = await db.select({ booking: bookings, student: users }).from(bookings)
      .innerJoin(users, eq(bookings.studentId, users.id))
      .where(inArray(bookings.timeSlotId, Array.from(slotById.keys())));

    const bookedByIds = Array.from(new Set(rows.map((row) => row.booking.bookedBy)));
    const bookedByRows = bookedByIds.length > 0
      ? await db.select().from(users).where(inArray(users.id, bookedByIds))
      : [];
    const bookedByUsers = new Map(bookedByRows.map((user) => [user.id, user]));

    const bySlotId = new Map<string, (BookingWithDetails & { bookingSource: BookingSource })[]>();
    for (const row of rows) {
      const slot = slotById.get(row.booking.timeSlotId);
      if (!slot) continue;
      const bookingWithDetails: BookingWithDetails = {
        ...row.booking,
        student: bookingStudentFromUser(row.student),
        timeSlot: slot,
      };
      const list = bySlotId.get(row.booking.timeSlotId) ?? [];
      list.push({
        ...bookingWithDetails,
        bookingSource: resolveBookingSource(row.booking, bookedByUsers.get(row.booking.bookedBy)),
      });
      bySlotId.set(row.booking.timeSlotId, list);
    }

    return slots.map((slot) => {
      const slotBookings = bySlotId.get(slot.id) ?? [];
      const active = slotBookings.filter((booking) => booking.status !== "cancelled");
      const confirmed = slotBookings.filter((booking) => booking.status === "confirmed");
      return {
        ...slot,
        bookings: active,
        availableSpots: Math.max(0, slot.maxCapacity - confirmed.length),
      };
    });
  }

  private async summarizeMonthDays(dates: string[], slots: TimeSlot[]): Promise<DaySchedule[]> {
    if (slots.length === 0) return dates.map((date) => ({ date, timeSlots: [] }));

    const slotIds = slots.map((slot) => slot.id);
    const rows = await db
      .select({
        id: bookings.id,
        studentId: bookings.studentId,
        timeSlotId: bookings.timeSlotId,
        status: bookings.status,
        bookedBy: bookings.bookedBy,
        createdAt: bookings.createdAt,
      })
      .from(bookings)
      .where(inArray(bookings.timeSlotId, slotIds));

    const bySlotId = new Map<string, any[]>();
    for (const booking of rows) {
      if (booking.status === "cancelled") continue;
      const list = bySlotId.get(booking.timeSlotId) ?? [];
      list.push({
        ...booking,
        notes: null,
        recurringBookingId: null,
        attendanceStatus: null,
        attendanceNote: null,
        attendanceMarkedAt: null,
        consumedTrainerPaymentId: null,
        confirmedAt: null,
        cancelledAt: null,
        student: {
          firstName: "",
          lastName: "",
          phone: "",
          role: "student",
          exemptMembership: false,
          exemptTrainerPayment: false,
          sickUntil: null,
        },
      });
      bySlotId.set(booking.timeSlotId, list);
    }

    const slotsByDate = new Map<string, TimeSlot[]>();
    for (const slot of slots) {
      const list = slotsByDate.get(slot.date) ?? [];
      list.push(slot);
      slotsByDate.set(slot.date, list);
    }

    return dates.map((date) => {
      const daySlots = slotsByDate.get(date) ?? [];
      if (daySlots.length === 0) return { date, timeSlots: [] };

      const openSlots = daySlots.filter((slot) => !slot.isBlocked);
      const visibleSlots = openSlots.length > 0 ? openSlots : daySlots;
      const active = visibleSlots.flatMap((slot) => bySlotId.get(slot.id) ?? []);
      const confirmed = active.filter((booking) => booking.status === "confirmed");
      const capacity = openSlots.reduce((sum, slot) => sum + slot.maxCapacity, 0);
      const representative = visibleSlots[0];
      const manualOrHoliday = daySlots.find((slot) => slot.blockReason === "manual" || slot.blockReason === "holiday");

      return {
        date,
        timeSlots: [
          {
            ...representative,
            id: `summary:${date}`,
            time: "00:00",
            maxCapacity: capacity,
            isManualCapacity: false,
            isBlocked: openSlots.length === 0,
            blockReason: openSlots.length === 0 ? (manualOrHoliday?.blockReason ?? representative.blockReason) : null,
            blockNote: openSlots.length === 0 ? (manualOrHoliday?.blockNote ?? representative.blockNote) : null,
            bookings: active,
            availableSpots: Math.max(0, capacity - confirmed.length),
          },
        ],
      };
    });
  }

  async createTimeSlot(insertTS: InsertTimeSlot): Promise<TimeSlot> {
    const settings = await this.loadSettings();
    const rows = await db.insert(timeSlots).values({
      date: insertTS.date,
      time: insertTS.time,
      maxCapacity: insertTS.maxCapacity || resolveCapacity(settings.weeklyTemplate, settings.defaultCapacity, insertTS.date),
      isManualCapacity: insertTS.isManualCapacity ?? false,
      isBlocked: insertTS.isBlocked ?? false,
      blockReason: insertTS.blockReason ?? null,
      blockNote: insertTS.blockNote ?? null,
    }).returning();
    return normalizeSlot(rows[0]);
  }

  async updateTimeSlot(id: string, updates: Partial<TimeSlot>): Promise<TimeSlot> {
    const rows = await db.update(timeSlots).set(updates).where(eq(timeSlots.id, id)).returning();
    if (!rows[0]) throw new Error("Временной слот не найден");
    return normalizeSlot(rows[0]);
  }

  async generateTimeSlots(date: string): Promise<TimeSlot[]> {
    const settings = await this.loadSettings();
    await this.generateTimeSlotsForDate(date, settings);
    const rows = await db.select().from(timeSlots).where(eq(timeSlots.date, date));
    return rows.map(normalizeSlot);
  }

  private async findSlotsAtHour(date: string, hour: number): Promise<TimeSlot[]> {
    const rows = await db.select().from(timeSlots).where(eq(timeSlots.date, date));
    return rows.filter(s => slotHourFromTime(s.time) === hour).map(normalizeSlot);
  }

  /** Merge duplicate slots for the same date/hour (keeps the one with bookings). */
  private async dedupeTimeSlotsForDate(date: string): Promise<void> {
    const rows = await db.select().from(timeSlots).where(eq(timeSlots.date, date));
    const byHour = new Map<number, TimeSlot[]>();
    for (const raw of rows) {
      const s = normalizeSlot(raw);
      const hour = slotHourFromTime(s.time);
      const list = byHour.get(hour) ?? [];
      list.push(s);
      byHour.set(hour, list);
    }

    for (const group of Array.from(byHour.values())) {
      if (group.length <= 1) continue;

      const scored = await Promise.all(group.map(async (slot: TimeSlot) => {
        const confirmed = await db.select().from(bookings).where(
          and(eq(bookings.timeSlotId, slot.id), eq(bookings.status, "confirmed")),
        );
        const active = await db.select().from(bookings).where(
          and(eq(bookings.timeSlotId, slot.id), ne(bookings.status, "cancelled")),
        );
        return { slot, confirmed: confirmed.length, active: active.length };
      }));

      scored.sort((a, b) => {
        if (b.confirmed !== a.confirmed) return b.confirmed - a.confirmed;
        if (b.active !== a.active) return b.active - a.active;
        if (a.slot.isBlocked !== b.slot.isBlocked) return a.slot.isBlocked ? 1 : -1;
        const aCreated = a.slot.createdAt?.getTime() ?? 0;
        const bCreated = b.slot.createdAt?.getTime() ?? 0;
        return aCreated - bCreated;
      });

      const keeper = scored[0].slot;
      for (const { slot: dup } of scored.slice(1)) {
        await this.mergeDuplicateSlotInto(keeper.id, dup.id);
      }
    }
  }

  private async mergeDuplicateSlotInto(keeperId: string, dupId: string): Promise<void> {
    const keeperRows = await db.select().from(timeSlots).where(eq(timeSlots.id, keeperId));
    const keeper = keeperRows[0];
    if (!keeper) return;

    const dupBookings = await db.select().from(bookings).where(eq(bookings.timeSlotId, dupId));
    for (const b of dupBookings) {
      if (b.status === "cancelled") continue;
      const onKeeper = await db.select().from(bookings).where(
        and(
          eq(bookings.studentId, b.studentId),
          eq(bookings.timeSlotId, keeperId),
          ne(bookings.status, "cancelled"),
        ),
      );
      if (onKeeper.length > 0) {
        if (b.consumedTrainerPaymentId) {
          await this.refundTrainerSession(b.consumedTrainerPaymentId);
        }
        await db.update(bookings).set({
          status: "cancelled",
          cancelledAt: new Date(),
          consumedTrainerPaymentId: null,
        }).where(eq(bookings.id, b.id));
        continue;
      }
      await db.update(bookings).set({ timeSlotId: keeperId }).where(eq(bookings.id, b.id));
    }

    const dupBookingIds = dupBookings.map(b => b.id);
    if (dupBookingIds.length > 0) {
      await db.update(notifications).set({ relatedBookingId: null }).where(inArray(notifications.relatedBookingId, dupBookingIds));
      await db.delete(bookings).where(eq(bookings.timeSlotId, dupId));
    }

    const dupRows = await db.select().from(timeSlots).where(eq(timeSlots.id, dupId));
    const dup = dupRows[0];
    if (dup) {
      const confirmedOnKeeper = (await db.select().from(bookings).where(
        and(eq(bookings.timeSlotId, keeperId), eq(bookings.status, "confirmed")),
      )).length;
      const mergedCapacity = Math.max(keeper.maxCapacity, dup.maxCapacity, confirmedOnKeeper);
      await db.update(timeSlots).set({
        maxCapacity: mergedCapacity,
        isManualCapacity: keeper.isManualCapacity || dup.isManualCapacity,
      }).where(eq(timeSlots.id, keeperId));
    }

    await db.delete(timeSlots).where(eq(timeSlots.id, dupId));
  }

  private async ensureRecurringSlotsForDate(date: string, settings: TrainerSettings, rules?: RecurringBooking[]): Promise<void> {
    await this.ensureRecurringExceptionsSchema();
    const wd = isoWeekday(new Date(date + "T00:00:00"));
    const recurringRules = rules ?? await db.select().from(recurringBookings);
    for (const rule of recurringRules) {
      if (!rule.weekdays.includes(wd)) continue;
      if (date < rule.startDate) continue;
      if (rule.endDate && date > rule.endDate) continue;
      // Do not create/reopen slots outside the weekly template (incl. day off).
      if (!isWorkingHour(settings.weeklyTemplate, date, rule.hour)) continue;
      const slot = await this.ensureSlot(date, rule.hour, settings);
      if (slot.isBlocked && slot.blockReason !== "manual" && slot.blockReason !== "holiday") {
        await db.update(timeSlots).set({
          isBlocked: false,
          blockReason: null,
          blockNote: null,
        }).where(eq(timeSlots.id, slot.id));
      }
    }
  }

  private async generateTimeSlotsForDate(date: string, settings: TrainerSettings): Promise<void> {
    const holidayRows = await db.select().from(holidays).where(eq(holidays.date, date));
    const isHoliday = holidayRows.length > 0;
    const capacity = resolveCapacity(settings.weeklyTemplate, settings.defaultCapacity, date);
    const existingRows = await db.select().from(timeSlots).where(eq(timeSlots.date, date));
    const existingHours = new Set(existingRows.map((slot) => slotHourFromTime(slot.time)));
    const values: InsertTimeSlot[] = [];
    const { startHour, endHour } = getDaySlotHourBounds(settings, date);

    for (let hour = startHour; hour < endHour; hour++) {
      if (existingHours.has(hour)) continue;
      const timeStr = `${hour.toString().padStart(2, "0")}:00`;
      const working = isWorkingHour(settings.weeklyTemplate, date, hour);
      let blockReason: string | null = null;
      if (isHoliday) blockReason = "holiday";
      else if (!working) blockReason = "template";
      values.push({
        date,
        time: timeStr,
        maxCapacity: capacity,
        isManualCapacity: false,
        isBlocked: blockReason !== null,
        blockReason,
      });
    }

    if (values.length > 0) {
      await db.insert(timeSlots).values(values);
    }
  }

  private async ensureSlot(date: string, hour: number, settings: TrainerSettings): Promise<TimeSlot> {
    const timeStr = `${String(hour).padStart(2, "0")}:00`;
    let existing = await this.findSlotsAtHour(date, hour);
    if (existing.length > 1) {
      await this.dedupeTimeSlotsForDate(date);
      existing = await this.findSlotsAtHour(date, hour);
    }
    if (existing.length > 0) return existing[0];
    const holidayRows = await db.select().from(holidays).where(eq(holidays.date, date));
    const isHoliday = holidayRows.length > 0;
    const working = isWorkingHour(settings.weeklyTemplate, date, hour);
    let blockReason: string | null = null;
    if (isHoliday) blockReason = "holiday";
    else if (!working) blockReason = "template";
    const rows = await db.insert(timeSlots).values({
      date,
      time: timeStr,
      maxCapacity: resolveCapacity(settings.weeklyTemplate, settings.defaultCapacity, date),
      isManualCapacity: false,
      isBlocked: blockReason !== null,
      blockReason,
    }).returning();
    return normalizeSlot(rows[0]);
  }

  // ======================== BOOKINGS ========================

  async getBooking(id: string): Promise<BookingWithDetails | undefined> {
    const rows = await db.select().from(bookings)
      .innerJoin(users, eq(bookings.studentId, users.id))
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(eq(bookings.id, id));
    if (!rows[0]) return undefined;
    const { bookings: b, users: u, time_slots: ts } = rows[0];
    return { ...b, student: bookingStudentFromUser(u), timeSlot: normalizeSlot(ts) };
  }

  async getRawBooking(id: string): Promise<Booking | undefined> {
    const rows = await db.select().from(bookings).where(eq(bookings.id, id));
    return rows[0];
  }

  async getBookingsByStudent(studentId: string): Promise<BookingWithDetails[]> {
    const rows = await db.select().from(bookings)
      .innerJoin(users, eq(bookings.studentId, users.id))
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(eq(bookings.studentId, studentId));
    return rows.map(r => ({
      ...r.bookings,
      student: bookingStudentFromUser(r.users),
      timeSlot: normalizeSlot(r.time_slots),
    }));
  }

  async getBookingsByTimeSlot(timeSlotId: string): Promise<BookingWithDetails[]> {
    const rows = await db.select().from(bookings)
      .innerJoin(users, eq(bookings.studentId, users.id))
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(eq(bookings.timeSlotId, timeSlotId));
    return rows.map(r => ({
      ...r.bookings,
      student: bookingStudentFromUser(r.users),
      timeSlot: normalizeSlot(r.time_slots),
    }));
  }

  async listActiveBookings(): Promise<Booking[]> {
    return db.select().from(bookings).where(ne(bookings.status, "cancelled"));
  }

  /** Участники слота (активные записи) — для проверки наложения индивидуальной тренировки. */
  private async slotOccupants(
    timeSlotId: string,
    excludeBookingId?: string,
  ): Promise<SlotParticipant[]> {
    const rows = await db
      .select({ b: bookings, u: users })
      .from(bookings)
      .innerJoin(users, eq(bookings.studentId, users.id))
      .where(and(eq(bookings.timeSlotId, timeSlotId), ne(bookings.status, "cancelled")));
    return rows
      .filter((r) => !excludeBookingId || r.b.id !== excludeBookingId)
      .map((r) => ({
        studentId: r.b.studentId,
        identity: studentIdentityKey(r.u),
        individual: r.u.wantsIndividualTraining === true,
        name: slotParticipantName(r.u),
      }));
  }

  async findIndividualSlotConflict(
    timeSlotId: string,
    candidateStudentId: string,
    excludeBookingId?: string,
  ): Promise<IndividualConflict | null> {
    const candidate = await this.getUser(candidateStudentId);
    const slot = await this.getTimeSlotById(timeSlotId);
    if (!candidate || !slot) return null;
    return findIndividualSlotConflict(
      {
        studentId: candidateStudentId,
        identity: studentIdentityKey(candidate),
        individual: candidate.wantsIndividualTraining === true,
      },
      await this.slotOccupants(timeSlotId, excludeBookingId),
    );
  }

  /** Бросает IndividualSlotConflictError, если индивидуальная тренировка пересекается с чужой записью. */
  private async assertIndividualSlotFree(
    timeSlotId: string,
    candidateStudentId: string,
    excludeBookingId?: string,
  ): Promise<void> {
    const conflict = await this.findIndividualSlotConflict(
      timeSlotId,
      candidateStudentId,
      excludeBookingId,
    );
    if (!conflict) return;
    const slot = await this.getTimeSlotById(timeSlotId);
    throw new IndividualSlotConflictError(
      conflict,
      slot ? formatSlotLabel(slot.date, slot.time) : "",
    );
  }

  async createBooking(insertBooking: InsertBooking): Promise<Booking> {
    const existing = await db.select().from(bookings).where(
      and(
        eq(bookings.studentId, insertBooking.studentId),
        eq(bookings.timeSlotId, insertBooking.timeSlotId),
        ne(bookings.status, "cancelled"),
      ),
    ).limit(1);
    if (existing.length > 0) {
      throw new Error("Ученик уже записан на это время");
    }
    await this.assertIndividualSlotFree(insertBooking.timeSlotId, insertBooking.studentId);

    const status = insertBooking.status || "pending";
    const rows = await db.insert(bookings).values({
      studentId: insertBooking.studentId,
      timeSlotId: insertBooking.timeSlotId,
      status,
      bookedBy: insertBooking.bookedBy,
      notes: insertBooking.notes ?? null,
      recurringBookingId: insertBooking.recurringBookingId ?? null,
      attendanceStatus: null,
      attendanceNote: null,
      attendanceMarkedAt: null,
      consumedTrainerPaymentId: null,
      confirmedAt: status === "confirmed" ? new Date() : null,
      cancelledAt: null,
    }).returning();
    return rows[0];
  }

  async updateBooking(id: string, updates: Partial<Booking>): Promise<Booking> {
    const rows = await db.update(bookings).set(updates).where(eq(bookings.id, id)).returning();
    if (!rows[0]) throw new Error("Запись не найдена");
    return rows[0];
  }

  async confirmBooking(id: string): Promise<Booking> {
    return this.updateBooking(id, { status: "confirmed", confirmedAt: new Date() });
  }

  async cancelBooking(id: string): Promise<Booking> {
    const booking = await this.getRawBooking(id);
    if (!booking) throw new Error("Запись не найдена");

    if (booking.recurringBookingId) {
      const slot = await this.getTimeSlotById(booking.timeSlotId);
      if (slot) {
        const dateStr =
          typeof slot.date === "object" ? localDateStr(slot.date as Date) : String(slot.date);
        await this.addRecurringBookingException(booking.recurringBookingId, dateStr);
      }
    }

    if (booking.consumedTrainerPaymentId) {
      await this.refundTrainerSession(booking.consumedTrainerPaymentId);
    }
    // Ручная отмена: сбрасываем отметку блокировки, чтобы запись не восстановилась автоматически.
    return this.updateBooking(id, { status: "cancelled", cancelledAt: new Date(), consumedTrainerPaymentId: null, cancelSource: null });
  }

  async rescheduleBooking(bookingId: string, newTimeSlotId: string, byRole: "trainer" | "student"): Promise<Booking> {
    const booking = await this.getRawBooking(bookingId);
    if (!booking) throw new Error("Запись не найдена");
    if (booking.status === "cancelled") throw new Error("Нельзя перенести отменённую запись");

    const newSlot = await this.getTimeSlotById(newTimeSlotId);
    if (!newSlot) throw new Error("Слот не найден");
    if (newSlot.isBlocked) throw new Error("Выбранный слот заблокирован");

    const slotStartMs = new Date(`${newSlot.date}T${newSlot.time.slice(0, 5)}:00+03:00`).getTime();
    if (slotStartMs <= Date.now()) throw new Error("Нельзя перенести на прошедшее время");

    const occupiedRows = await db.select().from(bookings).where(
      and(ne(bookings.id, bookingId), eq(bookings.timeSlotId, newTimeSlotId), ne(bookings.status, "cancelled"))
    );
    if (occupiedRows.length >= newSlot.maxCapacity) throw new Error("В выбранном слоте нет свободных мест");

    const existingInNew = await db.select().from(bookings).where(
      and(ne(bookings.id, bookingId), eq(bookings.studentId, booking.studentId), eq(bookings.timeSlotId, newTimeSlotId), ne(bookings.status, "cancelled"))
    );
    if (existingInNew.length > 0) throw new Error("У ученика уже есть запись на этот час");
    await this.assertIndividualSlotFree(newTimeSlotId, booking.studentId, bookingId);

    const newStatus = byRole === "student" && booking.status === "confirmed" ? "pending" : booking.status;
    const newConfirmedAt = newStatus === "pending" ? null : booking.confirmedAt;

    if (booking.recurringBookingId) {
      const oldSlot = await this.getTimeSlotById(booking.timeSlotId);
      if (oldSlot) {
        const dateStr =
          typeof oldSlot.date === "object" ? localDateStr(oldSlot.date as Date) : String(oldSlot.date);
        await this.addRecurringBookingException(booking.recurringBookingId, dateStr);
      }
    }

    return this.updateBooking(bookingId, {
      timeSlotId: newTimeSlotId,
      status: newStatus as Booking["status"],
      confirmedAt: newConfirmedAt,
      recurringBookingId: booking.recurringBookingId ? null : booking.recurringBookingId,
    });
  }

  async markAttendance(bookingId: string, status: AttendanceStatus | null, note: string | null): Promise<Booking> {
    const booking = await this.getRawBooking(bookingId);
    if (!booking) throw new Error("Запись не найдена");

    const wasConsuming = booking.attendanceStatus === "attended" || booking.attendanceStatus === "late";
    const willConsume = status === "attended" || status === "late";
    let consumedId: string | null = booking.consumedTrainerPaymentId ?? null;

    if (wasConsuming && !willConsume && consumedId) {
      await this.refundTrainerSession(consumedId);
      consumedId = null;
    }

    if (willConsume && !consumedId) {
      const slot = await this.getTimeSlotById(booking.timeSlotId);
      if (slot) {
        const sub = await this.findActiveTrainerSubscriptionFor(booking.studentId, slot.date);
        if (sub) {
          consumedId = sub.id;
          await this.consumeTrainerSession(sub.id);
        }
      }
    }

    return this.updateBooking(bookingId, {
      attendanceStatus: status,
      attendanceNote: status ? (note ?? null) : null,
      attendanceMarkedAt: status ? new Date() : null,
      consumedTrainerPaymentId: consumedId,
    });
  }

  async getStudentAttendanceStats(studentId: string): Promise<AttendanceStats> {
    const stats: AttendanceStats = { total: 0, attended: 0, late: 0, excused: 0, noShow: 0, pending: 0 };
    const studentBookings = await db.select().from(bookings).where(eq(bookings.studentId, studentId));
    const nowMs = Date.now();
    for (const booking of studentBookings) {
      if (booking.attendanceStatus) {
        stats.total++;
        if (booking.attendanceStatus === "attended") stats.attended++;
        else if (booking.attendanceStatus === "late") stats.late++;
        else if (booking.attendanceStatus === "excused") stats.excused++;
        else if (booking.attendanceStatus === "no_show") stats.noShow++;
        continue;
      }
      if (booking.status === "confirmed") {
        const slot = await this.getTimeSlotById(booking.timeSlotId);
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
    const todayStr = moscowDateString();
    const fromDate = addDaysToDateStr(todayStr, -Math.max(1, withinDays));
    const rows = await db
      .select({
        bookingId: bookings.id,
        studentId: bookings.studentId,
        firstName: users.firstName,
        lastName: users.lastName,
        sickUntil: users.sickUntil,
        date: timeSlots.date,
        time: timeSlots.time,
      })
      .from(bookings)
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .innerJoin(users, eq(bookings.studentId, users.id))
      .where(
        and(
          eq(bookings.status, "confirmed"),
          isNull(bookings.attendanceStatus),
          gte(timeSlots.date, fromDate),
          lte(timeSlots.date, todayStr),
        ),
      )
      .orderBy(asc(timeSlots.date), asc(timeSlots.time));

    const nowMs = Date.now();
    const result: UnmarkedBooking[] = [];
    for (const row of rows) {
      const dateStr =
        typeof row.date === "object" ? localDateStr(row.date as Date) : String(row.date);
      const timeStr = String(row.time).slice(0, 5);
      const slotMs = new Date(`${dateStr}T${timeStr}:00+03:00`).getTime();
      if (isNaN(slotMs)) continue;
      // Тренировка ещё идёт или не начиналась — это не пропущенная отметка.
      if (slotMs + 60 * 60 * 1000 >= nowMs) continue;
      // Больной ученик — не пропуск: место освобождено до снятия больничного.
      if (row.sickUntil && dateStr <= row.sickUntil) continue;
      const name = [row.firstName, row.lastName].filter(Boolean).join(" ").trim();
      result.push({
        bookingId: row.bookingId,
        studentId: row.studentId,
        studentName: name || "Ученик",
        date: dateStr,
        time: timeStr,
      });
    }
    return result;
  }

  async setStudentSickLeave(studentId: string, sickUntil: string | null, sickNote: string | null, startDate?: string): Promise<{ user: User; affectedCount: number }> {
    const user = await this.getUser(studentId);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role !== "student") throw new Error("Только ученики могут уходить на больничный");

    await this.ensureSickPeriodsSchema();
    const updatedUser = await this.updateUser(studentId, { sickUntil, sickNote: sickUntil ? (sickNote ?? null) : null });

    if (sickUntil) {
      const fromStr = startDate || localDateStr(new Date());
      const existing = await db.select().from(sickPeriods).where(
        and(eq(sickPeriods.studentId, studentId), eq(sickPeriods.startDate, fromStr))
      );
      if (existing.length > 0) {
        await db.update(sickPeriods).set({ endDate: sickUntil }).where(eq(sickPeriods.id, existing[0].id));
      } else {
        await db.insert(sickPeriods).values({ studentId, startDate: fromStr, endDate: sickUntil });
      }
    }

    let affectedCount = 0;
    if (sickUntil) {
      const fromStr = startDate || localDateStr(new Date());
      const studentBookings = await db.select().from(bookings)
        .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
        .where(and(eq(bookings.studentId, studentId), ne(bookings.status, "cancelled")));
      for (const row of studentBookings) {
        const slotDate = typeof row.time_slots.date === 'object' ? localDateStr(row.time_slots.date as any) : String(row.time_slots.date);
        if (slotDate < fromStr || slotDate > sickUntil) continue;
        if (row.bookings.consumedTrainerPaymentId) {
          await this.refundTrainerSession(row.bookings.consumedTrainerPaymentId);
        }
        // Запись НЕ отменяется: ученик остаётся в слоте с пометкой «болен»,
        // место временно может занять другой ученик (запись — только тренером).
        await db.update(bookings).set({
          attendanceStatus: "excused",
          attendanceNote: sickNote ? `Болезнь: ${sickNote}` : "Болезнь",
          attendanceMarkedAt: new Date(),
          consumedTrainerPaymentId: null,
        }).where(eq(bookings.id, row.bookings.id));
        affectedCount++;
      }
    }
    return { user: updatedUser, affectedCount };
  }

  // ======================== NOTIFICATIONS ========================

  async getNotificationsByUser(userId: string, limit: number = 50): Promise<Notification[]> {
    return db.select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt)).limit(limit);
  }

  async getNotification(id: string): Promise<Notification | undefined> {
    const rows = await db.select().from(notifications).where(eq(notifications.id, id));
    return rows[0];
  }

  async createNotification(insertNotification: InsertNotification): Promise<Notification> {
    const rows = await db.insert(notifications).values({
      userId: insertNotification.userId,
      type: insertNotification.type,
      title: insertNotification.title,
      message: insertNotification.message,
      isRead: false,
      relatedBookingId: insertNotification.relatedBookingId ?? null,
      relatedUserId: (insertNotification as any).relatedUserId ?? null,
    }).returning();
    return rows[0];
  }

  // ======================== PAYMENT REPORTS (student «I paid») ========================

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
    await this.ensurePaymentReportsSchema();
    await db.execute(drizzleSql`
      INSERT INTO payment_reports (user_id, kind, amount_rub, count, qr_name, note)
      VALUES (${userId}, ${input.kind}, ${input.amountRub ?? null}, ${input.count ?? null}, ${input.qrName ?? null}, ${input.note ?? null})
    `);
  }

  async getLatestPaymentReports(userId: string): Promise<PaymentReport[]> {
    await this.ensurePaymentReportsSchema();
    const result = await db.execute<{
      id: string;
      user_id: string;
      kind: string;
      amount_rub: number | null;
      count: number | null;
      qr_name: string | null;
      note: string | null;
      created_at: Date;
      confirmed_at: Date | null;
    }>(drizzleSql`
      SELECT id, user_id, kind, amount_rub, count, qr_name, note, created_at, confirmed_at
      FROM payment_reports
      WHERE user_id = ${userId}
      ORDER BY created_at DESC
    `);
    const rows = result.rows ?? [];
    const latestByKey = new Map<string, PaymentReport>();
    for (const r of rows) {
      const report: PaymentReport = {
        id: r.id,
        userId: r.user_id,
        kind: r.kind === "hall" ? "hall" : "trainer",
        amountRub: r.amount_rub,
        count: r.count,
        qrName: r.qr_name,
        note: r.note,
        createdAt: new Date(r.created_at),
        confirmedAt: r.confirmed_at ? new Date(r.confirmed_at) : null,
      };
      const key = report.kind === "hall" ? `hall:${report.qrName ?? ""}` : "trainer";
      if (!latestByKey.has(key)) latestByKey.set(key, report);
    }
    return Array.from(latestByKey.values()).map((report) => ({
      ...report,
      trainerConfirmed: report.confirmedAt != null,
    }));
  }

  async confirmPaymentReports(studentId: string, kind: "hall" | "trainer"): Promise<void> {
    await this.ensurePaymentReportsSchema();
    await db.execute(drizzleSql`
      UPDATE payment_reports
      SET confirmed_at = now()
      WHERE user_id = ${studentId} AND kind = ${kind} AND confirmed_at IS NULL
    `);
  }

  async wasReminderSentRecently(
    userId: string,
    type: string,
    title: string,
    relatedBookingId: string | null,
    withinMinutes: number,
    message?: string, // Optional: also check by message content for stricter dedup
  ): Promise<boolean> {
    const cutoff = new Date(Date.now() - withinMinutes * 60_000);
    const conditions = [
      eq(notifications.userId, userId),
      eq(notifications.type, type),
      eq(notifications.title, title),
      gte(notifications.createdAt, cutoff),
    ];
    if (relatedBookingId) {
      conditions.push(eq(notifications.relatedBookingId, relatedBookingId));
    }
    // Also check by message to prevent duplicates when relatedBookingId varies
    // but the notification content is the same (e.g., "Тренировка через 1 час")
    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(...conditions))
      .limit(1);
    if (rows.length > 0) return true;
    
    // Stricter dedup: if message is provided, check for exact message match
    // This prevents duplicates when title is generic but message content is identical
    if (message) {
      const messageRows = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(and(
          eq(notifications.userId, userId),
          eq(notifications.type, type),
          eq(notifications.message, message),
          gte(notifications.createdAt, cutoff),
        ))
        .limit(1);
      if (messageRows.length > 0) return true;
    }
    
    return false;
  }

  async markNotificationAsRead(id: string): Promise<Notification> {
    const rows = await db.update(notifications).set({ isRead: true }).where(eq(notifications.id, id)).returning();
    if (!rows[0]) throw new Error("Notification not found");
    return rows[0];
  }

  async markAllNotificationsAsRead(userId: string): Promise<number> {
    const result = await db.update(notifications).set({ isRead: true })
      .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
    return (result as any).rowCount ?? 0;
  }

  async deleteReadNotifications(userId: string): Promise<number> {
    const result = await db.delete(notifications).where(and(eq(notifications.userId, userId), eq(notifications.isRead, true)));
    return (result as any).rowCount ?? 0;
  }

  async deleteReadNotificationsOlderThan(cutoff: Date): Promise<number> {
    // Delete read reminder notifications older than cutoff
    // This reduces database size and improves performance
    const result = await db.delete(notifications)
      .where(and(
        eq(notifications.isRead, true),
        lt(notifications.createdAt, cutoff),
        // Only delete reminder-type notifications (not booking requests, etc.)
        or(
          eq(notifications.type, "training_reminder"),
          eq(notifications.type, "trainer_training_reminder"),
          eq(notifications.type, "cv_expiry_reminder"),
          eq(notifications.type, "trainer_subscription_reminder"),
          eq(notifications.type, "birthday_reminder"),
        ),
      ));
    return (result as any).rowCount ?? 0;
  }

  async markBookingNotificationsAsRead(bookingId: string): Promise<number> {
    const result = await db.update(notifications)
      .set({ isRead: true })
      .where(and(eq(notifications.relatedBookingId, bookingId), eq(notifications.isRead, false)));
    return (result as any).rowCount ?? 0;
  }

  async markNewStudentNotificationsAsRead(trainerId: string, studentId: string): Promise<number> {
    const result = await db.update(notifications)
      .set({ isRead: true })
      .where(and(
        eq(notifications.userId, trainerId),
        eq(notifications.type, "new_student"),
        eq(notifications.relatedUserId, studentId),
        eq(notifications.isRead, false),
      ));
    return (result as any).rowCount ?? 0;
  }

  // ======================== ANALYTICS ========================

  async getStudentsList(includeInactive = false): Promise<User[]> {
    const roleFilter = or(eq(users.role, "student"), and(eq(users.role, "parent"), eq(users.isAlsoStudent, true)));
    return includeInactive
      ? await db.select().from(users).where(roleFilter).orderBy(asc(users.createdAt))
      : await db.select().from(users).where(and(roleFilter, eq(users.isActive, true))).orderBy(asc(users.createdAt));
  }

  async setUserActiveStatus(id: string, isActive: boolean, resetCv = false): Promise<User> {
    const user = await this.getUser(id);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role === "trainer") throw new Error("Нельзя изменить статус тренера");
    const today = localDateStr(new Date());
    return this.updateUser(id, { isActive, cvRestartDate: resetCv && isActive ? today : user.cvRestartDate });
  }

  async approveStudent(id: string): Promise<User> {
    const user = await this.getUser(id);
    if (!user) throw new Error("Пользователь не найден");
    return this.updateUser(id, { isPendingApproval: false });
  }

  async markWelcomeShown(userId: string): Promise<User> {
    return this.updateUser(userId, { welcomeShown: true });
  }

  async getTrainer(): Promise<User | undefined> {
    const rows = await db.select().from(users).where(eq(users.role, "trainer")).limit(1);
    return rows[0];
  }

  private introductoryColumnReady = false;

  private async ensureIntroductoryColumn(): Promise<void> {
    if (this.introductoryColumnReady) return;
    try {
      await db.execute(drizzleSql`ALTER TABLE time_slots ADD COLUMN IF NOT EXISTS is_introductory boolean NOT NULL DEFAULT false`);
      console.log("[storage] is_introductory column ensured");
    } catch (err) {
      console.error("[storage] ensureIntroductoryColumn error:", err);
    }
    this.introductoryColumnReady = true;
  }

  async getScheduleForDate(date: string): Promise<DaySchedule> {
    await this.ensureIntroductoryColumn();
    const settings = await this.loadSettings();
    await this.ensureRecurringSlotsForDate(date, settings);
    const existing = await db.select().from(timeSlots).where(eq(timeSlots.date, date)).limit(1);
    if (existing.length === 0) {
      await this.generateTimeSlotsForDate(date, settings);
    }
    await this.repairScheduleIntegrity(date);
    const slotRows = await db.select().from(timeSlots).where(eq(timeSlots.date, date)).orderBy(asc(timeSlots.time));
    const enriched = await this.enrichSlots(slotRows.map(normalizeSlot));
    return { date, timeSlots: enriched };
  }

  async getScheduleForWeek(startDate: string): Promise<DaySchedule[]> {
    const start = new Date(startDate);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    return this.getScheduleForDateRange(localDateStr(start), localDateStr(end));
  }

  private async getScheduleForDateRange(startDate: string, endDate: string, summary = false): Promise<DaySchedule[]> {
    const dates = eachDateInRange(startDate, endDate).map(localDateStr);
    const settings = await this.loadSettings();
    // Load recurring rules once for the entire date range to avoid N queries
    const allRecurringRules = await db.select().from(recurringBookings);
    const existingDates = await db
      .selectDistinct({ date: timeSlots.date })
      .from(timeSlots)
      .where(inArray(timeSlots.date, dates));
    const existingDateSet = new Set(
      existingDates.map((row) =>
        typeof row.date === "object" ? localDateStr(row.date as Date) : String(row.date),
      ),
    );
    for (const date of dates) {
      await this.ensureRecurringSlotsForDate(date, settings, allRecurringRules);
      if (!existingDateSet.has(date)) {
        await this.generateTimeSlotsForDate(date, settings);
      }
    }

    const rangeSlots = await db.select().from(timeSlots)
      .where(and(gte(timeSlots.date, startDate), lte(timeSlots.date, endDate)))
      .orderBy(asc(timeSlots.date), asc(timeSlots.time));
    if (summary) {
      return this.summarizeMonthDays(dates, rangeSlots.map(normalizeSlot));
    }
    const enrichedSlots = summary
      ? []
      : await this.enrichSlots(rangeSlots.map(normalizeSlot));
    const byDate = new Map<string, TimeSlotWithBookings[]>();
    for (const slot of enrichedSlots) {
      const list = byDate.get(slot.date) ?? [];
      list.push(slot);
      byDate.set(slot.date, list);
    }
    return dates.map((date) => ({ date, timeSlots: byDate.get(date) ?? [] }));
  }

  async getScheduleForMonth(year: number, month: number): Promise<DaySchedule[]> {
    const daysInMonth = new Date(year, month, 0).getDate();
    const startDate = localDateStr(new Date(year, month - 1, 1));
    const endDate = localDateStr(new Date(year, month - 1, daysInMonth));
    return this.getScheduleForDateRange(startDate, endDate);
  }

  async getScheduleSummaryForMonth(year: number, month: number): Promise<DaySchedule[]> {
    const daysInMonth = new Date(year, month, 0).getDate();
    const startDate = localDateStr(new Date(year, month - 1, 1));
    const endDate = localDateStr(new Date(year, month - 1, daysInMonth));
    return this.getScheduleForDateRange(startDate, endDate, true);
  }

  // ======================== RECURRING BOOKINGS ========================

  async getRecurringBookingsByStudent(studentId: string): Promise<RecurringBooking[]> {
    return db.select().from(recurringBookings).where(eq(recurringBookings.studentId, studentId)).orderBy(asc(recurringBookings.createdAt));
  }

  async getRecurringBookingsForIdentity(studentId: string): Promise<RecurringBooking[]> {
    const student = await this.getUser(studentId);
    if (!student) return [];
    const identity = studentIdentityKey(student);
    const rules = await db.select().from(recurringBookings).orderBy(asc(recurringBookings.createdAt));
    const matches: RecurringBooking[] = [];
    for (const rule of rules) {
      const user = await this.getUser(rule.studentId);
      if (user && studentIdentityKey(user) === identity) matches.push(rule);
    }
    return matches;
  }

  async getRecurringBooking(id: string): Promise<RecurringBooking | undefined> {
    const rows = await db.select().from(recurringBookings).where(eq(recurringBookings.id, id));
    return rows[0];
  }

  async createRecurringBooking(rule: InsertRecurringBooking): Promise<RecurringBooking> {
    const rows = await db.insert(recurringBookings).values({
      studentId: rule.studentId,
      weekdays: rule.weekdays,
      hour: rule.hour,
      startDate: rule.startDate,
      endDate: rule.endDate ?? null,
      createdBy: rule.createdBy,
    }).returning();
    return rows[0];
  }

  async deleteRecurringBooking(id: string): Promise<{ cancelledCount: number }> {
    const rule = await this.getRecurringBooking(id);
    if (!rule) throw new Error("Recurring booking not found");
    const today = localDateStr(new Date());

    const linked = await db
      .select({ booking: bookings, slot: timeSlots })
      .from(bookings)
      .leftJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(eq(bookings.recurringBookingId, id));

    let cancelled = 0;
    for (const { booking, slot } of linked) {
      const slotDate = slot
        ? typeof slot.date === "object"
          ? localDateStr(slot.date as Date)
          : String(slot.date)
        : "1970-01-01";
      if (booking.status !== "cancelled" && slotDate >= today) {
        await this.cancelBooking(booking.id);
        cancelled++;
      }
    }

    await db.update(bookings).set({ recurringBookingId: null }).where(eq(bookings.recurringBookingId, id));
    await db.execute(
      drizzleSql`UPDATE bookings SET recurring_booking_id = NULL WHERE recurring_booking_id = ${id}`,
    );
    await db.delete(recurringBookings).where(eq(recurringBookings.id, id));
    return { cancelledCount: cancelled };
  }

  async getRecurringBookingExceptions(recurringBookingId: string): Promise<string[]> {
    await this.ensureRecurringExceptionsSchema();
    const rows = await db
      .select({ date: recurringBookingExceptions.date })
      .from(recurringBookingExceptions)
      .where(eq(recurringBookingExceptions.recurringBookingId, recurringBookingId))
      .orderBy(asc(recurringBookingExceptions.date));
    return rows.map((r) => r.date);
  }

  async addRecurringBookingException(recurringBookingId: string, date: string): Promise<void> {
    await this.ensureRecurringExceptionsSchema();
    const existing = await db
      .select({ id: recurringBookingExceptions.id })
      .from(recurringBookingExceptions)
      .where(
        and(
          eq(recurringBookingExceptions.recurringBookingId, recurringBookingId),
          eq(recurringBookingExceptions.date, date),
        ),
      );
    if (existing.length > 0) return;
    await db.insert(recurringBookingExceptions).values({ recurringBookingId, date });
  }

  async removeRecurringBookingException(recurringBookingId: string, date: string): Promise<void> {
    await this.ensureRecurringExceptionsSchema();
    await db
      .delete(recurringBookingExceptions)
      .where(
        and(
          eq(recurringBookingExceptions.recurringBookingId, recurringBookingId),
          eq(recurringBookingExceptions.date, date),
        ),
      );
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
    const booking = await this.getRawBooking(bookingId);
    if (!booking || booking.status !== "confirmed" || !booking.recurringBookingId) return;
    if (booking.consumedTrainerPaymentId) {
      await this.refundTrainerSession(booking.consumedTrainerPaymentId);
    }
    await this.updateBooking(bookingId, {
      status: "cancelled",
      cancelledAt: new Date(),
      consumedTrainerPaymentId: null,
    });
  }

  private async cancelRecurringBookingsWithoutMembership(untilDate: string): Promise<void> {
    const today = localDateStr(new Date());
    const rows = await db
      .select({ booking: bookings, slot: timeSlots })
      .from(bookings)
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(
        and(
          drizzleSql`${bookings.recurringBookingId} IS NOT NULL`,
          eq(bookings.status, "confirmed"),
          gte(timeSlots.date, today),
          lte(timeSlots.date, untilDate),
        ),
      );

    for (const { booking, slot } of rows) {
      const dateStr =
        typeof slot.date === "object" ? localDateStr(slot.date as Date) : String(slot.date);
      if (!(await this.studentHasMembershipForDate(booking.studentId, dateStr))) {
        await this.releaseRecurringBookingForMissingMembership(booking.id);
      }
    }
  }

  private async studentHasActiveBookingAtHour(
    studentId: string,
    dateStr: string,
    hour: number,
  ): Promise<boolean> {
    const student = await this.getUser(studentId);
    if (!student) return false;
    const identity = studentIdentityKey(student);
    const daySlots = await db.select().from(timeSlots).where(eq(timeSlots.date, dateStr));
    for (const raw of daySlots) {
      const slot = normalizeSlot(raw);
      if (slotHourFromTime(slot.time) !== hour) continue;
      const active = await db
        .select({ booking: bookings, user: users })
        .from(bookings)
        .innerJoin(users, eq(bookings.studentId, users.id))
        .where(
          and(eq(bookings.timeSlotId, slot.id), ne(bookings.status, "cancelled")),
        );
      for (const row of active) {
        if (studentIdentityKey(row.user) === identity) return true;
      }
    }
    return false;
  }

  private bookingKeepPriority(b: Booking): number {
    if (b.recurringBookingId) return 0;
    if (b.status === "confirmed") return 1;
    return 2;
  }

  private async cancelDuplicateBooking(duplicate: Booking): Promise<void> {
    if (duplicate.consumedTrainerPaymentId) {
      await this.refundTrainerSession(duplicate.consumedTrainerPaymentId);
    }
    await this.updateBooking(duplicate.id, {
      status: "cancelled",
      cancelledAt: new Date(),
      consumedTrainerPaymentId: null,
    });
  }

  private async dedupeDuplicateStudentSlotBookings(): Promise<void> {
    const active = await db
      .select()
      .from(bookings)
      .where(ne(bookings.status, "cancelled"));
    const groups = new Map<string, typeof active>();
    for (const booking of active) {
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
        await this.cancelDuplicateBooking(duplicate);
      }
    }
  }

  private async dedupeDuplicateStudentHourBookings(date: string): Promise<void> {
    const rows = await db
      .select({ booking: bookings, slot: timeSlots, user: users })
      .from(bookings)
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .innerJoin(users, eq(bookings.studentId, users.id))
      .where(and(ne(bookings.status, "cancelled"), eq(timeSlots.date, date)));

    const groups = new Map<string, Array<(typeof rows)[number]>>();
    for (const row of rows) {
      const dateStr =
        typeof row.slot.date === "object"
          ? localDateStr(row.slot.date as Date)
          : String(row.slot.date);
      const hour = slotHourFromTime(row.slot.time);
      const identity = studentIdentityKey(row.user);
      const key = `${identity}:${dateStr}:${hour}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    for (const list of Array.from(groups.values())) {
      if (list.length <= 1) continue;
      list.sort(
        (a, b) =>
          this.bookingKeepPriority(a.booking) - this.bookingKeepPriority(b.booking) ||
          (a.booking.createdAt?.getTime() ?? 0) - (b.booking.createdAt?.getTime() ?? 0) ||
          a.booking.id.localeCompare(b.booking.id),
      );
      for (const { booking: duplicate } of list.slice(1)) {
        await this.cancelDuplicateBooking(duplicate);
      }
    }
  }

  private async repairScheduleIntegrity(date: string): Promise<void> {
    await this.dedupeTimeSlotsForDate(date);
    await this.dedupeDuplicateStudentHourBookings(date);
    await this.dedupeDuplicateStudentSlotBookings();
  }

  private async repairAllScheduleIntegrity(): Promise<void> {
    const slotDates = await db.select({ date: timeSlots.date }).from(timeSlots);
    const dates = new Set(
      slotDates.map((r) =>
        typeof r.date === "object" ? localDateStr(r.date as Date) : String(r.date),
      ),
    );
    for (const date of Array.from(dates)) {
      await this.dedupeTimeSlotsForDate(date);
      await this.dedupeDuplicateStudentHourBookings(date);
    }
    await this.dedupeDuplicateStudentSlotBookings();
  }

  async materializeRecurringBookings(
    untilDate: string,
  ): Promise<{ created: number; skipped: number; conflicts: RecurringIndividualConflictNotice[] }> {
    await this.ensureRecurringExceptionsSchema();
    this.recurringMembershipCache.clear();
    await this.dedupeDuplicateStudentSlotBookings();
    const settings = await this.loadSettings();
    const rules = await db.select().from(recurringBookings);
    let created = 0;
    let skipped = 0;
    const conflicts: RecurringIndividualConflictNotice[] = [];
    const today = localDateStr(new Date());
    const preparedDates = new Set<string>();
    for (const rule of rules) {
      const ruleStudent = await this.getUser(rule.studentId);
      const start = rule.startDate > today ? rule.startDate : today;
      const end = rule.endDate && rule.endDate < untilDate ? rule.endDate : untilDate;
      if (start > end) continue;
      const dates = eachDateInRange(start, end);
      for (const d of dates) {
        const wd = isoWeekday(d);
        if (!rule.weekdays.includes(wd)) continue;
        const dateStr = localDateStr(d);
        const excepted = await db
          .select({ id: recurringBookingExceptions.id })
          .from(recurringBookingExceptions)
          .where(
            and(
              eq(recurringBookingExceptions.recurringBookingId, rule.id),
              eq(recurringBookingExceptions.date, dateStr),
            ),
          );
        if (excepted.length > 0) { skipped++; continue; }
        // Пропускаем даты, когда ученик на больничном
        if (ruleStudent?.sickUntil && dateStr <= ruleStudent.sickUntil) {
          skipped++;
          continue;
        }
        if (!preparedDates.has(dateStr)) {
          await this.dedupeTimeSlotsForDate(dateStr);
          await this.ensureRecurringSlotsForDate(dateStr, settings);
          preparedDates.add(dateStr);
        }
        if (!isWorkingHour(settings.weeklyTemplate, dateStr, rule.hour)) {
          skipped++;
          continue;
        }
        let slot = await this.ensureSlot(dateStr, rule.hour, settings);
        if (slot.isBlocked && slot.blockReason !== "manual" && slot.blockReason !== "holiday") {
          await db.update(timeSlots).set({
            isBlocked: false,
            blockReason: null,
            blockNote: null,
          }).where(eq(timeSlots.id, slot.id));
          slot = { ...slot, isBlocked: false, blockReason: null, blockNote: null };
        }
        if (slot.isBlocked) { skipped++; continue; }
        // Already has active booking for this rule on this slot?
        const anyForRule = await db.select().from(bookings).where(
          and(
            eq(bookings.recurringBookingId, rule.id),
            eq(bookings.timeSlotId, slot.id),
            ne(bookings.status, "cancelled"),
          ),
        );
        if (anyForRule.length > 0) continue;
        if (await this.studentHasActiveBookingAtHour(rule.studentId, dateStr, rule.hour)) {
          skipped++;
          continue;
        }
        // Slot full?
        const confirmed = await db.select().from(bookings).where(
          and(eq(bookings.timeSlotId, slot.id), eq(bookings.status, "confirmed"))
        );
        if (confirmed.length >= slot.maxCapacity) { skipped++; continue; }
        const dupActive = await db.select().from(bookings).where(
          and(
            eq(bookings.studentId, rule.studentId),
            eq(bookings.timeSlotId, slot.id),
            ne(bookings.status, "cancelled"),
          ),
        );
        if (dupActive.length > 0) {
          skipped++;
          continue;
        }
        // В слоте уже индивидуальная тренировка — постоянную не подсаживаем,
        // иначе наложение уйдёт в расписание молча.
        const individualConflict = await this.findIndividualSlotConflict(slot.id, rule.studentId);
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
        try {
          await db.insert(bookings).values({
            studentId: rule.studentId,
            timeSlotId: slot.id,
            status: "confirmed",
            bookedBy: rule.createdBy,
            notes: "Постоянная запись",
            recurringBookingId: rule.id,
            confirmedAt: new Date(),
          });
          created++;
        } catch {
          skipped++;
        }
      }
    }
    await this.dedupeDuplicateStudentSlotBookings();
    return { created, skipped, conflicts };
  }

  // ======================== SLOT BLOCKING ========================

  async blockSlot(
    timeSlotId: string,
    blocked: boolean,
    blockNote?: string | null,
  ): Promise<{ slot: TimeSlot; cancelledBookings: Booking[]; restoredBookings: Booking[] }> {
    const slot = await this.getTimeSlotById(timeSlotId);
    if (!slot) throw new Error("Временной слот не найден");
    const updated = await this.updateTimeSlot(timeSlotId, {
      isBlocked: blocked,
      blockReason: blocked ? "manual" : null,
      blockNote: blocked ? (blockNote ?? null) : null,
    });
    const cancelled: Booking[] = [];
    if (blocked) {
      const activeBookings = await db.select().from(bookings).where(
        and(eq(bookings.timeSlotId, timeSlotId), ne(bookings.status, "cancelled"))
      );
      for (const b of activeBookings) {
        const c = await this.updateBooking(b.id, {
          status: "cancelled",
          cancelledAt: new Date(),
          cancelSource: BOOKING_CANCEL_SOURCE_BLOCK,
        });
        cancelled.push(c);
      }
      return { slot: updated, cancelledBookings: cancelled, restoredBookings: [] };
    }
    // Блокировку сняли — возвращаем то, что отменила именно она.
    const restored = await this.restoreBlockCancelledBookings(timeSlotId);
    return { slot: updated, cancelledBookings: cancelled, restoredBookings: restored };
  }

  /**
   * Возвращает записи, отменённые блокировкой расписания (cancel_source = "block").
   * Ручные отмены ученика/тренера не трогаются.
   * Запись не восстанавливается, если слот снова закрыт или уже прошёл,
   * ученик на больничном, у него есть другая запись на этот день,
   * слот заполнен или ему мешает индивидуальная тренировка.
   */
  private async restoreBlockCancelledBookings(timeSlotId: string): Promise<Booking[]> {
    await this.ensureBookingCancelSourceSchema();
    const current = await this.getTimeSlotById(timeSlotId);
    if (!current || current.isBlocked) return [];

    const dateStr =
      typeof current.date === "object" ? localDateStr(current.date as Date) : String(current.date);
    const hour = slotHourFromTime(current.time);
    const slotStartMs = new Date(`${dateStr}T${String(hour).padStart(2, "0")}:00:00+03:00`).getTime();
    if (Number.isNaN(slotStartMs) || slotStartMs <= Date.now()) return [];

    const rows = await db.select().from(bookings).where(
      and(
        eq(bookings.timeSlotId, timeSlotId),
        eq(bookings.status, "cancelled"),
        eq(bookings.cancelSource, BOOKING_CANCEL_SOURCE_BLOCK),
      ),
    ).orderBy(asc(bookings.createdAt));

    const restored: Booking[] = [];
    for (const b of rows) {
      const student = await this.getUser(b.studentId);
      if (!student) continue;
      if (student.sickUntil && dateStr <= student.sickUntil) continue;
      // То же правило, что при записи: не больше одной тренировки в день.
      if (await this.studentHasActiveBookingOnDate(b.studentId, dateStr)) continue;
      const confirmed = await db.select().from(bookings).where(
        and(eq(bookings.timeSlotId, timeSlotId), eq(bookings.status, "confirmed")),
      );
      if (confirmed.length >= (current.maxCapacity ?? 1)) continue;
      if (await this.findIndividualSlotConflict(timeSlotId, b.studentId, b.id)) continue;

      const r = await this.updateBooking(b.id, {
        status: b.confirmedAt ? "confirmed" : "pending",
        cancelledAt: null,
        cancelSource: null,
      });
      restored.push(r);
    }
    return restored;
  }

  /** Есть ли у ученика активная запись на указанный день (другая слот-запись). */
  private async studentHasActiveBookingOnDate(studentId: string, dateStr: string): Promise<boolean> {
    const rows = await db
      .select({ id: bookings.id })
      .from(bookings)
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(
        and(
          eq(bookings.studentId, studentId),
          eq(timeSlots.date, dateStr),
          ne(bookings.status, "cancelled"),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  private async cancelBookingsOnSlot(
    timeSlotId: string,
    cancelSource: string = BOOKING_CANCEL_SOURCE_BLOCK,
  ): Promise<Booking[]> {
    const activeBookings = await db.select().from(bookings).where(
      and(eq(bookings.timeSlotId, timeSlotId), ne(bookings.status, "cancelled"))
    );
    const cancelled: Booking[] = [];
    for (const b of activeBookings) {
      const c = await this.updateBooking(b.id, {
        status: "cancelled",
        cancelledAt: new Date(),
        cancelSource,
      });
      cancelled.push(c);
    }
    return cancelled;
  }

  /** Remove slot outside working hours; cancels active bookings or deletes cancelled history first. */
  private async removeOutOfRangeSlot(slot: TimeSlot): Promise<Booking[]> {
    if (slot.blockReason === "manual") return [];

    const hasActive = await db.select().from(bookings).where(
      and(eq(bookings.timeSlotId, slot.id), ne(bookings.status, "cancelled"))
    );
    if (hasActive.length > 0) {
      if (slot.isBlocked) return [];
      // Отмена из-за рабочих часов, а не из-за отпуска: не восстанавливать автоматически.
      const cancelled = await this.cancelBookingsOnSlot(slot.id, "template");
      await db.update(timeSlots).set({ isBlocked: true, blockReason: "template" }).where(eq(timeSlots.id, slot.id));
      return cancelled;
    }

    const slotBookingRows = await db.select({ id: bookings.id }).from(bookings).where(eq(bookings.timeSlotId, slot.id));
    const slotBookingIds = slotBookingRows.map(r => r.id);
    if (slotBookingIds.length > 0) {
      await db.update(notifications).set({ relatedBookingId: null }).where(inArray(notifications.relatedBookingId, slotBookingIds));
      await db.delete(bookings).where(eq(bookings.timeSlotId, slot.id));
    }
    await db.delete(timeSlots).where(eq(timeSlots.id, slot.id));
    return [];
  }

  async blockDate(
    date: string,
    blocked: boolean,
    blockNote?: string | null,
  ): Promise<{ slots: TimeSlot[]; cancelledBookings: Booking[]; restoredBookings: Booking[] }> {
    const settings = await this.loadSettings();
    for (let h = settings.dayStartHour; h < settings.dayEndHour; h++) {
      await this.ensureSlot(date, h, settings);
    }
    const daySlots = await db.select().from(timeSlots).where(eq(timeSlots.date, date));
    const allSlots: TimeSlot[] = [];
    const allCancelled: Booking[] = [];
    const allRestored: Booking[] = [];
    for (const s of daySlots) {
      const r = await this.blockSlot(s.id, blocked, blockNote);
      allSlots.push(r.slot);
      allCancelled.push(...r.cancelledBookings);
      allRestored.push(...r.restoredBookings);
    }
    return { slots: allSlots, cancelledBookings: allCancelled, restoredBookings: allRestored };
  }

  async blockDateRange(
    startDate: string,
    endDate: string,
    blocked: boolean,
    blockNote?: string | null,
  ): Promise<{ slots: TimeSlot[]; cancelledBookings: Booking[]; restoredBookings: Booking[] }> {
    await this.ensureBlockedPeriodsSchema();
    await this.ensureBookingCancelSourceSchema();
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
      await db.insert(blockedPeriods).values({ startDate, endDate });
    } else {
      await db.delete(blockedPeriods).where(
        and(eq(blockedPeriods.startDate, startDate), eq(blockedPeriods.endDate, endDate)),
      );
    }
    return {
      slots: allSlots,
      cancelledBookings: allCancelled,
      restoredBookings: allRestored,
    };
  }

  async getBlockedPeriods(): Promise<BlockedPeriod[]> {
    await this.ensureBlockedPeriodsSchema();
    const today = localDateStr(new Date());
    const rows = await db
      .select()
      .from(blockedPeriods)
      .where(gte(blockedPeriods.endDate, today))
      .orderBy(asc(blockedPeriods.startDate), asc(blockedPeriods.createdAt));
    return rows.map((r) => ({
      id: r.id,
      startDate: r.startDate,
      endDate: r.endDate,
      daysCount: eachDateInRange(r.startDate, r.endDate).length,
    }));
  }

  // ======================== TRAINER SETTINGS ========================

  async updateTrainerSettings(updates: TrainerSettingsUpdate): Promise<{ settings: TrainerSettings; cancelledCount: number }> {
    const current = await this.loadSettings();
    const next: TrainerSettings = {
      ...current,
      dayStartHour: updates.dayStartHour ?? current.dayStartHour,
      dayEndHour: updates.dayEndHour ?? current.dayEndHour,
      weeklyTemplate: updates.weeklyTemplate
        ? { ...current.weeklyTemplate, ...updates.weeklyTemplate }
        : current.weeklyTemplate,
      cancelDeadlineHours: updates.cancelDeadlineHours ?? current.cancelDeadlineHours,
      bookingDeadlineHours: updates.bookingDeadlineHours ?? current.bookingDeadlineHours,
      defaultCapacity: updates.defaultCapacity ?? current.defaultCapacity,
      reminderMinutes: updates.reminderMinutes !== undefined ? updates.reminderMinutes : current.reminderMinutes,
      welcomeMessage: updates.welcomeMessage !== undefined ? updates.welcomeMessage : current.welcomeMessage,
      pricingTiers: updates.pricingTiers
        ? updates.pricingTiers.map((t) => ({ ...t }))
        : current.pricingTiers,
      individualTrainingPriceRub:
        updates.individualTrainingPriceRub !== undefined
          ? updates.individualTrainingPriceRub
          : current.individualTrainingPriceRub,
      paymentPhone:
        updates.paymentPhone !== undefined ? updates.paymentPhone : current.paymentPhone,
      paymentQrs: updates.paymentQrs
        ? updates.paymentQrs.map((q) => ({ ...q }))
        : current.paymentQrs,
      updatedAt: new Date(),
    };
    if (next.dayEndHour <= next.dayStartHour) throw new Error("Окончание рабочего дня должно быть позже начала");

    await db.update(trainerSettings).set({
      dayStartHour: next.dayStartHour,
      dayEndHour: next.dayEndHour,
      weeklyTemplate: JSON.stringify(next.weeklyTemplate),
      cancelDeadlineHours: next.cancelDeadlineHours,
      bookingDeadlineHours: next.bookingDeadlineHours,
      defaultCapacity: next.defaultCapacity,
      reminderMinutes: next.reminderMinutes,
      welcomeMessage: next.welcomeMessage,
      pricingTiers: serializePricingTiers(next.pricingTiers),
      individualTrainingPriceRub: next.individualTrainingPriceRub,
      paymentPhone: next.paymentPhone,
      paymentQrs: JSON.stringify(next.paymentQrs),
      updatedAt: next.updatedAt!,
    }).where(eq(trainerSettings.id, current.id));
    this.settingsCache = next;

    const today = localDateStr(new Date());
    const cancelled: Booking[] = [];
    const futureDates = await db.selectDistinct({ date: timeSlots.date }).from(timeSlots).where(gte(timeSlots.date, today));

    for (const { date } of futureDates) {
      const dateStr = typeof date === 'object' ? localDateStr(date as any) : String(date);
      const slotsForDay = await db.select().from(timeSlots).where(eq(timeSlots.date, dateStr));

      const { startHour: dayStart, endHour: dayEnd } = getDaySlotHourBounds(next, dateStr);
      const recurringHours = new Set<number>();
      const wd = isoWeekday(new Date(dateStr + "T00:00:00"));
      const rules = await db.select().from(recurringBookings);
      for (const rule of rules) {
        if (!rule.weekdays.includes(wd)) continue;
        if (dateStr < rule.startDate) continue;
        if (rule.endDate && dateStr > rule.endDate) continue;
        // Keep recurring hours only inside the day's working window.
        if (!isWorkingHour(next.weeklyTemplate, dateStr, rule.hour)) continue;
        recurringHours.add(rule.hour);
      }

      for (const s of slotsForDay) {
        const hour = parseInt(normalizeTime(s.time).slice(0, 2), 10);
        const inRange = (hour >= dayStart && hour < dayEnd) || recurringHours.has(hour);
        if (!inRange) {
          const c = await this.removeOutOfRangeSlot(s);
          cancelled.push(...c);
        }
      }

      for (let h = dayStart; h < dayEnd; h++) {
        await this.ensureSlot(dateStr, h, next);
      }
      for (const h of Array.from(recurringHours)) {
        await this.ensureSlot(dateStr, h, next);
      }
      await this.ensureRecurringSlotsForDate(dateStr, next);

      const isHolidayDay = (await db.select().from(holidays).where(eq(holidays.date, dateStr))).length > 0;
      const refreshed = await db.select().from(timeSlots).where(eq(timeSlots.date, dateStr));
      for (const s of refreshed) {
        if (s.blockReason === "manual" || s.blockReason === "holiday") continue;
        const hour = parseInt(normalizeTime(s.time).slice(0, 2), 10);
        const working = !isHolidayDay && isWorkingHour(next.weeklyTemplate, dateStr, hour);
        if (working) {
          await db.update(timeSlots).set({ isBlocked: false, blockReason: null, blockNote: null }).where(eq(timeSlots.id, s.id));
        } else {
          if (!s.isBlocked) {
            const c = await this.cancelBookingsOnSlot(s.id);
            cancelled.push(...c);
          }
          await db.update(timeSlots).set({ isBlocked: true, blockReason: isHolidayDay ? "holiday" : "template" }).where(eq(timeSlots.id, s.id));
        }
      }

      const newCapacity = resolveCapacity(next.weeklyTemplate, next.defaultCapacity, dateStr);
      const finalSlots = await db.select().from(timeSlots).where(eq(timeSlots.date, dateStr));
      for (const s of finalSlots) {
        if (s.isManualCapacity) continue;
        const confirmedCount = (await db.select().from(bookings).where(
          and(eq(bookings.timeSlotId, s.id), eq(bookings.status, "confirmed"))
        )).length;
        const target = Math.max(newCapacity, confirmedCount);
        if (s.maxCapacity !== target) await db.update(timeSlots).set({ maxCapacity: target }).where(eq(timeSlots.id, s.id));
      }

      await this.dedupeTimeSlotsForDate(dateStr);
    }

    return { settings: next, cancelledCount: cancelled.length };
  }

  async updateSlotCapacity(slotId: string, capacity: number | null): Promise<TimeSlot> {
    const slot = await this.getTimeSlotById(slotId);
    if (!slot) throw new Error("Слот не найден");
    const settings = await this.loadSettings();
    const confirmedCount = (await db.select().from(bookings).where(
      and(eq(bookings.timeSlotId, slotId), eq(bookings.status, "confirmed"))
    )).length;
    let nextCapacity: number;
    let manual: boolean;
    if (capacity === null) {
      nextCapacity = resolveCapacity(settings.weeklyTemplate, settings.defaultCapacity, slot.date);
      manual = false;
    } else {
      nextCapacity = capacity;
      manual = true;
    }
    if (nextCapacity < confirmedCount) throw new Error(`Нельзя задать ${nextCapacity} мест: уже подтверждено записей — ${confirmedCount}`);
    return this.updateTimeSlot(slotId, { maxCapacity: nextCapacity, isManualCapacity: manual });
  }

  // ======================== HOLIDAYS ========================

  async getHolidays(): Promise<Holiday[]> {
    return db.select().from(holidays).orderBy(asc(holidays.date));
  }

  async addHoliday(date: string, name?: string | null, createdBy?: string | null): Promise<{ holiday: Holiday; cancelledCount: number }> {
    const existing = await db.select().from(holidays).where(eq(holidays.date, date));
    if (existing.length > 0) throw new Error("Этот день уже отмечен как праздничный");
    const rows = await db.insert(holidays).values({ date, name: name ?? null, createdBy: createdBy ?? null }).returning();
    const holiday = rows[0];
    const settings = await this.loadSettings();
    for (let h = settings.dayStartHour; h < settings.dayEndHour; h++) {
      await this.ensureSlot(date, h, settings);
    }
    const daySlots = await db.select().from(timeSlots).where(eq(timeSlots.date, date));
    let cancelledCount = 0;
    for (const s of daySlots) {
      if (s.blockReason === "manual") continue;
      if (!s.isBlocked) {
        const c = await this.cancelBookingsOnSlot(s.id);
        cancelledCount += c.length;
      }
      await db.update(timeSlots).set({ isBlocked: true, blockReason: "holiday" }).where(eq(timeSlots.id, s.id));
    }
    return { holiday, cancelledCount };
  }

  async removeHoliday(id: string): Promise<{ restoredBookings: Booking[] }> {
    const rows = await db.select().from(holidays).where(eq(holidays.id, id));
    if (!rows[0]) throw new Error("Праздник не найден");
    const h = rows[0];
    await db.delete(holidays).where(eq(holidays.id, id));
    const settings = await this.loadSettings();
    const daySlots = await db.select().from(timeSlots).where(eq(timeSlots.date, h.date));
    const restoredBookings: Booking[] = [];
    for (const s of daySlots) {
      if (s.blockReason !== "holiday") continue;
      const hour = parseInt(normalizeTime(s.time).slice(0, 2), 10);
      const working = isWorkingHour(settings.weeklyTemplate, h.date, hour);
      await db.update(timeSlots).set({ isBlocked: !working, blockReason: working ? null : "template", blockNote: working ? null : undefined }).where(eq(timeSlots.id, s.id));
      if (working) restoredBookings.push(...await this.restoreBlockCancelledBookings(s.id));
    }
    return { restoredBookings };
  }

  // ======================== PAYMENTS — MEMBERSHIP ========================

  async getMembershipPayments(studentId: string): Promise<MembershipPayment[]> {
    const rows = await db.select().from(membershipPayments).where(eq(membershipPayments.studentId, studentId));
    return rows.sort((a, b) => {
      const ka = a.month || a.date || "";
      const kb = b.month || b.date || "";
      return kb.localeCompare(ka);
    });
  }

  async addMembershipPayment(studentId: string, input: MembershipPaymentInput, createdBy: string): Promise<MembershipPayment> {
    const user = await this.getUser(studentId);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role !== "student" && !(user.role === "parent" && (user as any).isAlsoStudent)) {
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
      const dup = await db.select().from(membershipPayments).where(
        and(eq(membershipPayments.studentId, studentId), eq(membershipPayments.type, "one_time_bv"), eq(membershipPayments.date, input.date))
      );
      if (dup.length > 0) throw new Error("DUPLICATE_DATE");
    }

    const rows = await db.insert(membershipPayments).values({
      studentId,
      type: input.type,
      month: input.type === "monthly_cv" ? derivedMonth : null,
      paidDate: input.type === "monthly_cv" ? input.paidDate : null,
      effectiveStartDate,
      date: input.type === "one_time_bv" ? input.date : null,
      note: input.note ?? null,
      createdBy,
    }).returning();
    return rows[0];
  }

  async deleteMembershipPayment(id: string): Promise<void> {
    await db.delete(membershipPayments).where(eq(membershipPayments.id, id));
  }

  async getNextCvAllowedDate(studentId: string): Promise<string | null> {
    const student = await this.getUser(studentId);
    const cvRestartDate = student?.cvRestartDate ?? null;
    let query = db.select().from(membershipPayments).where(
      and(eq(membershipPayments.studentId, studentId), eq(membershipPayments.type, "monthly_cv"))
    );
    const cvPayments = (await query).filter(p => p.paidDate && (!cvRestartDate || p.paidDate >= cvRestartDate))
      .sort((a, b) => (b.paidDate! > a.paidDate! ? 1 : -1));
    const last = cvPayments[0];
    if (!last?.paidDate) return null;

    // Начало периода: досрочная оплата стартует после текущего периода,
    // а оплата с опозданием — от своей даты (пропуск срока не съедает месяц).
    const baseDate = cvPeriodStartDate(last.paidDate, last.effectiveStartDate);
    const sickDays = await this.getSickDaysAfter(studentId, baseDate);
    return nextCvAllowedDateStr(baseDate, sickDays.size);
  }

  private async getSickDaysAfter(studentId: string, afterDate: string): Promise<Set<string>> {
    try {
      await this.ensureSickPeriodsSchema();
      const periods = await db.select().from(sickPeriods).where(
        and(eq(sickPeriods.studentId, studentId), gte(sickPeriods.endDate, afterDate))
      );
      const sickDays = new Set<string>();
      const dayAfterPaid = addDaysToDateStr(afterDate, 1);
      for (const period of periods) {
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
    } catch (err) {
      console.error(`[storage] getSickDaysAfter(${studentId}):`, err);
      return new Set();
    }
  }

  // ======================== PAYMENTS — TRAINER ========================

  private async countUsedSessions(subscriptionId: string): Promise<number> {
    const rows = await db.select().from(bookings).where(eq(bookings.consumedTrainerPaymentId, subscriptionId));
    return rows.length;
  }

  private async findActiveTrainerSubscriptionFor(studentId: string, dateStr: string): Promise<TrainerPayment | null> {
    const candidates = await db.select().from(trainerPayments).where(
      and(eq(trainerPayments.studentId, studentId), eq(trainerPayments.status, "active"), lte(trainerPayments.startDate, dateStr))
    ).orderBy(asc(trainerPayments.startDate), asc(trainerPayments.createdAt));
    for (const p of candidates) {
      const used = await this.countUsedSessions(p.id);
      if (used < p.totalSessions) return p;
    }
    return null;
  }

  /** Subscription already consumed for a training on this date (after attendance). */
  private async findConsumedTrainerPaymentForDate(studentId: string, dateStr: string): Promise<TrainerPayment | null> {
    const slotRows = await db
      .select({ id: timeSlots.id })
      .from(timeSlots)
      .where(eq(timeSlots.date, dateStr));
    const slotIds = slotRows.map((s) => s.id);
    if (slotIds.length === 0) return null;

    const bookingRows = await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.studentId, studentId),
          inArray(bookings.timeSlotId, slotIds),
          drizzleSql`${bookings.consumedTrainerPaymentId} IS NOT NULL`,
        ),
      );

    for (const booking of bookingRows) {
      if (!booking.consumedTrainerPaymentId) continue;
      const subRows = await db
        .select()
        .from(trainerPayments)
        .where(eq(trainerPayments.id, booking.consumedTrainerPaymentId));
      if (subRows[0]) return subRows[0];
    }
    return null;
  }

  private async consumeTrainerSession(subscriptionId: string): Promise<void> {
    const rows = await db.select().from(trainerPayments).where(eq(trainerPayments.id, subscriptionId));
    const sub = rows[0];
    if (!sub) return;
    const used = await this.countUsedSessions(subscriptionId);
    if (used >= sub.totalSessions && sub.status === "active") {
      await db.update(trainerPayments).set({ status: "completed", completedAt: new Date() }).where(eq(trainerPayments.id, subscriptionId));
    }
  }

  private async refundTrainerSession(subscriptionId: string): Promise<void> {
    const rows = await db.select().from(trainerPayments).where(eq(trainerPayments.id, subscriptionId));
    const sub = rows[0];
    if (!sub) return;
    if (sub.status === "completed") {
      await db.update(trainerPayments).set({ status: "active", completedAt: null }).where(eq(trainerPayments.id, subscriptionId));
    }
  }

  private async withUsage(p: TrainerPayment): Promise<TrainerPaymentWithUsage> {
    return { ...p, usedSessions: await this.countUsedSessions(p.id) };
  }

  async getTrainerPayments(studentId: string): Promise<TrainerPaymentWithUsage[]> {
    const rows = await db.select().from(trainerPayments).where(eq(trainerPayments.studentId, studentId)).orderBy(desc(trainerPayments.startDate));
    return Promise.all(rows.map(p => this.withUsage(p)));
  }

  async addTrainerPayment(
    studentId: string,
    input: TrainerPaymentInput,
    createdBy: string,
    price?: TrainerPaymentPrice,
  ): Promise<TrainerPaymentWithUsage & { settledDebts: number }> {
    const user = await this.getUser(studentId);
    if (!user) throw new Error("Пользователь не найден");
    if (user.role !== "student" && !(user.role === "parent" && (user as any).isAlsoStudent)) {
      throw new Error("Подписки доступны только ученикам");
    }
    const rows = await db.insert(trainerPayments).values({
      studentId,
      type: input.type,
      totalSessions: input.totalSessions,
      startDate: input.startDate,
      status: "active",
      note: input.note ?? null,
      pricePerSessionRub: price?.pricePerSessionRub ?? 0,
      totalPriceRub: price?.totalPriceRub ?? 0,
      createdBy,
    }).returning();
    // По умолчанию сессии нового абонемента гасят неоплаченные посещения.
    const settledDebts =
      input.coverDebts === false ? 0 : await this.settleUnpaidTrainings(studentId, rows[0].id, rows[0].totalSessions);
    return { ...(await this.withUsage(rows[0])), settledDebts };
  }

  async getUnpaidTrainings(studentId: string): Promise<UnpaidTraining[]> {
    const user = await this.getUser(studentId);
    if (!user || user.exemptTrainerPayment === true) return [];
    const rows = await db
      .select({ booking: bookings, slot: timeSlots })
      .from(bookings)
      .innerJoin(timeSlots, eq(bookings.timeSlotId, timeSlots.id))
      .where(
        and(
          eq(bookings.studentId, studentId),
          inArray(bookings.attendanceStatus, ["attended", "late"]),
          isNull(bookings.consumedTrainerPaymentId),
          eq(bookings.paidOutsideSubscription, false),
          ne(bookings.status, "cancelled"),
          eq(timeSlots.isIntroductory, false),
        ),
      )
      .orderBy(asc(timeSlots.date), asc(timeSlots.time));
    return rows.map((r) => ({
      bookingId: r.booking.id,
      slotId: r.booking.timeSlotId,
      date: typeof r.slot.date === "object" ? localDateStr(r.slot.date as Date) : String(r.slot.date),
      time: r.slot.time,
      attendanceStatus: r.booking.attendanceStatus as "attended" | "late",
      attendanceNote: r.booking.attendanceNote ?? null,
    }));
  }

  /** Списать сессии нового абонемента в счёт неоплаченных посещений (по возрастанию даты). */
  private async settleUnpaidTrainings(studentId: string, paymentId: string, totalSessions: number): Promise<number> {
    const debts = await this.getUnpaidTrainings(studentId);
    if (debts.length === 0) return 0;
    const limit = Math.max(0, Math.floor(totalSessions));
    let settled = 0;
    for (const d of debts) {
      if (settled >= limit) break;
      await db.update(bookings)
        .set({ consumedTrainerPaymentId: paymentId })
        .where(eq(bookings.id, d.bookingId));
      settled++;
    }
    const used = await this.countUsedSessions(paymentId);
    if (used >= limit) {
      await db.update(trainerPayments)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(trainerPayments.id, paymentId));
    }
    return settled;
  }

  async cancelTrainerPayment(id: string): Promise<TrainerPaymentWithUsage> {
    const rows = await db.update(trainerPayments).set({ status: "cancelled", completedAt: new Date() }).where(eq(trainerPayments.id, id)).returning();
    if (!rows[0]) throw new Error("Subscription not found");
    return this.withUsage(rows[0]);
  }

  async deleteTrainerPayment(id: string): Promise<void> {
    await db.update(bookings).set({ consumedTrainerPaymentId: null }).where(eq(bookings.consumedTrainerPaymentId, id));
    await db.delete(trainerPayments).where(eq(trainerPayments.id, id));
  }

  async getStudentPaymentStatus(studentId: string, dateStr: string): Promise<StudentPaymentStatus> {
    const student = await this.getUser(studentId);
    const cvRestartDate = student?.cvRestartDate ?? null;

    const allCvPayments = await db.select().from(membershipPayments).where(
      and(eq(membershipPayments.studentId, studentId), eq(membershipPayments.type, "monthly_cv"))
    );
    const cvPayments = allCvPayments
      .filter(p => p.paidDate && (!cvRestartDate || p.paidDate >= cvRestartDate))
      .sort((a, b) => b.paidDate!.localeCompare(a.paidDate!));

    const cvCoveringEndDate = async (payment: (typeof membershipPayments.$inferSelect)): Promise<string | null> => {
      // Начало периода: досрочная оплата — после текущего периода,
      // оплата с опозданием — от своей даты.
      const baseDate = cvPeriodStartDate(payment.paidDate!, payment.effectiveStartDate);
      const sickDays = await this.getSickDaysAfter(studentId, baseDate);
      return cvValidUntilForDate(baseDate, dateStr, sickDays.size);
    };

    let membershipKind: "monthly_cv" | "one_time_bv" | null = null;
    let cvPaidDate: string | null = null;
    let cvValidUntil: string | null = null;
    for (const p of cvPayments) {
      const validUntil = await cvCoveringEndDate(p);
      if (validUntil) {
        membershipKind = "monthly_cv";
        cvPaidDate = p.paidDate!;
        cvValidUntil = validUntil;
        break;
      }
    }

    if (membershipKind === null) {
      const bvPayment = await db.select().from(membershipPayments).where(
        and(eq(membershipPayments.studentId, studentId), eq(membershipPayments.type, "one_time_bv"), eq(membershipPayments.date, dateStr))
      );
      if (bvPayment.length > 0) {
        membershipKind = "one_time_bv";
        cvPaidDate = bvPayment[0].date;
        cvValidUntil = bvPayment[0].date;
      }
    }

    const exemptMembership = student?.exemptMembership === true;
    const exemptTrainerPayment = student?.exemptTrainerPayment === true;
    let sub = exemptTrainerPayment ? null : await this.findActiveTrainerSubscriptionFor(studentId, dateStr);
    if (!sub && !exemptTrainerPayment) {
      sub = await this.findConsumedTrainerPaymentForDate(studentId, dateStr);
    }

    const todayStr = moscowDateString();
    let hasMembershipToday = exemptMembership;
    if (!hasMembershipToday) {
      for (const p of cvPayments) {
        const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
        const sickDays = await this.getSickDaysAfter(studentId, baseDate);
        if (cvValidUntilForDate(baseDate, todayStr, sickDays.size)) {
          hasMembershipToday = true;
          break;
        }
      }
      if (!hasMembershipToday) {
        const bvToday = await db.select().from(membershipPayments).where(
          and(
            eq(membershipPayments.studentId, studentId),
            eq(membershipPayments.type, "one_time_bv"),
            eq(membershipPayments.date, todayStr),
          ),
        );
        if (bvToday.length > 0) hasMembershipToday = true;
      }
    }

    // Просроченный ЧВ блокирует запись сразу, без льготных дней:
    // пока оплата действительна на сегодня — ученик может записаться и на будущие даты.
    const membershipBookingAllowed = hasMembershipToday;

    // Слот в будущем ещё не покрыт оплаченным периодом, но ЧВ на сегодня действует —
    // показываем текущий период, чтобы бейдж остался зелёным, а не «не оплачен».
    if (membershipKind === null && hasMembershipToday && dateStr > todayStr) {
      for (const p of cvPayments) {
        const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
        const sickDays = await this.getSickDaysAfter(studentId, baseDate);
        if (cvValidUntilForDate(baseDate, todayStr, sickDays.size)) {
          membershipKind = "monthly_cv";
          cvPaidDate = p.paidDate!;
          cvValidUntil = cvPeriodValidUntilInclusive(baseDate, sickDays.size);
          break;
        }
      }
    }

    // Проверяем, есть ли оплата на следующий месяц (после cvValidUntil)
    let nextMonthAlreadyPaid = false;
    if (cvValidUntil) {
      const nextDayStr = addDaysToDateStr(cvValidUntil, 1);
      for (const p of cvPayments) {
        const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
        const sickDays = await this.getSickDaysAfter(studentId, baseDate);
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
      activeTrainerPayment: sub ? await this.withUsage(sub) : null,
      membershipBookingAllowed,
      nextMonthAlreadyPaid,
    };
  }

  // Batch: get payment status for multiple students with minimal queries
  async getBatchPaymentStatuses(studentIds: string[], dateStr: string): Promise<Map<string, { hasMembership: boolean; hasTrainerPayment: boolean }>> {
    if (studentIds.length === 0) return new Map();

    const result = new Map<string, { hasMembership: boolean; hasTrainerPayment: boolean }>();

    // Fetch all students at once
    const students = await db.select().from(users).where(inArray(users.id, studentIds));
    const studentMap = new Map(students.map(s => [s.id, s]));

    // Batch 1: fetch ALL CV payments for ALL students
    const allCvPayments = await db.select().from(membershipPayments).where(
      and(
        eq(membershipPayments.type, "monthly_cv"),
        inArray(membershipPayments.studentId, studentIds)
      )
    );

    // Batch 2: fetch ALL BV payments for this date
    const allBvPayments = await db.select().from(membershipPayments).where(
      and(
        eq(membershipPayments.type, "one_time_bv"),
        eq(membershipPayments.date, dateStr),
        inArray(membershipPayments.studentId, studentIds)
      )
    );

    // Batch 3: fetch ALL trainer subscriptions
    const allTrainerSubs = await db.select().from(trainerPayments).where(
      inArray(trainerPayments.studentId, studentIds)
    );

    // Group by student
    const cvByStudent = new Map<string, typeof allCvPayments>();
    for (const p of allCvPayments) {
      if (!cvByStudent.has(p.studentId)) cvByStudent.set(p.studentId, []);
      cvByStudent.get(p.studentId)!.push(p);
    }

    const bvByStudent = new Map<string, typeof allBvPayments>();
    for (const p of allBvPayments) {
      if (!bvByStudent.has(p.studentId)) bvByStudent.set(p.studentId, []);
      bvByStudent.get(p.studentId)!.push(p);
    }

    const subsByStudent = new Map<string, typeof allTrainerSubs>();
    for (const sub of allTrainerSubs) {
      if (!subsByStudent.has(sub.studentId)) subsByStudent.set(sub.studentId, []);
      subsByStudent.get(sub.studentId)!.push(sub);
    }

    // Process each student in memory
    for (const studentId of studentIds) {
      const student = studentMap.get(studentId);
      if (!student) continue;

      const cvRestartDate = student.cvRestartDate;
      const cvPayments = (cvByStudent.get(studentId) ?? [])
        .filter(p => p.paidDate && (!cvRestartDate || p.paidDate >= cvRestartDate))
        .sort((a, b) => b.paidDate!.localeCompare(a.paidDate!));

      // Check membership
      let hasMembership = student.exemptMembership === true;
      if (!hasMembership) {
        // Check BV first
        const bvList = bvByStudent.get(studentId) ?? [];
        if (bvList.length > 0) {
          hasMembership = true;
        } else {
          // Check CV - simplified (no sick days for batch, assume no sick days)
          for (const p of cvPayments) {
            const baseDate = cvPeriodStartDate(p.paidDate!, p.effectiveStartDate);
            if (cvValidUntilForDate(baseDate, dateStr, 0)) {
              hasMembership = true;
              break;
            }
          }
        }
      }

      // Check trainer payment
      let hasTrainerPayment = student.exemptTrainerPayment === true;
      if (!hasTrainerPayment) {
        const subs = subsByStudent.get(studentId) ?? [];
        for (const sub of subs) {
          if (sub.status === "active") {
            hasTrainerPayment = true;
            break;
          }
          if (sub.status === "completed") {
            hasTrainerPayment = true;
            break;
          }
        }
      }

      result.set(studentId, { hasMembership, hasTrainerPayment });
    }

    return result;
  }

  // ======================== BROADCAST LOGS (in-memory) ========================

  async createBroadcastLog(log: Omit<BroadcastLog, "id" | "sentAt">): Promise<BroadcastLog> {
    const entry: BroadcastLog = { id: randomUUID(), sentAt: new Date(), ...log };
    this.broadcastLogs.set(entry.id, entry);
    return entry;
  }

  async getBroadcastLogs(): Promise<BroadcastLog[]> {
    return Array.from(this.broadcastLogs.values()).sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime());
  }

  async deleteBroadcastLog(id: string): Promise<{ deletedNotifications: number }> {
    const log = this.broadcastLogs.get(id);
    if (!log) throw new Error("Рассылка не найдена");
    const recipientSet = new Set(log.recipientIds);
    const notifRows = await db.select().from(notifications).where(eq(notifications.type, "broadcast"));
    let deletedNotifications = 0;
    for (const n of notifRows) {
      if (!recipientSet.has(n.userId)) continue;
      const sentAt = log.sentAt.getTime();
      const createdAt = n.createdAt ? new Date(n.createdAt).getTime() : 0;
      if (Math.abs(createdAt - sentAt) < 60_000) {
        await db.delete(notifications).where(eq(notifications.id, n.id));
        deletedNotifications++;
      }
    }
    this.broadcastLogs.delete(id);
    return { deletedNotifications };
  }

  async savePushSubscription(sub: PushSubscriptionData): Promise<void> {
    await this.ensurePushSubscriptionsSchema();
    await db
      .insert(pushSubscriptions)
      .values({
        endpoint: sub.endpoint,
        userId: sub.userId,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          userId: sub.userId,
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
        },
      });
  }

  async deletePushSubscription(endpoint: string): Promise<void> {
    await this.ensurePushSubscriptionsSchema();
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
  }

  async getPushSubscriptionsByUser(userId: string): Promise<PushSubscriptionData[]> {
    await this.ensurePushSubscriptionsSchema();
    const rows = await db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId));
    return rows.map((row) => ({
      userId: row.userId,
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    }));
  }

  async getAllPushSubscriptions(): Promise<PushSubscriptionData[]> {
    await this.ensurePushSubscriptionsSchema();
    const rows = await db.select().from(pushSubscriptions);
    return rows.map((row) => ({
      userId: row.userId,
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    }));
  }
}
