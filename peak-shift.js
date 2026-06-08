const db = require("./db");

const TIME_SLOTS = [];
for (let h = 8; h <= 18; h++) {
  TIME_SLOTS.push(
    `${String(h).padStart(2, "0")}:00-${String(h + 1).padStart(2, "0")}:00`,
  );
}

const CONGESTION_THRESHOLDS = {
  IDLE: 0.4,
  NORMAL: 0.7,
  BUSY: 0.9,
  OVERLOAD: 1.0,
};

function getTimeSlots() {
  return [...TIME_SLOTS];
}

function getCongestionStatus(index) {
  if (index >= CONGESTION_THRESHOLDS.OVERLOAD) return "overload";
  if (index >= CONGESTION_THRESHOLDS.BUSY) return "busy";
  if (index >= CONGESTION_THRESHOLDS.NORMAL) return "normal";
  if (index >= CONGESTION_THRESHOLDS.IDLE) return "light";
  return "idle";
}

function getSlotIndex(slot) {
  return TIME_SLOTS.indexOf(slot);
}

function getAdjacentSlots(slot, range = 2) {
  const idx = getSlotIndex(slot);
  if (idx === -1) return [];
  const result = [];
  for (let i = Math.max(0, idx - range); i <= Math.min(TIME_SLOTS.length - 1, idx + range); i++) {
    if (i !== idx) result.push(TIME_SLOTS[i]);
  }
  return result;
}

function calcHistoricalAvg(zoneId, timeSlot, daysBack = 7) {
  const today = new Date();
  const dates = [];
  for (let i = 1; i <= daysBack; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    dates.push(d.toISOString().split("T")[0]);
  }
  if (dates.length === 0) return 0;
  const placeholders = dates.map(() => "?").join(",");
  const row = db
    .prepare(
      `SELECT COALESCE(AVG(enter_count), 0) as avg_enter FROM passenger_flow
     WHERE zone_id = ? AND time_slot = ? AND date IN (${placeholders})`,
    )
    .get(zoneId, timeSlot, ...dates);
  return Math.round(row.avg_enter || 0);
}

function calcZoneSlotCongestion(zoneId, date, timeSlot) {
  const zone = db.prepare("SELECT * FROM zones WHERE id = ?").get(zoneId);
  if (!zone) return null;

  const historicalAvg = calcHistoricalAvg(zoneId, timeSlot);

  const bookedRow = db
    .prepare(
      `SELECT COALESCE(SUM(count), 0) as cnt FROM appointments
     WHERE zone_id = ? AND date = ? AND time_slot = ? AND status != 'queued'`,
    )
    .get(zoneId, date, timeSlot);
  const bookedCount = bookedRow.cnt;

  const todayFlowRow = db
    .prepare(
      `SELECT COALESCE(SUM(enter_count), 0) as entered FROM passenger_flow
     WHERE zone_id = ? AND date = ? AND time_slot = ?`,
    )
    .get(zoneId, date, timeSlot);
  const todayEntered = todayFlowRow.entered;

  const predictedEnter = Math.max(
    todayEntered,
    bookedCount,
    Math.round(historicalAvg * 0.6 + (bookedCount + todayEntered) * 0.4),
  );

  const baseCapacity = zone.max_instant;
  const congestionIndex = Math.min(
    2.0,
    baseCapacity > 0 ? predictedEnter / baseCapacity : 0,
  );

  const status = getCongestionStatus(congestionIndex);

  return {
    zone_id: zoneId,
    date,
    time_slot: timeSlot,
    congestion_index: Math.round(congestionIndex * 100) / 100,
    predicted_enter: predictedEnter,
    booked_count: bookedCount,
    historical_avg_enter: historicalAvg,
    status,
  };
}

