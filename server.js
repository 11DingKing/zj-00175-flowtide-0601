const express = require("express");
const cors = require("cors");
const path = require("path");
const db = require("./db");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const today = () => new Date().toISOString().split("T")[0];

function calcStatus(current, maxInstant) {
  const ratio = current / maxInstant;
  if (ratio >= 1.0) return "red";
  if (ratio >= 0.8) return "yellow";
  return "normal";
}

function updateIslandTotal() {
  const zones = db
    .prepare("SELECT current_count, daily_count FROM zone_status")
    .all();
  const total = zones.reduce((s, z) => s + z.current_count, 0);
  const daily = zones.reduce((s, z) => s + z.daily_count, 0);
  const allZones = db
    .prepare(
      `SELECT zs.current_count, z.max_instant
     FROM zone_status zs JOIN zones z ON z.id = zs.zone_id`,
    )
    .all();
  const maxRatio = allZones.length
    ? Math.max(...allZones.map((z) => z.current_count / z.max_instant))
    : 0;
  let status = "normal";
  if (maxRatio >= 1.0) status = "red";
  else if (maxRatio >= 0.8) status = "yellow";
  db.prepare(
    "UPDATE island_status SET total_on_island = ?, daily_total = ?, status = ?, last_updated = CURRENT_TIMESTAMP WHERE id = 1",
  ).run(total, daily, status);
  return { total, daily, status };
}

function getTotalDailyQuota() {
  const rows = db.prepare("SELECT max_daily FROM zones").all();
  return rows.reduce((s, r) => s + r.max_daily, 0);
}

