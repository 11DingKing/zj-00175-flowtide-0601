const path = require("path");
const fs = require("fs");

const today = new Date().toISOString().split("T")[0];
const timeSlots = [];
for (let h = 8; h <= 18; h++) {
  timeSlots.push(
    `${String(h).padStart(2, "0")}:00-${String(h + 1).padStart(2, "0")}:00`,
  );
}

const zones = [
  {
    id: "beach",
    name: "金沙沙滩",
    type: "沙滩",
    max_instant: 500,
    max_daily: 3000,
    description: "岛西主要沙滩景区，沙质细腻",
  },
  {
    id: "boardwalk",
    name: "海岸栈道",
    type: "栈道",
    max_instant: 300,
    max_daily: 2000,
    description: "环岛滨海木栈道，全长2.5公里",
  },
  {
    id: "corridor",
    name: "山林廊道",
    type: "廊道",
    max_instant: 200,
    max_daily: 1500,
    description: "山脊观景廊道，可俯瞰全岛",
  },
  {
    id: "pier",
    name: "接驳码头",
    type: "码头",
    max_instant: 150,
    max_daily: 5000,
    description: "游客进出岛的主要接驳码头",
  },
  {
    id: "viewpoint",
    name: "灯塔观景台",
    type: "观景台",
    max_instant: 100,
    max_daily: 1200,
    description: "百年灯塔，全岛制高点",
  },
];

function clearAll(db) {
  db.exec(`
    DELETE FROM passenger_flow;
    DELETE FROM zone_status;
    DELETE FROM appointments;
    DELETE FROM daily_appointment_stats;
    DELETE FROM alerts;
    DELETE FROM control_commands;
    DELETE FROM flow_restriction_logs;
    DELETE FROM zones;
    DELETE FROM island_status;
  `);
}

function seedZones(db) {
  const stmt =
    db.prepare(`INSERT INTO zones (id, name, type, max_instant, max_daily, description)
    VALUES (@id, @name, @type, @max_instant, @max_daily, @description)`);
  const tx = db.transaction((list) => {
    for (const z of list) stmt.run(z);
  });
  tx(zones);
}

function seedPassengerFlow(db) {
  const flowData = [];
  for (const zone of zones) {
    for (let i = 0; i < timeSlots.length; i++) {
      const slot = timeSlots[i];
      const baseEnter =
        Math.floor(Math.random() * (zone.max_instant * 0.4)) +
        Math.floor(zone.max_instant * 0.1);
      flowData.push({
        zone_id: zone.id,
        time_slot: slot,
        date: today,
        enter_count: baseEnter,
        exit_count: Math.floor(baseEnter * (0.3 + Math.random() * 0.4)),
      });
    }
  }
  const stmt =
    db.prepare(`INSERT INTO passenger_flow (zone_id, time_slot, date, enter_count, exit_count)
    VALUES (@zone_id, @time_slot, @date, @enter_count, @exit_count)`);
  const tx = db.transaction((list) => {
    for (const f of list) stmt.run(f);
  });
  tx(flowData);
}

function seedZoneStatus(db) {
  const statusConfigs = [
    { zone_id: "beach", current: 450, daily: 2650, status: "yellow" },
    { zone_id: "boardwalk", current: 310, daily: 1890, status: "red" },
    { zone_id: "corridor", current: 140, daily: 980, status: "normal" },
    { zone_id: "pier", current: 95, daily: 3200, status: "normal" },
    { zone_id: "viewpoint", current: 70, daily: 760, status: "normal" },
  ];
  const stmt =
    db.prepare(`INSERT INTO zone_status (zone_id, current_count, daily_count, status)
    VALUES (@zone_id, @current, @daily, @status)`);
  const tx = db.transaction((list) => {
    for (const s of list) stmt.run(s);
  });
  tx(statusConfigs);
}

function seedIslandStatus(db) {
  const total = 450 + 310 + 140 + 95 + 70;
  const daily = 2650 + 1890 + 980 + 3200 + 760;
  db.prepare(
    `INSERT INTO island_status (id, total_on_island, daily_total, status)
    VALUES (1, ?, ?, ?)`,
  ).run(total, daily, "yellow");
}