function calcAllCongestion(date) {
  const zones = db.prepare("SELECT id FROM zones").all();
  const results = [];
  for (const z of zones) {
    for (const slot of TIME_SLOTS) {
      const r = calcZoneSlotCongestion(z.id, date, slot);
      if (r) {
        db.prepare(
          `INSERT INTO zone_slot_congestion
         (zone_id, date, time_slot, congestion_index, predicted_enter, booked_count, historical_avg_enter, status, calculated_at)
         VALUES (@zone_id, @date, @time_slot, @congestion_index, @predicted_enter, @booked_count, @historical_avg_enter, @status, CURRENT_TIMESTAMP)
         ON CONFLICT(zone_id, date, time_slot) DO UPDATE SET
           congestion_index = excluded.congestion_index,
           predicted_enter = excluded.predicted_enter,
           booked_count = excluded.booked_count,
           historical_avg_enter = excluded.historical_avg_enter,
           status = excluded.status,
           calculated_at = CURRENT_TIMESTAMP`,
        ).run(r);
        results.push(r);
      }
    }
  }
  return results;
}

function getCongestion(date, zoneId = null) {
  let sql = "SELECT * FROM zone_slot_congestion WHERE date = ?";
  const params = [date];
  if (zoneId) {
    sql += " AND zone_id = ?";
    params.push(zoneId);
  }
  sql += " ORDER BY zone_id, time_slot";
  return db.prepare(sql).all(...params);
}

function calcBaseSlotQuota(zoneId, timeSlot) {
  const zone = db.prepare("SELECT * FROM zones WHERE id = ?").get(zoneId);
  if (!zone) return 0;
  const dailySlots = TIME_SLOTS.length;
  const perSlotBase = Math.ceil(zone.max_daily / dailySlots);
  const instantCap = Math.ceil(zone.max_instant * 0.6);
  return Math.min(perSlotBase, instantCap);
}

function calcAutoQuotaRatio(congestionIndex) {
  if (congestionIndex >= 1.0) return 0.3;
  if (congestionIndex >= 0.9) return 0.5;
  if (congestionIndex >= 0.8) return 0.7;
  if (congestionIndex >= 0.7) return 0.85;
  if (congestionIndex <= 0.2) return 1.5;
  if (congestionIndex <= 0.35) return 1.3;
  if (congestionIndex <= 0.5) return 1.15;
  return 1.0;
}

function getDiscountForSlot(zoneId, date, timeSlot, congestionIndex) {
  const activePromo = db
    .prepare(
      `SELECT * FROM discount_promotions
     WHERE zone_id = ? AND date = ? AND time_slot = ? AND is_active = 1
     LIMIT 1`,
    )
    .get(zoneId || null, date, timeSlot);
  if (activePromo) {
    return {
      has_discount: 1,
      discount_rate: activePromo.discount_rate,
      discount_desc: activePromo.description,
    };
  }
  if (congestionIndex <= 0.35) {
    return {
      has_discount: 1,
      discount_rate: 0.8,
      discount_desc: "错峰优惠时段，享8折",
    };
  }
  if (congestionIndex <= 0.5) {
    return {
      has_discount: 1,
      discount_rate: 0.9,
      discount_desc: "空闲时段优惠，享9折",
    };
  }
  return { has_discount: 0, discount_rate: null, discount_desc: null };
}

