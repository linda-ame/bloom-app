import {
  corsHeaders,
  jsonResponse,
  adminClient,
  mergeDefaultPrefs,
  prefOn,
  hoursForPref,
  hoursForPartnerAlert,
  sendPushToUser,
  displayName,
  ymd,
  addDays,
  daysBetween
} from "../_shared/push.ts"

const LUTEAL_PHASE_DAYS = 14

type PrefsMap = Record<string, Record<string, unknown>>

function calcOvulationDate(periodStart: Date, cycleLength: number) {
  return addDays(periodStart, cycleLength - LUTEAL_PHASE_DAYS - 1)
}

function calcNextPeriodFromOvulation(ovulation: Date) {
  return addDays(ovulation, LUTEAL_PHASE_DAYS + 1)
}

function buildWindows(periodStart: Date, periodLength: number, ovulation: Date | null) {
  if (!ovulation) {
    return {
      periodStart,
      periodEnd: addDays(periodStart, periodLength),
      ovulation: null as Date | null,
      fertileStart: null as Date | null,
      fertileEnd: null as Date | null
    }
  }
  return {
    periodStart,
    periodEnd: addDays(periodStart, periodLength),
    ovulation,
    fertileStart: addDays(ovulation, -4),
    fertileEnd: addDays(ovulation, 1)
  }
}

/** First low-fertility day after fertile window ends. */
function safeAfterFertileStart(windows: ReturnType<typeof buildWindows>) {
  if (!windows.fertileEnd) return null
  return addDays(windows.fertileEnd, 1)
}

function hourInTimezone(timeZone: string, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      hour12: false
    }).formatToParts(now)
    let hour = Number(parts.find((p) => p.type === "hour")?.value)
    // Some engines report midnight as 24
    if (hour === 24) hour = 0
    if (!Number.isFinite(hour)) return now.getUTCHours()
    return hour
  } catch {
    return now.getUTCHours()
  }
}

/** Due slots for today: scheduled hours that have already started (catch up missed cron runs). */
function dueSlotsToday(preferredHours: number[], currentHour: number): string[] {
  const slots: string[] = []
  const seen = new Set<number>()
  for (const raw of preferredHours || []) {
    const h = Number(raw)
    if (!Number.isFinite(h)) continue
    const hour = Math.min(23, Math.max(0, Math.round(h)))
    if (hour > currentHour || seen.has(hour)) continue
    seen.add(hour)
    slots.push(`h${String(hour).padStart(2, "0")}`)
  }
  return slots
}

function dateInTimezone(timeZone: string, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(now)
    const y = parts.find((p) => p.type === "year")?.value
    const m = parts.find((p) => p.type === "month")?.value
    const d = parts.find((p) => p.type === "day")?.value
    return new Date(`${y}-${m}-${d}T12:00:00Z`)
  } catch {
    const x = new Date(now)
    x.setUTCHours(12, 0, 0, 0)
    return x
  }
}

async function alreadySent(
  admin: ReturnType<typeof adminClient>,
  userId: string,
  kind: string,
  targetDate: string,
  slot: string
) {
  const { data } = await admin
    .from("notification_log")
    .select("id")
    .eq("user_id", userId)
    .eq("kind", kind)
    .eq("target_date", targetDate)
    .eq("slot", slot)
    .maybeSingle()
  return Boolean(data)
}

async function markSent(
  admin: ReturnType<typeof adminClient>,
  userId: string,
  kind: string,
  targetDate: string,
  slot: string
) {
  await admin.from("notification_log").upsert(
    [{ user_id: userId, kind, target_date: targetDate, slot }],
    { onConflict: "user_id,kind,target_date,slot" }
  )
}

function isPlausibleCycleLength(n: number) {
  return Number.isFinite(n) && n >= 15 && n <= 45
}