function getConfirmedBookedCount(date) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(count), 0) as cnt FROM appointments
     WHERE date = ? AND status != 'queued'`,
    )
    .get(date);
  return row.cnt;
}

function isIslandOrPierRestricted() {
  const island = db
    .prepare("SELECT status FROM island_status WHERE id = 1")
    .get();
  if (island && island.status === "red") return true;
  const pier = db
    .prepare(
      `SELECT zs.status FROM zone_status zs
     JOIN zones z ON z.id = zs.zone_id
     WHERE z.type = '码头'`,
    )
    .get();
  if (pier && pier.status === "red") return true;
  return false;
}

function recoverQueuedAppointments() {
  if (isIslandOrPierRestricted()) return 0;
  const date = today();
  let stats = db
    .prepare("SELECT * FROM daily_appointment_stats WHERE date = ?")
    .get(date);
  if (!stats) return 0;

  const quota = stats.total_quota;
  let recovered = 0;
  const queuedList = db
    .prepare(
      `SELECT * FROM appointments WHERE date = ? AND status = 'queued'
     ORDER BY queue_position ASC, id ASC`,
    )
    .all(date);

  for (const apt of queuedList) {
    if (isIslandOrPierRestricted()) break;
    const currentBooked = getConfirmedBookedCount(date);
    if (currentBooked + apt.count > quota) break;
    db.prepare(
      `UPDATE appointments SET status = 'pending', queue_position = NULL WHERE id = ?`,
    ).run(apt.id);
    recovered += apt.count;
  }

  if (recovered > 0) {
    const newBooked = getConfirmedBookedCount(date);
    db.prepare(
      "UPDATE daily_appointment_stats SET booked_count = ? WHERE date = ?",
    ).run(newBooked, date);
  }
  return recovered;
}

function checkAndCreateAlert(zoneId, oldStatus, newStatus) {
  if (oldStatus === newStatus) return;
  const zone = db.prepare("SELECT * FROM zones WHERE id = ?").get(zoneId);
  const zoneStatus = db
    .prepare("SELECT current_count FROM zone_status WHERE zone_id = ?")
    .get(zoneId);
  if (newStatus === "yellow") {
    db.prepare(
      `INSERT INTO alerts (zone_id, alert_type, alert_level, message, is_resolved)
      VALUES (?, 'capacity', 'yellow', ?, 0)`,
    ).run(
      zoneId,
      `${zone.name}当前在园人数${zoneStatus.current_count}人，已达最大瞬时承载量80%，请注意客流疏导`,
    );
  } else if (newStatus === "red") {
    db.prepare(
      `INSERT INTO alerts (zone_id, alert_type, alert_level, message, is_resolved)
      VALUES (?, 'capacity', 'red', ?, 0)`,
    ).run(
      zoneId,
      `${zone.name}当前在园人数${zoneStatus.current_count}人，已达/超过最大瞬时承载量${zone.max_instant}人，立即启动限流措施`,
    );
    db.prepare(
      `INSERT INTO flow_restriction_logs (zone_id, started_at, reason)
      VALUES (?, CURRENT_TIMESTAMP, ?)`,
    ).run(zoneId, "瞬时超载限流");
  } else if (
    (oldStatus === "yellow" || oldStatus === "red") &&
    newStatus === "normal"
  ) {
    db.prepare(
      "UPDATE alerts SET is_resolved = 1, resolved_at = CURRENT_TIMESTAMP WHERE zone_id = ? AND is_resolved = 0",
    ).run(zoneId);
    db.prepare(
      `UPDATE flow_restriction_logs SET ended_at = CURRENT_TIMESTAMP,
      duration_minutes = CAST((julianday(CURRENT_TIMESTAMP) - julianday(started_at)) * 24 * 60 AS INTEGER)
      WHERE zone_id = ? AND ended_at IS NULL`,
    ).run(zoneId);
    updateIslandTotal();
    recoverQueuedAppointments();
  }
}

function autoArriveAppointments(zoneId, timeSlot, date, enterCount) {
  if (enterCount <= 0) return 0;
  let remaining = enterCount;
  let arrivedTotal = 0;

  const candidates = db
    .prepare(
      `SELECT * FROM appointments
     WHERE date = ? AND status IN ('pending', 'queued')
     ORDER BY CASE WHEN time_slot = ? THEN 0 ELSE 1 END,
              status = 'pending' DESC,
              queue_position ASC, id ASC`,
    )
    .all(date, timeSlot);

  for (const apt of candidates) {
    if (remaining <= 0) break;
    const take = Math.min(apt.count, remaining);
    if (take === apt.count) {
      db.prepare(
        `UPDATE appointments SET status = 'arrived', arrived_at = CURRENT_TIMESTAMP WHERE id = ?`,
      ).run(apt.id);
    } else {
      db.prepare(`UPDATE appointments SET count = count - ? WHERE id = ?`).run(
        take,
        apt.id,
      );
      db.prepare(
        `INSERT INTO appointments (time_slot, date, count, status, visitor_name, visitor_phone, queue_position, arrived_at)
       VALUES (?, ?, ?, 'arrived', ?, ?, ?, CURRENT_TIMESTAMP)`,
      ).run(
        apt.time_slot,
        apt.date,
        take,
        apt.visitor_name,
        apt.visitor_phone,
        apt.queue_position,
      );
    }
    arrivedTotal += take;
    remaining -= take;
  }

  if (arrivedTotal > 0) {
    db.prepare(
      `UPDATE daily_appointment_stats SET arrived_count = arrived_count + ?,
       booked_count = (SELECT COALESCE(SUM(count),0) FROM appointments WHERE date = ? AND status != 'queued')
       WHERE date = ?`,
    ).run(arrivedTotal, date, date);
  }
  return arrivedTotal;
}

app.get("/api/zones", (req, res) => {
  const zones = db
    .prepare(
      `
    SELECT z.*, zs.current_count, zs.daily_count, zs.status, zs.last_updated
    FROM zones z LEFT JOIN zone_status zs ON z.id = zs.zone_id
  `,
    )
    .all();
  res.json(zones);
});

app.get("/api/zones/:id", (req, res) => {
  const zone = db
    .prepare(
      `
    SELECT z.*, zs.current_count, zs.daily_count, zs.status, zs.last_updated
    FROM zones z LEFT JOIN zone_status zs ON z.id = zs.zone_id
    WHERE z.id = ?
  `,
    )
    .get(req.params.id);
  if (!zone) return res.status(404).json({ error: "片区不存在" });
  res.json(zone);
});

app.get("/api/island/status", (req, res) => {
  const status = db.prepare("SELECT * FROM island_status WHERE id = 1").get();
  const zones = db
    .prepare(
      `
    SELECT z.id, z.name, z.type, z.max_instant, z.max_daily,
           zs.current_count, zs.daily_count, zs.status
    FROM zones z LEFT JOIN zone_status zs ON z.id = zs.zone_id
  `,
    )
    .all();
  res.json({ ...status, zones });
});

app.post("/api/passenger-flow/report", (req, res) => {
  const { zone_id, time_slot, enter_count, exit_count } = req.body;
  if (!zone_id || !time_slot || enter_count == null || exit_count == null) {
    return res.status(400).json({ error: "缺少必要参数" });
  }
  const zone = db.prepare("SELECT * FROM zones WHERE id = ?").get(zone_id);
  if (!zone) return res.status(404).json({ error: "片区不存在" });

  const date = today();
  db.prepare(
    `INSERT INTO passenger_flow (zone_id, time_slot, date, enter_count, exit_count)
    VALUES (?, ?, ?, ?, ?)`,
  ).run(zone_id, time_slot, date, enter_count, exit_count);

  const current = db
    .prepare("SELECT * FROM zone_status WHERE zone_id = ?")
    .get(zone_id);
  const oldStatus = current ? current.status : "normal";
  const newCurrent =
    (current ? current.current_count : 0) + enter_count - exit_count;
  const newDaily = (current ? current.daily_count : 0) + enter_count;
  const newStatus = calcStatus(Math.max(0, newCurrent), zone.max_instant);

  if (current) {
    db.prepare(
      `UPDATE zone_status SET current_count = ?, daily_count = ?, status = ?, last_updated = CURRENT_TIMESTAMP
      WHERE zone_id = ?`,
    ).run(Math.max(0, newCurrent), newDaily, newStatus, zone_id);
  } else {
    db.prepare(
      `INSERT INTO zone_status (zone_id, current_count, daily_count, status)
      VALUES (?, ?, ?, ?)`,
    ).run(zone_id, Math.max(0, newCurrent), newDaily, newStatus);
  }

  checkAndCreateAlert(zone_id, oldStatus, newStatus);
  const island = updateIslandTotal();

  const arrived = autoArriveAppointments(zone_id, time_slot, date, enter_count);

  res.json({
    zone_id,
    current_count: Math.max(0, newCurrent),
    daily_count: newDaily,
    status: newStatus,
    island_total: island.total,
    auto_arrived: arrived,
  });
});

app.get("/api/passenger-flow/curve", (req, res) => {
  const { date = today() } = req.query;
  const zones = db.prepare("SELECT id, name FROM zones").all();
  const result = {};
  for (const z of zones) {
    const flows = db
      .prepare(
        `
      SELECT time_slot, SUM(enter_count) as enter_sum, SUM(exit_count) as exit_sum
      FROM passenger_flow WHERE zone_id = ? AND date = ?
      GROUP BY time_slot ORDER BY time_slot
    `,
      )
      .all(z.id, date);
    result[z.id] = { name: z.name, flows };
  }
  res.json({ date, zones: result });
});

app.get("/api/alerts", (req, res) => {
  const { resolved } = req.query;
  let sql = `
    SELECT a.*, z.name as zone_name, z.type as zone_type
    FROM alerts a LEFT JOIN zones z ON a.zone_id = z.id
  `;
  const params = [];
  if (resolved !== undefined) {
    sql += " WHERE a.is_resolved = ?";
    params.push(resolved === "true" || resolved === "1" ? 1 : 0);
  }
  sql += " ORDER BY a.triggered_at DESC";
  const alerts = db.prepare(sql).all(...params);
  res.json(alerts);
});

app.post("/api/alerts/:id/resolve", (req, res) => {
  const alert = db
    .prepare("SELECT * FROM alerts WHERE id = ?")
    .get(req.params.id);
  if (!alert) return res.status(404).json({ error: "预警不存在" });
  db.prepare(
    "UPDATE alerts SET is_resolved = 1, resolved_at = CURRENT_TIMESTAMP WHERE id = ?",
  ).run(req.params.id);
  res.json({ success: true });
});

app.get("/api/appointments/stats", (req, res) => {
  const { date = today() } = req.query;
  const sums = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN status != 'queued' THEN count ELSE 0 END), 0) as booked,
        COALESCE(SUM(CASE WHEN status = 'arrived' THEN count ELSE 0 END), 0) as arrived
      FROM appointments WHERE date = ?`,
    )
    .get(date);
  let stats = db
    .prepare("SELECT * FROM daily_appointment_stats WHERE date = ?")
    .get(date);
  const quota = stats ? stats.total_quota : getTotalDailyQuota();
  const finalStats = {
    date,
    total_quota: quota,
    booked_count: sums.booked,
    arrived_count: sums.arrived,
  };
  if (stats) {
    db.prepare(
      "UPDATE daily_appointment_stats SET booked_count = ?, arrived_count = ? WHERE date = ?",
    ).run(sums.booked, sums.arrived, date);
  } else {
    db.prepare(
      "INSERT INTO daily_appointment_stats (date, total_quota, booked_count, arrived_count) VALUES (?, ?, ?, ?)",
    ).run(date, quota, sums.booked, sums.arrived);
  }
  const bySlot = db
    .prepare(
      `
    SELECT time_slot, SUM(count) as total,
           SUM(CASE WHEN status = 'arrived' THEN count ELSE 0 END) as arrived,
           SUM(CASE WHEN status = 'pending' THEN count ELSE 0 END) as pending,
           SUM(CASE WHEN status = 'queued' THEN count ELSE 0 END) as queued
    FROM appointments WHERE date = ? GROUP BY time_slot ORDER BY time_slot
  `,
    )
    .all(date);
  res.json({ date, stats: finalStats, by_slot: bySlot });
});