function calcAllSlotQuotaRules(date) {
  const zones = db.prepare("SELECT id FROM zones").all();
  const results = [];
  for (const z of zones) {
    for (const slot of TIME_SLOTS) {
      const congestionRow = db
        .prepare(
          "SELECT congestion_index FROM zone_slot_congestion WHERE zone_id = ? AND date = ? AND time_slot = ?",
        )
        .get(z.id, date, slot);
      const congestionIndex = congestionRow ? congestionRow.congestion_index : 0;

      const baseQuota = calcBaseSlotQuota(z.id, slot);
      const autoRatio = calcAutoQuotaRatio(congestionIndex);

      const existing = db
        .prepare(
          "SELECT manual_ratio FROM slot_quota_rules WHERE zone_id = ? AND date = ? AND time_slot = ?",
        )
        .get(z.id, date, slot);
      const manualRatio = existing ? existing.manual_ratio : null;

      const finalRatio = manualRatio != null ? manualRatio : autoRatio;
      const finalQuota = Math.max(0, Math.round(baseQuota * finalRatio));

      const discount = getDiscountForSlot(z.id, date, slot, congestionIndex);

      const rule = {
        zone_id: z.id,
        date,
        time_slot: slot,
        base_quota: baseQuota,
        auto_ratio: autoRatio,
        manual_ratio: manualRatio,
        final_quota: finalQuota,
        has_discount: discount.has_discount,
        discount_rate: discount.discount_rate,
        discount_desc: discount.discount_desc,
      };

      db.prepare(
        `INSERT INTO slot_quota_rules
         (zone_id, date, time_slot, base_quota, auto_ratio, manual_ratio, final_quota, has_discount, discount_rate, discount_desc, created_at, updated_at)
         VALUES (@zone_id, @date, @time_slot, @base_quota, @auto_ratio, @manual_ratio, @final_quota, @has_discount, @discount_rate, @discount_desc, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT(zone_id, date, time_slot) DO UPDATE SET
           base_quota = excluded.base_quota,
           auto_ratio = excluded.auto_ratio,
           manual_ratio = COALESCE(excluded.manual_ratio, slot_quota_rules.manual_ratio),
           final_quota = excluded.final_quota,
           has_discount = excluded.has_discount,
           discount_rate = excluded.discount_rate,
           discount_desc = excluded.discount_desc,
           updated_at = CURRENT_TIMESTAMP`,
      ).run(rule);
      results.push(rule);
    }
  }
  return results;
}

function getSlotQuotaRules(date, zoneId = null) {
  let sql = `SELECT sqr.*, z.name as zone_name FROM slot_quota_rules sqr
             LEFT JOIN zones z ON z.id = sqr.zone_id
             WHERE sqr.date = ?`;
  const params = [date];
  if (zoneId) {
    sql += " AND sqr.zone_id = ?";
    params.push(zoneId);
  }
  sql += " ORDER BY sqr.zone_id, sqr.time_slot";
  return db.prepare(sql).all(...params);
}

function setManualQuotaRatio(zoneId, date, timeSlot, ratio) {
  const existing = db
    .prepare(
      "SELECT * FROM slot_quota_rules WHERE zone_id = ? AND date = ? AND time_slot = ?",
    )
    .get(zoneId, date, timeSlot);
  if (!existing) {
    calcAllSlotQuotaRules(date);
  }
  const clampedRatio = Math.max(0, Math.min(2, ratio));
  db.prepare(
    `UPDATE slot_quota_rules SET manual_ratio = ?, updated_at = CURRENT_TIMESTAMP
     WHERE zone_id = ? AND date = ? AND time_slot = ?`,
  ).run(clampedRatio, zoneId, date, timeSlot);

  const row = db
    .prepare("SELECT base_quota, auto_ratio FROM slot_quota_rules WHERE zone_id = ? AND date = ? AND time_slot = ?")
    .get(zoneId, date, timeSlot);
  const finalQuota = Math.max(0, Math.round(row.base_quota * clampedRatio));
  db.prepare(
    "UPDATE slot_quota_rules SET final_quota = ? WHERE zone_id = ? AND date = ? AND time_slot = ?",
  ).run(finalQuota, zoneId, date, timeSlot);
  return getSlotQuotaRules(date, zoneId).filter((r) => r.time_slot === timeSlot)[0];
}