/** Match calendar/cycleEngine: average recent plausible lengths, ignore bad rows (e.g. length 1). */
function averageCycleLength(
  cycles: { start_date: string; cycle_length: number | null }[] | null | undefined,
  fallback: number
) {
  const sorted = [...(cycles || [])].sort(
    (a, b) => new Date(a.start_date).getTime() - new Date(b.start_date).getTime()
  )
  const lengths: number[] = []
  for (let i = 1; i < sorted.length; i++) {
    const stored = Number(sorted[i].cycle_length)
    if (isPlausibleCycleLength(stored)) {
      lengths.push(stored)
      continue
    }
    const days = daysBetween(
      new Date(`${sorted[i - 1].start_date}T12:00:00`),
      new Date(`${sorted[i].start_date}T12:00:00`)
    )
    if (isPlausibleCycleLength(days)) lengths.push(days)
  }
  const recent = lengths.slice(-6)
  if (!recent.length) return fallback
  return Math.round(recent.reduce((a, b) => a + b, 0) / recent.length)
}

async function loadCycleContext(admin: ReturnType<typeof adminClient>, ownerId: string) {
  const { data: profile } = await admin
    .from("profiles")
    .select("display_name, last_period_start, period_length, cycle_length")
    .eq("id", ownerId)
    .maybeSingle()

  if (
    !profile?.last_period_start ||
    profile.period_length == null ||
    profile.cycle_length == null
  ) {
    return null
  }

  const { data: cycles } = await admin
    .from("cycles")
    .select("start_date, cycle_length")
    .eq("user_id", ownerId)
    .order("start_date", { ascending: false })
    .limit(12)

  let periodStart = new Date(`${String(profile.last_period_start).slice(0, 10)}T12:00:00`)
  const periodLength = Number(profile.period_length)
  let cycleLength = averageCycleLength(cycles, Number(profile.cycle_length) || 28)

  if (cycles && cycles.length > 0) {
    periodStart = new Date(`${cycles[0].start_date}T12:00:00`)
  }

  const ovulation = calcOvulationDate(periodStart, cycleLength)
  const nextPeriod = calcNextPeriodFromOvulation(ovulation)
  const windows = buildWindows(periodStart, periodLength, ovulation)

  return { profile, periodStart, periodLength, cycleLength, ovulation, nextPeriod, windows }
}

async function maybeSend(
  admin: ReturnType<typeof adminClient>,
  userId: string,
  kind: string,
  targetDate: string,
  slot: string,
  payload: { title: string; body: string; url?: string }
) {
  if (await alreadySent(admin, userId, kind, targetDate, slot)) return 0
  const { sent } = await sendPushToUser(admin, userId, payload)
  if (sent > 0) {
    await markSent(admin, userId, kind, targetDate, slot)
  }
  return sent
}

function daysUntilInWindow(eventDate: Date, today: Date, daysBefore: number) {
  const diff = daysBetween(today, eventDate)
  // Fire every day from N days before through the event day (inclusive).
  if (diff < 0 || diff > daysBefore) return null
  return diff
}

/** Period reminders: countdown, then keep going while overdue until logged. */
function periodReminderState(
  nextPeriod: Date,
  today: Date,
  daysBefore: number,
  maxLateDays = 14
): { kind: "upcoming" | "due" | "late"; days: number } | null {
  const diff = daysBetween(today, nextPeriod)
  if (diff > daysBefore) return null
  if (diff > 0) return { kind: "upcoming", days: diff }
  if (diff === 0) return { kind: "due", days: 0 }
  const late = Math.abs(diff)
  if (late > maxLateDays) return null
  return { kind: "late", days: late }
}

function remainingLabel(diff: number) {
  if (diff === 0) return "today"
  if (diff === 1) return "in 1 day"
  return `in ${diff} days`
}

function periodBodySelf(state: { kind: string; days: number }) {
  if (state.kind === "due") return "Your period is expected today."
  if (state.kind === "late") {
    return state.days === 1
      ? "Your period is 1 day late — log it when it starts."
      : `Your period is ${state.days} days late — log it when it starts.`
  }
  return `Your period is expected ${remainingLabel(state.days)}.`
}