app.get("/api/appointments", (req, res) => {
  const { date = today(), status } = req.query;
  let sql = "SELECT * FROM appointments WHERE date = ?";
  const params = [date];
  if (status) {
    sql += " AND status = ?";
    params.push(status);
  }
  sql += " ORDER BY time_slot, id";
  const list = db.prepare(sql).all(...params);
  res.json(list);
});

app.post("/api/appointments", (req, res) => {
  const { time_slot, count, visitor_name, visitor_phone } = req.body;
  if (!time_slot || !count)
    return res.status(400).json({ error: "缺少必要参数" });

  const date = today();
  let stats = db
    .prepare("SELECT * FROM daily_appointment_stats WHERE date = ?")
    .get(date);
  if (!stats) {
    const quota = getTotalDailyQuota();
    db.prepare(
      "INSERT INTO daily_appointment_stats (date, total_quota, booked_count, arrived_count) VALUES (?, ?, 0, 0)",
    ).run(date, quota);
    stats = { total_quota: quota, booked_count: 0 };
  }

  const isRestricted = isIslandOrPierRestricted();
  const confirmedBooked = getConfirmedBookedCount(date);

  if (confirmedBooked + count > stats.total_quota) {
    return res
      .status(400)
      .json({ error: "今日预约名额已满，已停止放号", code: "QUOTA_FULL" });
  }

  let appointmentStatus = "pending";
  let queuePosition = null;
  if (isRestricted) {
    const pendingCount = db
      .prepare(
        "SELECT COUNT(*) as cnt FROM appointments WHERE date = ? AND status = 'queued'",
      )
      .get(date).cnt;
    queuePosition = pendingCount + 1;
    appointmentStatus = "queued";
  }

  const info = db
    .prepare(
      `INSERT INTO appointments (time_slot, date, count, status, visitor_name, visitor_phone, queue_position)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      time_slot,
      date,
      count,
      appointmentStatus,
      visitor_name || "",
      visitor_phone || "",
      queuePosition,
    );

  if (appointmentStatus !== "queued") {
    db.prepare(
      "UPDATE daily_appointment_stats SET booked_count = booked_count + ? WHERE date = ?",
    ).run(count, date);
  } else {
    db.prepare(
      "UPDATE daily_appointment_stats SET booked_count = ? WHERE date = ?",
    ).run(confirmedBooked, date);
  }

  res.json({
    id: info.lastInsertRowid,
    status: appointmentStatus,
    queue_position: queuePosition,
    message:
      appointmentStatus === "queued" ? "限流中，已加入排队候补" : "预约成功",
  });
});

app.post("/api/appointments/:id/arrive", (req, res) => {
  const apt = db
    .prepare("SELECT * FROM appointments WHERE id = ?")
    .get(req.params.id);
  if (!apt) return res.status(404).json({ error: "预约不存在" });
  if (apt.status === "arrived")
    return res.status(400).json({ error: "预约已签到" });
  const wasQueued = apt.status === "queued";
  db.prepare(
    `UPDATE appointments SET status = 'arrived', arrived_at = CURRENT_TIMESTAMP WHERE id = ?`,
  ).run(req.params.id);
  if (wasQueued) {
    db.prepare(
      `UPDATE daily_appointment_stats SET
         arrived_count = arrived_count + ?,
         booked_count = (SELECT COALESCE(SUM(count),0) FROM appointments WHERE date = ? AND status != 'queued')
       WHERE date = ?`,
    ).run(apt.count, apt.date, apt.date);
  } else {
    db.prepare(
      "UPDATE daily_appointment_stats SET arrived_count = arrived_count + ? WHERE date = ?",
    ).run(apt.count, apt.date);
  }
  res.json({ success: true });
});

app.get("/api/control-commands", (req, res) => {
  const commands = db
    .prepare(
      `
    SELECT c.*, z.name as zone_name FROM control_commands c
    LEFT JOIN zones z ON c.zone_id = z.id
    ORDER BY c.issued_at DESC
  `,
    )
    .all();
  res.json(commands);
});

app.post("/api/control-commands", (req, res) => {
  const { zone_id, command_type, content } = req.body;
  if (!command_type || !content)
    return res.status(400).json({ error: "缺少必要参数" });
  const info = db
    .prepare(
      `INSERT INTO control_commands (zone_id, command_type, content)
    VALUES (?, ?, ?)`,
    )
    .run(zone_id || null, command_type, content);
  const cmd = db
    .prepare("SELECT * FROM control_commands WHERE id = ?")
    .get(info.lastInsertRowid);
  res.json(cmd);
});

app.post("/api/control-commands/:id/acknowledge", (req, res) => {
  const { executor, execution_result } = req.body;
  const cmd = db
    .prepare("SELECT * FROM control_commands WHERE id = ?")
    .get(req.params.id);
  if (!cmd) return res.status(404).json({ error: "指令不存在" });
  db.prepare(
    `UPDATE control_commands SET executor = ?, execution_result = ?, acknowledged_at = CURRENT_TIMESTAMP, is_acknowledged = 1
    WHERE id = ?`,
  ).run(executor || "", execution_result || "", req.params.id);
  res.json({ success: true });
});

app.get("/api/statistics", (req, res) => {
  const { date = today() } = req.query;
  const zones = db.prepare("SELECT id, name, max_instant FROM zones").all();

  const zoneStats = [];
  for (const z of zones) {
    const flow = db
      .prepare(
        `SELECT time_slot, SUM(enter_count) as enter_sum FROM passenger_flow
      WHERE zone_id = ? AND date = ? GROUP BY time_slot ORDER BY time_slot`,
      )
      .all(z.id, date);
    const alerts = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM alerts WHERE zone_id = ?
      AND date(triggered_at) = ?`,
      )
      .get(z.id, date).cnt;
    const restrictions = db
      .prepare(
        `SELECT COALESCE(SUM(
      CASE WHEN ended_at IS NOT NULL THEN duration_minutes
           ELSE CAST((julianday(CURRENT_TIMESTAMP) - julianday(started_at)) * 24 * 60 AS INTEGER)
      END), 0) as total_min
      FROM flow_restriction_logs WHERE zone_id = ? AND date(started_at) = ?`,
      )
      .get(z.id, date).total_min;
    zoneStats.push({
      id: z.id,
      name: z.name,
      max_instant: z.max_instant,
      flow_curve: flow,
      alert_count: alerts,
      restriction_minutes: restrictions,
    });
  }

  const aptSums = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN status != 'queued' THEN count ELSE 0 END), 0) as booked_count,
        COALESCE(SUM(CASE WHEN status = 'arrived' THEN count ELSE 0 END), 0) as arrived_count
      FROM appointments WHERE date = ?`,
    )
    .get(date);
  const rawStats = db
    .prepare("SELECT * FROM daily_appointment_stats WHERE date = ?")
    .get(date);
  const total_quota = rawStats ? rawStats.total_quota : getTotalDailyQuota();
  const aptStats = {
    date,
    total_quota,
    booked_count: aptSums.booked_count,
    arrived_count: aptSums.arrived_count,
  };
  if (rawStats) {
    db.prepare(
      "UPDATE daily_appointment_stats SET booked_count = ?, arrived_count = ? WHERE date = ?",
    ).run(aptSums.booked_count, aptSums.arrived_count, date);
  } else {
    db.prepare(
      "INSERT INTO daily_appointment_stats (date, total_quota, booked_count, arrived_count) VALUES (?, ?, ?, ?)",
    ).run(date, total_quota, aptSums.booked_count, aptSums.arrived_count);
  }
  const conversionRate =
    aptStats.booked_count > 0
      ? Math.round((aptStats.arrived_count / aptStats.booked_count) * 10000) /
        10000
      : 0;

  const totalAlerts = db
    .prepare(
      `SELECT alert_level, COUNT(*) as cnt FROM alerts
    WHERE date(triggered_at) = ? GROUP BY alert_level`,
    )
    .all(date);

  res.json({
    date,
    zones: zoneStats,
    appointment: { ...aptStats, conversion_rate: conversionRate },
    alerts_by_level: totalAlerts,
  });
});

app.get("/api/restriction-logs", (req, res) => {
  const logs = db
    .prepare(
      `
    SELECT r.*, z.name as zone_name FROM flow_restriction_logs r
    LEFT JOIN zones z ON r.zone_id = z.id
    ORDER BY r.started_at DESC
  `,
    )
    .all();
  res.json(logs);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🏝️  海岛客流动态监测系统已启动`);
  console.log(`📡 服务端口: ${PORT}`);
  console.log(`🖥️  访问地址: http://localhost:${PORT}`);
});