function seedAppointments(db) {
  const zoneIds = zones.map((z) => z.id);
  const appointments = [];
  for (let i = 0; i < timeSlots.length; i++) {
    const slot = timeSlots[i];
    const isPeak = i >= 3 && i <= 7;
    const count = isPeak
      ? 250 + Math.floor(Math.random() * 200)
      : 80 + Math.floor(Math.random() * 120);
    for (let j = 0; j < Math.ceil(count / 10); j++) {
      const batchCount = Math.min(10, count - j * 10);
      const status =
        i < 4
          ? Math.random() > 0.3
            ? "arrived"
            : "pending"
          : i < 8
            ? Math.random() > 0.5
              ? "arrived"
              : "pending"
            : "pending";
      const zIdx = Math.floor(Math.random() * zoneIds.length);
      appointments.push({
        zone_id: zoneIds[zIdx],
        time_slot: slot,
        date: today,
        count: batchCount,
        status: status,
        visitor_name: `游客团体${i * 100 + j}`,
        visitor_phone: `138${String(10000000 + Math.floor(Math.random() * 89999999)).padStart(8, "0")}`,
        arrived_at: status === "arrived" ? new Date().toISOString() : null,
      });
    }
  }
  const stmt =
    db.prepare(`INSERT INTO appointments (zone_id, time_slot, date, count, status, visitor_name, visitor_phone, arrived_at)
    VALUES (@zone_id, @time_slot, @date, @count, @status, @visitor_name, @visitor_phone, @arrived_at)`);
  const tx = db.transaction((list) => {
    for (const a of list) stmt.run(a);
  });
  tx(appointments);

  const dailyQuota = zones.reduce((s, z) => s + z.max_daily, 0);
  const bookedCount = appointments
    .filter((a) => a.status !== "queued")
    .reduce((sum, a) => sum + a.count, 0);
  const arrivedCount = appointments
    .filter((a) => a.status === "arrived")
    .reduce((sum, a) => sum + a.count, 0);
  db.prepare(
    `INSERT INTO daily_appointment_stats (date, total_quota, booked_count, arrived_count)
    VALUES (?, ?, ?, ?)`,
  ).run(today, dailyQuota, bookedCount, arrivedCount);
}

function seedAlerts(db) {
  const alerts = [
    {
      zone_id: "beach",
      alert_type: "capacity",
      alert_level: "yellow",
      message:
        "金沙沙滩当前在园人数450人，已达最大瞬时承载量90%，请注意客流疏导",
      is_resolved: 0,
    },
    {
      zone_id: "boardwalk",
      alert_type: "capacity",
      alert_level: "red",
      message:
        "海岸栈道当前在园人数310人，已超过最大瞬时承载量300人，立即启动限流措施",
      is_resolved: 0,
    },
  ];
  const stmt =
    db.prepare(`INSERT INTO alerts (zone_id, alert_type, alert_level, message, is_resolved)
    VALUES (@zone_id, @alert_type, @alert_level, @message, @is_resolved)`);
  const tx = db.transaction((list) => {
    for (const a of list) stmt.run(a);
  });
  tx(alerts);
}

function seedControlCommands(db) {
  const commands = [
    {
      zone_id: "boardwalk",
      command_type: "diversion",
      content: "海岸栈道已超载，请入口停止放行，安排人员引导游客向山林廊道分流",
      executor: "现场管理组",
      is_acknowledged: 1,
      acknowledged_at: new Date(Date.now() - 300000).toISOString(),
      execution_result:
        "已安排2名安保人员在栈道入口值守，引导游客约80人前往山林廊道",
    },
  ];
  const stmt =
    db.prepare(`INSERT INTO control_commands (zone_id, command_type, content, executor, acknowledged_at, execution_result, is_acknowledged)
    VALUES (@zone_id, @command_type, @content, @executor, @acknowledged_at, @execution_result, @is_acknowledged)`);
  const tx = db.transaction((list) => {
    for (const c of list) stmt.run(c);
  });
  tx(commands);
}

function seedFlowRestriction(db) {
  db.prepare(
    `INSERT INTO flow_restriction_logs (zone_id, started_at, reason, duration_minutes)
    VALUES (?, ?, ?, ?)`,
  ).run(
    "boardwalk",
    new Date(Date.now() - 600000).toISOString(),
    "瞬时超载限流",
    null,
  );
}

function run() {
  const dbDir = path.join(__dirname, "data");
  if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, "island_monitor.db");
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

  delete require.cache[require.resolve("./db")];
  const db = require("./db");

  clearAll(db);
  seedZones(db);
  seedPassengerFlow(db);
  seedZoneStatus(db);
  seedIslandStatus(db);
  seedAppointments(db);
  seedAlerts(db);
  seedControlCommands(db);
  seedFlowRestriction(db);

  const peakShift = require("./peak-shift");
  peakShift.runFullCycle(today);
  peakShift.generateReshapeSuggestions(today);

  console.log(`✅ 数据初始化完成！`);
  console.log(`📅 日期: ${today}`);
  console.log(`🏝️  已加载 ${zones.length} 个片区`);
  console.log(`📊 已生成 ${timeSlots.length} 个时段的客流数据`);
  console.log(`⚠️  已设置预警: 沙滩(黄色)、栈道(红色)`);
  console.log(`⚡ 错峰调控数据已生成`);
  console.log(`📍 数据库: ${dbPath}`);
}

run();