function periodBodyPartner(name: string, state: { kind: string; days: number }) {
  if (state.kind === "due") return `${name}: period expected today.`
  if (state.kind === "late") {
    return state.days === 1
      ? `${name}: period is 1 day late.`
      : `${name}: period is ${state.days} days late.`
  }
  return `${name}: period expected ${remainingLabel(state.days)}.`
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  // Allow cron with service role or Authorization Bearer of a secret CRON_SECRET
  const cronSecret = Deno.env.get("CRON_SECRET")
  const authHeader = req.headers.get("Authorization") || ""
  const provided = authHeader.replace("Bearer ", "")
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || ""

  if (cronSecret && provided === cronSecret) {
    // ok
  } else if (provided && provided === serviceKey) {
    // ok
  } else {
    // Also allow authenticated user for manual testing
    const admin = adminClient()
    const { data: { user } } = await admin.auth.getUser(provided)
    if (!user) return jsonResponse({ error: "Unauthorized" }, 401)
  }

  if (req.method !== "POST" && req.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405)
  }

  const admin = adminClient()
  const now = new Date()
  let totalSent = 0

  const { data: prefsRows, error } = await admin
    .from("notification_prefs")
    .select("user_id, enabled, prefs")
    .eq("enabled", true)

  if (error) return jsonResponse({ error: error.message }, 500)

  for (const row of prefsRows || []) {
    const userId = row.user_id as string
    const prefs = mergeDefaultPrefs(row.prefs as PrefsMap)

    const { data: subs } = await admin
      .from("push_subscriptions")
      .select("timezone")
      .eq("user_id", userId)
      .limit(1)

    const scheduleTz = String(prefs.schedule?.timezone || "").trim()
    const timezone = scheduleTz || subs?.[0]?.timezone || "UTC"
    const hour = hourInTimezone(timezone, now)
    const today = dateInTimezone(timezone, now)

    // ---- Self scheduled alerts (catch up any due hours earlier today) ----
    const selfCtx = await loadCycleContext(admin, userId)
    if (selfCtx) {
      const { nextPeriod, ovulation, windows } = selfCtx

      if (prefOn(prefs, "self_period_approaching")) {
        const days = Number(prefs.self_period_approaching.days_before) || 3
        const state = periodReminderState(nextPeriod, today, days)
        if (state) {
          for (const slot of dueSlotsToday(
            hoursForPref(prefs, "self_period_approaching"),
            hour
          )) {
            totalSent += await maybeSend(
              admin,
              userId,
              "self_period_approaching",
              ymd(today),
              slot,
              {
                title: periodBodySelf(state),
                body: "",
                url: "./dashboard.html"
              }
            )
          }
        }
      }

      if (prefOn(prefs, "self_ovulation_approaching") && ovulation) {
        const days = Number(prefs.self_ovulation_approaching.days_before) || 2
        const rem = daysUntilInWindow(ovulation, today, days)
        if (rem != null) {
          for (const slot of dueSlotsToday(
            hoursForPref(prefs, "self_ovulation_approaching"),
            hour
          )) {
            totalSent += await maybeSend(
              admin,
              userId,
              "self_ovulation_approaching",
              ymd(today),
              slot,
              {
                title: `Possible ovulation ${remainingLabel(rem)}.`,
                body: "",
                url: "./dashboard.html"
              }
            )
          }
        }
      }

      if (prefOn(prefs, "self_safe_approaching") && windows.fertileStart) {
        const safeStart = safeAfterFertileStart(windows)
        if (safeStart) {
          const days = Number(prefs.self_safe_approaching.days_before) || 2
          const rem = daysUntilInWindow(safeStart, today, days)
          if (rem != null) {
            for (const slot of dueSlotsToday(
              hoursForPref(prefs, "self_safe_approaching"),
              hour
            )) {
              totalSent += await maybeSend(
                admin,
                userId,
                "self_safe_approaching",
                ymd(today),
                slot,
                {
                  title: `Low-fertility (safer) days begin ${remainingLabel(rem)}.`,
                  body: "",
                  url: "./dashboard.html"
                }
              )
            }
          }
        }
      }
    }

    // ---- Partner-facing scheduled alerts (this user is owner) ----
    const ownerCtx = selfCtx
    if (ownerCtx) {
      const { data: ownerAuth } = await admin.auth.admin.getUserById(userId)
      const name = displayName(ownerCtx.profile, ownerAuth?.user?.email || null)
      const { nextPeriod, windows } = ownerCtx
      const fertileStart = windows.fertileStart
      const safeStart = safeAfterFertileStart(windows)

      const { data: links } = await admin
        .from("partner_links")
        .select("partner_id")
        .eq("owner_id", userId)
        .eq("status", "accepted")

      for (const link of links || []) {
        const partnerId = link.partner_id as string | null
        if (!partnerId) continue

        const { data: partnerPrefsRow } = await admin
          .from("notification_prefs")
          .select("enabled, prefs")
          .eq("user_id", partnerId)
          .maybeSingle()

        if (!partnerPrefsRow?.enabled) continue
        const partnerPrefs = mergeDefaultPrefs(partnerPrefsRow.prefs as PrefsMap)

        const { data: partnerSubs } = await admin
          .from("push_subscriptions")
          .select("timezone")
          .eq("user_id", partnerId)
          .limit(1)

        const partnerTz =
          String(partnerPrefs.schedule?.timezone || "").trim() ||
          partnerSubs?.[0]?.timezone ||
          "UTC"
        const partnerHour = hourInTimezone(partnerTz, now)
        const partnerToday = dateInTimezone(partnerTz, now)
        const partnerUrl = `./partner.html?owner=${encodeURIComponent(userId)}`

        // Partner alone chooses Receive types/times. Owner prefs only supply
        // “days before” timing for these alerts (defaults if unset).
        if (
          prefOn(partnerPrefs, "receive_partner_fertile_window") &&
          fertileStart
        ) {
          const days = Number(prefs.partner_fertile_window?.days_before) || 2
          const rem = daysUntilInWindow(fertileStart, partnerToday, days)
          if (rem != null) {
            for (const partnerSlot of dueSlotsToday(
              hoursForPartnerAlert(prefs, partnerPrefs, "partner_fertile_window"),
              partnerHour
            )) {
              totalSent += await maybeSend(
                admin,
                partnerId,
                "partner_fertile_window",
                ymd(partnerToday),
                partnerSlot,
                {
                  title: `${name}: fertile window starts ${remainingLabel(rem)} (last safer days soon).`,
                  body: "",
                  url: partnerUrl
                }
              )
            }
          }
        }

        if (
          prefOn(partnerPrefs, "receive_partner_safe_after_fertile") &&
          safeStart
        ) {
          const days = Number(prefs.partner_safe_after_fertile?.days_before) || 2
          const rem = daysUntilInWindow(safeStart, partnerToday, days)
          if (rem != null) {
            for (const partnerSlot of dueSlotsToday(
              hoursForPartnerAlert(
                prefs,
                partnerPrefs,
                "partner_safe_after_fertile"
              ),
              partnerHour
            )) {
              totalSent += await maybeSend(
                admin,
                partnerId,
                "partner_safe_after_fertile",
                ymd(partnerToday),
                partnerSlot,
                {
                  title: `${name}: last fertile days ending — safer days begin ${remainingLabel(rem)}.`,
                  body: "",
                  url: partnerUrl
                }
              )
            }
          }
        }

        if (prefOn(partnerPrefs, "receive_partner_period_expected")) {
          const days = Number(prefs.partner_period_expected?.days_before) || 3
          const state = periodReminderState(nextPeriod, partnerToday, days)
          if (state) {
            for (const partnerSlot of dueSlotsToday(
              hoursForPartnerAlert(
                prefs,
                partnerPrefs,
                "partner_period_expected"
              ),
              partnerHour
            )) {
              totalSent += await maybeSend(
                admin,
                partnerId,
                "partner_period_expected",
                ymd(partnerToday),
                partnerSlot,
                {
                  title: periodBodyPartner(name, state),
                  body: "",
                  url: partnerUrl
                }
              )
            }
          }
        }
      }
    }
  }

  return jsonResponse({ ok: true, sent: totalSent })
})