function getSlotBookedCount(zoneId, date, timeSlot) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(count), 0) as cnt FROM appointments
     WHERE (zone_id = ? OR (? IS NULL AND zone_id IS NULL))
       AND date = ? AND time_slot = ? AND status != 'queued'`,
    )
    .get(zoneId, zoneId, date, timeSlot);
  return row.cnt;
}

function getSlotRemainingQuota(zoneId, date, timeSlot) {
  const rule = db
    .prepare(
      "SELECT final_quota FROM slot_quota_rules WHERE zone_id = ? AND date = ? AND time_slot = ?",
    )
    .get(zoneId, date, timeSlot);
  const finalQuota = rule ? rule.final_quota : calcBaseSlotQuota(zoneId, timeSlot);
  const booked = getSlotBookedCount(zoneId, date, timeSlot);
  return Math.max(0, finalQuota - booked);
}

function generateReshapeSuggestions(date) {
  const busyAppointments = db
    .prepare(
      `SELECT a.*, zsc.congestion_index FROM appointments a
     JOIN zone_slot_congestion zsc
       ON (a.zone_id = zsc.zone_id OR (a.zone_id IS NULL AND zsc.zone_id = (SELECT id FROM zones WHERE type = '码头' LIMIT 1)))
       AND a.date = zsc.date AND a.time_slot = zsc.time_slot
     WHERE a.date = ? AND a.status IN ('pending', 'queued')
       AND zsc.congestion_index >= 0.8
     ORDER BY zsc.congestion_index DESC, a.id ASC`,
    )
    .all(date);

  const suggestions = [];
  for (const apt of busyAppointments) {
    const adjacent = getAdjacentSlots(apt.time_slot, 2);
    for (const targetSlot of adjacent) {
      const zoneId = apt.zone_id || "pier";
      const targetCongestion = db
        .prepare(
          "SELECT congestion_index FROM zone_slot_congestion WHERE zone_id = ? AND date = ? AND time_slot = ?",
        )
        .get(zoneId, date, targetSlot);
      const ci = targetCongestion ? targetCongestion.congestion_index : 1;
      if (ci < 0.5 && getSlotRemainingQuota(zoneId, date, targetSlot) >= apt.count) {
        const discount = getDiscountForSlot(zoneId, date, targetSlot, ci);
        const existing = db
          .prepare(
            "SELECT id FROM reshape_records WHERE appointment_id = ? AND target_slot = ? AND status = 'suggested'",
          )
          .get(apt.id, targetSlot);
        if (!existing) {
          const info = db
            .prepare(
              `INSERT INTO reshape_records
             (appointment_id, zone_id, original_slot, target_slot, original_count, moved_count,
              reason, discount_applied, status, suggested_at)
             VALUES (?, ?, ?, ?, ?, ?, 'auto_suggest', ?, 'suggested', CURRENT_TIMESTAMP)`,
            )
            .run(
              apt.id,
              zoneId,
              apt.time_slot,
              targetSlot,
              apt.count,
              apt.count,
              discount.has_discount ? discount.discount_rate : null,
            );
          suggestions.push({
            id: info.lastInsertRowid,
            appointment_id: apt.id,
            visitor_name: apt.visitor_name,
            original_slot: apt.time_slot,
            target_slot: targetSlot,
            count: apt.count,
            congestion_index: ci,
            discount_applied: discount.has_discount ? discount.discount_rate : null,
            discount_desc: discount.discount_desc,
          });
        }
        break;
      }
    }
  }
  return suggestions;
}

function getReshapeSuggestions(date, status = null) {
  let sql = `SELECT rr.*, a.visitor_name, a.visitor_phone,
                    z1.name as zone_name,
                    zsc_o.congestion_index as original_congestion,
                    zsc_t.congestion_index as target_congestion
             FROM reshape_records rr
             LEFT JOIN appointments a ON a.id = rr.appointment_id
             LEFT JOIN zones z1 ON z1.id = rr.zone_id
             LEFT JOIN zone_slot_congestion zsc_o
               ON zsc_o.zone_id = rr.zone_id AND zsc_o.date = date(rr.suggested_at) AND zsc_o.time_slot = rr.original_slot
             LEFT JOIN zone_slot_congestion zsc_t
               ON zsc_t.zone_id = rr.zone_id AND zsc_t.date = date(rr.suggested_at) AND zsc_t.time_slot = rr.target_slot
             WHERE date(rr.suggested_at) = ?`;
  const params = [date];
  if (status) {
    sql += " AND rr.status = ?";
    params.push(status);
  }
  sql += " ORDER BY rr.suggested_at DESC";
  return db.prepare(sql).all(...params);
}

function acceptReshapeSuggestion(recordId) {
  const record = db
    .prepare("SELECT * FROM reshape_records WHERE id = ? AND status = 'suggested'")
    .get(recordId);
  if (!record) return { success: false, error: "改签建议不存在或已处理" };

  const apt = db
    .prepare("SELECT * FROM appointments WHERE id = ?")
    .get(record.appointment_id);
  if (!apt) return { success: false, error: "预约不存在" };
  if (apt.status === "arrived") return { success: false, error: "预约已签到，无法改签" };

  const remaining = getSlotRemainingQuota(record.zone_id, apt.date, record.target_slot);
  if (remaining < record.moved_count) {
    return { success: false, error: "目标时段名额不足" };
  }

  const moveCount = Math.min(record.moved_count, apt.count);
  if (moveCount < apt.count) {
    db.prepare("UPDATE appointments SET count = count - ? WHERE id = ?").run(
      moveCount,
      apt.id,
    );
    db.prepare(
      `INSERT INTO appointments
       (zone_id, time_slot, date, count, status, visitor_name, visitor_phone,
        original_slot, reshaped_from_id, discount_applied, queue_position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
    ).run(
      record.zone_id,
      record.target_slot,
      apt.date,
      moveCount,
      apt.status,
      apt.visitor_name,
      apt.visitor_phone,
      apt.time_slot,
      apt.id,
      record.discount_applied,
      apt.queue_position,
    );
  } else {
    db.prepare(
      `UPDATE appointments SET
         time_slot = ?,
         original_slot = ?,
         reshaped_from_id = ?,
         discount_applied = ?
       WHERE id = ?`,
    ).run(record.target_slot, apt.time_slot, apt.id, record.discount_applied, apt.id);
  }

  db.prepare(
    "UPDATE reshape_records SET status = 'accepted', accepted_at = CURRENT_TIMESTAMP, moved_count = ? WHERE id = ?",
  ).run(moveCount, recordId);

  const date = apt.date;
  calcAllCongestion(date);
  calcAllSlotQuotaRules(date);

  const zoneRow = db.prepare("SELECT name FROM zones WHERE id = ?").get(record.zone_id);
  db.prepare(
    `INSERT INTO control_commands (zone_id, command_type, content)
     VALUES (?, 'info', ?)`,
  ).run(
    record.zone_id,
    `错峰改签成功：${apt.visitor_name || "游客"} ${moveCount}人从${record.original_slot}改签至${record.target_slot}${record.discount_applied ? `，享${(record.discount_applied * 10).toFixed(1)}折优惠` : ""}`,
  );

  return { success: true, moved_count: moveCount };
}

