const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const dbDir = path.join(__dirname, "data");
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const dbPath = path.join(dbDir, "island_monitor.db");
const db = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS zones (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      max_instant INTEGER NOT NULL,
      max_daily INTEGER NOT NULL,
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS passenger_flow (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      date TEXT NOT NULL,
      enter_count INTEGER NOT NULL DEFAULT 0,
      exit_count INTEGER NOT NULL DEFAULT 0,
      reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS zone_status (
      zone_id TEXT PRIMARY KEY,
      current_count INTEGER NOT NULL DEFAULT 0,
      daily_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'normal',
      last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS island_status (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      total_on_island INTEGER NOT NULL DEFAULT 0,
      daily_total INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'normal',
      last_updated DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT,
      time_slot TEXT NOT NULL,
      date TEXT NOT NULL,
      count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      visitor_name TEXT,
      visitor_phone TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      arrived_at DATETIME,
      queue_position INTEGER,
      original_slot TEXT,
      reshaped_from_id INTEGER,
      discount_applied REAL,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS daily_appointment_stats (
      date TEXT PRIMARY KEY,
      total_quota INTEGER NOT NULL,
      booked_count INTEGER NOT NULL DEFAULT 0,
      arrived_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT,
      alert_type TEXT NOT NULL,
      alert_level TEXT NOT NULL,
      message TEXT NOT NULL,
      triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME,
      is_resolved INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS control_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT,
      command_type TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      issued_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      executor TEXT,
      acknowledged_at DATETIME,
      execution_result TEXT,
      is_acknowledged INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS flow_restriction_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME,
      reason TEXT,
      duration_minutes INTEGER,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS zone_slot_congestion (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT NOT NULL,
      date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      congestion_index REAL NOT NULL DEFAULT 0,
      predicted_enter INTEGER NOT NULL DEFAULT 0,
      booked_count INTEGER NOT NULL DEFAULT 0,
      historical_avg_enter INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'idle',
      calculated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (zone_id) REFERENCES zones(id),
      UNIQUE (zone_id, date, time_slot)
    );

    CREATE TABLE IF NOT EXISTS slot_quota_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT,
      date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      base_quota INTEGER NOT NULL DEFAULT 0,
      auto_ratio REAL NOT NULL DEFAULT 1.0,
      manual_ratio REAL,
      final_quota INTEGER NOT NULL DEFAULT 0,
      has_discount INTEGER NOT NULL DEFAULT 0,
      discount_rate REAL,
      discount_desc TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (zone_id) REFERENCES zones(id),
      UNIQUE (zone_id, date, time_slot)
    );

    CREATE TABLE IF NOT EXISTS reshape_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appointment_id INTEGER NOT NULL,
      zone_id TEXT,
      original_slot TEXT NOT NULL,
      target_slot TEXT NOT NULL,
      original_count INTEGER NOT NULL,
      moved_count INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT 'auto_suggest',
      discount_applied REAL,
      status TEXT NOT NULL DEFAULT 'suggested',
      suggested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      accepted_at DATETIME,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE TABLE IF NOT EXISTS discount_promotions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id TEXT,
      date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      discount_rate REAL NOT NULL DEFAULT 0.8,
      description TEXT NOT NULL,
      min_congestion_below REAL NOT NULL DEFAULT 0.5,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (zone_id) REFERENCES zones(id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_zone_date ON passenger_flow(zone_id, date);
    CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments(date, time_slot);
    CREATE INDEX IF NOT EXISTS idx_alerts_zone ON alerts(zone_id, triggered_at);
    CREATE INDEX IF NOT EXISTS idx_congestion_zone_date ON zone_slot_congestion(zone_id, date);
    CREATE INDEX IF NOT EXISTS idx_quota_zone_date ON slot_quota_rules(zone_id, date);
    CREATE INDEX IF NOT EXISTS idx_reshape_apt ON reshape_records(appointment_id);
  `);

  const islandStatus = db
    .prepare("SELECT COUNT(*) as cnt FROM island_status")
    .get();
  if (islandStatus.cnt === 0) {
    db.prepare(
      "INSERT INTO island_status (id, total_on_island, daily_total, status) VALUES (1, 0, 0, ?)",
    ).run("normal");
  }
}

initSchema();

function migrateSchema() {
  try {
    const cols = db
      .prepare("PRAGMA table_info(control_commands)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("status")) {
      db.exec(
        "ALTER TABLE control_commands ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'",
      );
    }
  } catch (e) {
    console.warn("控制指令表迁移跳过:", e.message);
  }
}
migrateSchema();

module.exports = db;