function rejectReshapeSuggestion(recordId) {
  const record = db
    .prepare("SELECT * FROM reshape_records WHERE id = ? AND status = 'suggested'")
    .get(recordId);
  if (!record) return { success: false, error: "改签建议不存在或已处理" };
  db.prepare("UPDATE reshape_records SET status = 'rejected' WHERE id = ?").run(recordId);
  return { success: true };
}

function getOffPeakStats(date) {
  const zones = db.prepare("SELECT id, name, max_instant FROM zones").all();

  const zoneCongestion = [];
  for (const z of zones) {
    const congestion = db
      .prepare(
        `SELECT time_slot, congestion_index, status FROM zone_slot_congestion
       WHERE zone_id = ? AND date = ? ORDER BY time_slot`,
      )
      .all(z.id, date);
    const avgIndex =
      congestion.length > 0
        ? congestion.reduce((s, c) => s + c.congestion_index, 0) / congestion.length
        : 0;
    const overloadSlots = congestion.filter((c) => c.congestion_index >= 0.9).length;
    const idleSlots = congestion.filter((c) => c.congestion_index <= 0.4).length;
    zoneCongestion.push({
      zone_id: z.id,
      zone_name: z.name,
      max_instant: z.max_instant,
      avg_congestion_index: Math.round(avgIndex * 100) / 100,
      overload_slot_count: overloadSlots,
      idle_slot_count: idleSlots,
      by_slot: congestion,
    });
  }

  const reshapeStats = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN status = 'accepted' THEN moved_count ELSE 0 END), 0) as total_reshaped,
        COALESCE(SUM(CASE WHEN status = 'accepted' AND discount_applied IS NOT NULL THEN moved_count ELSE 0 END), 0) as discount_reshaped,
        COUNT(CASE WHEN status = 'accepted' THEN 1 END) as accept_count,
        COUNT(CASE WHEN status = 'suggested' THEN 1 END) as suggested_count,
        COUNT(CASE WHEN status = 'rejected' THEN 1 END) as rejected_count
      FROM reshape_records WHERE date(suggested_at) = ?`,
    )
    .get(date);

  const totalAptInPeak = db
    .prepare(
      `SELECT COALESCE(SUM(a.count), 0) as cnt
     FROM appointments a
     JOIN zone_slot_congestion zsc
       ON (a.zone_id = zsc.zone_id OR (a.zone_id IS NULL AND zsc.zone_id = 'pier'))
       AND a.date = zsc.date AND a.time_slot = zsc.time_slot
     WHERE a.date = ? AND zsc.congestion_index >= 0.7 AND a.status != 'queued'`,
    )
    .get(date).cnt;

  const discountRatio =
    reshapeStats.total_reshaped > 0
      ? Math.round((reshapeStats.discount_reshaped / reshapeStats.total_reshaped) * 10000) /
        10000
      : 0;

  return {
    date,
    zones: zoneCongestion,
    reshape: {
      total_reshaped_people: reshapeStats.total_reshaped,
      discount_reshaped_people: reshapeStats.discount_reshaped,
      discount_contribution_ratio: discountRatio,
      accept_count: reshapeStats.accept_count,
      suggested_count: reshapeStats.suggested_count,
      rejected_count: reshapeStats.rejected_count,
      peak_total_booked: totalAptInPeak,
      reshape_peak_ratio:
        totalAptInPeak > 0
          ? Math.round((reshapeStats.total_reshaped / totalAptInPeak) * 10000) / 10000
          : 0,
    },
  };
}

function runFullCycle(date) {
  calcAllCongestion(date);
  calcAllSlotQuotaRules(date);
  const suggestions = generateReshapeSuggestions(date);
  return {
    congestion_recalculated: true,
    quota_rules_recalculated: true,
    new_suggestions: suggestions.length,
  };
}

module.exports = {
  TIME_SLOTS,
  CONGESTION_THRESHOLDS,
  getTimeSlots,
  getCongestionStatus,
  getAdjacentSlots,
  calcHistoricalAvg,
  calcZoneSlotCongestion,
  calcAllCongestion,
  getCongestion,
  calcBaseSlotQuota,
  calcAutoQuotaRatio,
  getDiscountForSlot,
  calcAllSlotQuotaRules,
  getSlotQuotaRules,
  setManualQuotaRatio,
  getSlotBookedCount,
  getSlotRemainingQuota,
  generateReshapeSuggestions,
  getReshapeSuggestions,
  acceptReshapeSuggestion,
  rejectReshapeSuggestion,
  getOffPeakStats,
  runFullCycle,
};
