// ✅ Refactored version using mysql2/promise and connection pool
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const pool = mysql.createPool({
  uri: process.env.DATABASE_URL,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000
});

const query = async (sql, params = []) => {
  const [rows] = await pool.query(sql, params);
  return rows;
};

// Short-lived in-memory sessions for the Flutter dashboard API.
const appSessions = new Map();
const roleKind = (value) => {
  const role = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (['employer', 'owner', 'admin', 'head admin', 'นายจ้าง', 'เจ้าของร้าน', 'ผู้จัดการ'].includes(role)) return 'employer';
  if (['employee', 'staff', 'cashier', 'ลูกจ้าง', 'พนักงาน'].includes(role)) return 'employee';
  return null;
};
const requireAppSession = (req, res, next) => {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const session = appSessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (session) appSessions.delete(token);
    return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่' });
  }
  req.appSession = session;
  next();
};
const requireEmployer = (req, res, next) => {
  if (req.appSession?.role !== 'employer') return res.status(403).json({ error: 'รายงานยอดขายสำหรับนายจ้างเท่านั้น' });
  next();
};

// Flutter-only endpoints. Existing Android/Node routes below stay available.
// Readiness probe used by the Flutter startup screen. It returns ready only
// after both the web process and its TiDB connection can answer a query.
app.get('/api/health', async (_req, res) => {
  try {
    await query('SELECT 1 AS ready');
    return res.status(200).json({ ok: true, service: 'moosod-pos-api' });
  } catch (err) {
    console.error('Readiness check error:', err);
    return res.status(503).json({ ok: false, error: 'เซิร์ฟเวอร์หรือฐานข้อมูลยังไม่พร้อม' });
  }
});

app.post('/api/login', async (req, res) => {
  const user_id = req.body?.user_id ?? req.body?.username;
  const password = req.body?.password;
  if (!user_id || !password) return res.status(400).json({ error: 'กรอกรหัสผู้ใช้และรหัสผ่าน' });
  try {
    const users = await query('SELECT user_id,user_name,role,password FROM users WHERE user_id = ? LIMIT 1', [user_id]);
    const user = users[0];
    const accountRole = user ? roleKind(user.role) : null;
    if (!user || !accountRole || !(await bcrypt.compare(String(password), user.password))) {
      return res.status(401).json({ error: 'รหัสผู้ใช้หรือรหัสผ่านไม่ถูกต้อง หรือบัญชียังไม่มี role ที่รองรับ' });
    }
    const token = crypto.randomBytes(40).toString('base64url');
    const safeUser = { user_id: user.user_id, user_name: user.user_name, role: accountRole };
    appSessions.set(token, { ...safeUser, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
    return res.json({ token, expires_in: 43200, user: safeUser });
  } catch (err) {
    console.error('Flutter login error:', err);
    return res.status(503).json({ error: 'เข้าสู่ระบบไม่ได้ กรุณาลองใหม่' });
  }
});

app.get('/api/me', requireAppSession, (req, res) => {
  const { user_id, user_name, role } = req.appSession;
  res.json({ user: { user_id, user_name, role } });
});

app.post('/api/logout', requireAppSession, (req, res) => {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  appSessions.delete(token);
  res.json({ ok: true });
});

app.get('/api/catalog', requireAppSession, async (_req, res) => {
  try {
    const products = await query(`
      SELECT p.idProduct AS id, p.ProductName AS name,
             p.Price_gram AS price, p.quantity * 1000 AS stock,
             p.img, p.ProductType_idProductType AS type_id,
             t.ProductType_Name AS type_name
      FROM product p
      LEFT JOIN producttype t ON t.idProductType = p.ProductType_idProductType
      WHERE p.isDeleted = 0
      ORDER BY p.ProductName
    `);
    res.json({ products });
  } catch (err) {
    console.error('Flutter catalog error:', err);
    res.status(503).json({ error: 'โหลดสินค้าไม่ได้ กรุณาลองใหม่' });
  }
});

app.get('/api/dashboard', requireAppSession, requireEmployer, async (req, res) => {
  const { from, to } = req.query;
  const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
  if (!validDate(from) || !validDate(to) || to < from || (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 366) {
    return res.status(400).json({ error: 'ช่วงวันที่ไม่ถูกต้อง (เลือกได้ไม่เกิน 367 วัน)' });
  }
  try {
    const paymentColumn = await query(`
      SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'payment_method'
    `);
    const hasPayment = paymentColumn.length > 0;
    const method = hasPayment ? 'o.payment_method' : 'NULL';
    const rows = await query(`
      SELECT o.id AS order_id, DATE_FORMAT(o.created_at, '%Y-%m-%d') AS order_day,
             ${method} AS payment_method, d.product_name, d.product_weight, d.product_price
      FROM orders o JOIN orderdetail d ON d.order_id = o.id
      WHERE o.created_at >= ? AND o.created_at < DATE_ADD(?, INTERVAL 1 DAY)
        AND d.isDelete = 0
      ORDER BY o.created_at, o.id
    `, [`${from} 00:00:00`, `${to} 00:00:00`]);
    const orderMap = new Map();
    const productMap = new Map();
    const dailyMap = new Map();
    const money = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
    for (const row of rows) {
      const id = String(row.order_id);
      const order = orderMap.get(id) || { method: row.payment_method, total: 0, date: row.order_day };
      const weight = Number(row.product_weight || 0);
      const price = Number(row.product_price || 0);
      const amount = weight * price;
      order.total += amount;
      orderMap.set(id, order);
      const name = String(row.product_name || 'ไม่ระบุสินค้า');
      const item = productMap.get(name) || { name, kg: 0, sales: 0 };
      item.kg += weight; item.sales += amount; productMap.set(name, item);
      dailyMap.set(row.order_day, (dailyMap.get(row.order_day) || 0) + amount);
    }
    const payments = Object.fromEntries(['cash', 'promptpay', 'grab', 'unknown'].map((key) => [key, { amount: 0, orders: 0 }]));
    for (const order of orderMap.values()) {
      const key = Object.hasOwn(payments, order.method) ? order.method : 'unknown';
      payments[key].amount += order.total; payments[key].orders += 1;
    }
    const stockRows = await query('SELECT quantity FROM product WHERE isDeleted = 0');
    const stockTotalKg = stockRows.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    const topProducts = [...productMap.values()].sort((a, b) => b.sales - a.sales).slice(0, 5).map((item) => ({ name: item.name, kg: money(item.kg), sales: money(item.sales) }));
    const daily = [];
    for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += 86400000) {
      const day = new Date(time).toISOString().slice(0, 10);
      daily.push({ date: day, sales: money(dailyMap.get(day) || 0) });
    }
    res.json({
      from, to, sales_total: money([...orderMap.values()].reduce((sum, order) => sum + order.total, 0)),
      order_count: orderMap.size, stock_total_kg: money(stockTotalKg), stock_count: stockRows.length,
      payment_method_available: hasPayment,
      payments: Object.fromEntries(Object.entries(payments).map(([key, value]) => [key, { amount: money(value.amount), orders: value.orders }])),
      top_products: topProducts, daily
    });
  } catch (err) {
    console.error('Flutter dashboard error:', err);
    res.status(503).json({ error: 'โหลดรายงานไม่ได้ กรุณาตรวจสอบฐานข้อมูลและการตั้งค่า' });
  }
});

// Daily sales drill-down. Times follow the wall-clock values stored in orders.created_at,
// as in the existing dashboard and bill reports.
app.get('/api/sales/hourly', requireAppSession, requireEmployer, async (req, res) => {
  const day = req.query.date;
  const parsed = typeof day === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)
    ? Date.parse(day + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== day) {
    return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง ใช้ YYYY-MM-DD' });
  }
  try {
    const rows = await query(`
      SELECT o.id AS order_id, DATE_FORMAT(o.created_at, '%H:%i:%s') AS sale_time,
             HOUR(o.created_at) AS sale_hour, d.idProduct AS product_id,
             d.product_name, d.product_weight, d.product_price
      FROM orders o JOIN orderdetail d ON d.order_id = o.id
      WHERE o.created_at >= ? AND o.created_at < DATE_ADD(?, INTERVAL 1 DAY)
        AND COALESCE(d.isDelete, 0) = 0
      ORDER BY o.created_at, o.id, d.id
    `, [day + ' 00:00:00', day + ' 00:00:00']);

    // One entry per product per bill, even if it appears on multiple lines.
    const lines = new Map();
    for (const row of rows) {
      const name = String(row.product_name || 'ไม่ระบุสินค้า');
      const key = row.product_id == null ? 'name:' + name : 'id:' + String(row.product_id);
      const lineKey = JSON.stringify([String(row.order_id), key]);
      const line = lines.get(lineKey) || {
        order_id: row.order_id, product_key: key, name,
        time: row.sale_time, hour: Number(row.sale_hour), kg: 0, sales: 0,
      };
      const kg = Number(row.product_weight || 0);
      const price = Number(row.product_price || 0);
      line.kg += kg;
      line.sales += kg * price;
      lines.set(lineKey, line);
    }
    const products = new Map();
    const hours = new Map();
    const orders = new Set();
    let totalSales = 0;
    let totalKg = 0;
    const transactions = [...lines.values()];
    for (const line of transactions) {
      const orderId = String(line.order_id);
      orders.add(orderId);
      totalSales += line.sales;
      totalKg += line.kg;
      const product = products.get(line.product_key) || {
        key: line.product_key, name: line.name, kg: 0, sales: 0, orders: new Set(),
      };
      product.kg += line.kg;
      product.sales += line.sales;
      product.orders.add(orderId);
      products.set(line.product_key, product);
      const hour = hours.get(line.hour) || {
        hour: line.hour, kg: 0, sales: 0, orders: new Set(), products: new Map(),
      };
      hour.kg += line.kg;
      hour.sales += line.sales;
      hour.orders.add(orderId);
      const hourlyProduct = hour.products.get(line.product_key) || {
        key: line.product_key, name: line.name, kg: 0, sales: 0, orders: new Set(),
      };
      hourlyProduct.kg += line.kg;
      hourlyProduct.sales += line.sales;
      hourlyProduct.orders.add(orderId);
      hour.products.set(line.product_key, hourlyProduct);
      hours.set(line.hour, hour);
    }
    const round = (n, places) => Number(n.toFixed(places));
    const productSummary = (p) => ({
      key: p.key, name: p.name, kg: round(p.kg, 3), sales: round(p.sales, 2), orders: p.orders.size,
    });
    const ranked = (items) => [...items].map(productSummary).sort((a, b) => b.sales - a.sales || b.kg - a.kg);
    return res.json({
      date: day,
      totals: { sales: round(totalSales, 2), kg: round(totalKg, 3), orders: orders.size, products: products.size },
      products: ranked(products.values()),
      hours: [...hours.values()].sort((a, b) => a.hour - b.hour).map((h) => ({
        hour: h.hour, kg: round(h.kg, 3), sales: round(h.sales, 2), orders: h.orders.size,
        products: ranked(h.products.values()),
      })),
      transactions: transactions.map((t) => ({
        order_id: t.order_id, product_key: t.product_key, time: t.time, hour: t.hour,
        kg: round(t.kg, 3), sales: round(t.sales, 2),
      })),
    });
  } catch (err) {
    console.error('Hourly sales report error:', err);
    return res.status(503).json({ error: 'โหลดรายงานรายชั่วโมงไม่ได้ กรุณาลองใหม่' });
  }
});

app.get('/api/bills', requireAppSession, requireEmployer, async (req, res) => {
  const { from, to } = req.query;
  const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
  if (!validDate(from) || !validDate(to) || to < from) return res.status(400).json({ error: 'ช่วงวันที่ไม่ถูกต้อง' });
  try {
    const paymentColumn = await query(`
      SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'payment_method'
    `);
    const payment = paymentColumn.length ? 'o.payment_method' : 'NULL';
    const rows = await query(`
      SELECT o.id AS order_id, DATE_FORMAT(o.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
             o.user_id, u.user_name, ${payment} AS payment_method,
             d.id AS detail_id, d.idProduct, d.product_name, d.product_weight, d.product_price
      FROM orders o
      JOIN (SELECT id FROM orders WHERE created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)
            ORDER BY created_at DESC, id DESC LIMIT 100) recent ON recent.id = o.id
      JOIN orderdetail d ON d.order_id = o.id AND COALESCE(d.isDelete, 0) = 0
      LEFT JOIN users u ON u.user_id = o.user_id
      ORDER BY o.created_at DESC, o.id DESC, d.id
    `, [`${from} 00:00:00`, `${to} 00:00:00`]);
    const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    const bills = new Map();
    for (const row of rows) {
      const id = String(row.order_id);
      const bill = bills.get(id) || {
        id: row.order_id, created_at: row.created_at, user_id: row.user_id,
        user_name: row.user_name, payment_method: row.payment_method, total: 0, items: [],
      };
      const weight = Number(row.product_weight || 0);
      const price = Number(row.product_price || 0);
      const lineTotal = money(weight * price);
      bill.items.push({
        id: row.detail_id, product_id: row.idProduct, name: row.product_name,
        weight_kg: weight, price_per_kg: price, line_total: lineTotal,
      });
      bill.total = money(bill.total + lineTotal);
      bills.set(id, bill);
    }
    return res.json({ bills: [...bills.values()], limit: 100 });
  } catch (err) {
    console.error('Flutter bills error:', err);
    return res.status(503).json({ error: 'โหลดรายละเอียดบิลไม่ได้ กรุณาลองใหม่' });
  }
});

app.get('/api/stock/history', requireAppSession, requireEmployer, async (req, res) => {
  try {
    const day = String(req.query.date || '').trim();
    let dateClause = '';
    let params = [];
    if (day) {
      const validDate = /^\d{4}-\d{2}-\d{2}$/.test(day)
        && !Number.isNaN(Date.parse(`${day}T00:00:00Z`))
        && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
      if (!validDate) return res.status(400).json({ error: 'รูปแบบวันที่ไม่ถูกต้อง ใช้ YYYY-MM-DD' });
      // Business day is Thailand time (UTC+7); stored adjustment timestamps are UTC ISO strings.
      const fromUtc = new Date(Date.parse(`${day}T00:00:00+07:00`)).toISOString();
      const nextDay = new Date(Date.parse(`${day}T00:00:00+07:00`) + 24 * 60 * 60 * 1000).toISOString();
      dateClause = 'WHERE a.created_at >= ? AND a.created_at < ?';
      params = [fromUtc, nextDay];
    }
    const adjustments = await query(`
      SELECT a.operation_id, a.product_id, a.product_name,
             COALESCE(NULLIF(a.product_name, ''), p.ProductName, CONCAT('สินค้า #', a.product_id)) AS display_name,
             a.user_id, COALESCE(u.user_name, a.user_id, 'ไม่ระบุ') AS adjusted_by,
             a.mode, a.weight_kg, a.before_kg, a.after_kg,
             a.after_kg - a.before_kg AS difference_kg, a.note, a.created_at
      FROM stock_adjustments a
      LEFT JOIN product p ON p.idProduct = a.product_id
      LEFT JOIN users u ON u.user_id = a.user_id
      ${dateClause}
      ORDER BY a.created_at DESC
      LIMIT ${day ? 500 : 100}
    `, params);
    return res.json({ adjustments });
  } catch (err) {
    console.error('Stock history error:', err);
    return res.status(503).json({ error: 'โหลดประวัติสต็อกไม่ได้ กรุณารัน stock-adjustment-migration.sql ก่อน' });
  }
});

// Remove the reviewed history entry without changing the current stock balance.
// Keep only its operation ID so a delayed retry cannot apply the adjustment again.
app.delete('/api/stock/history/:operationId', requireAppSession, requireEmployer, async (req, res) => {
  const operationId = String(req.params.operationId || '');
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(operationId)) {
    return res.status(400).json({ error: 'รหัสรายการไม่ถูกต้อง' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [entries] = await connection.query(
      'SELECT operation_id FROM stock_adjustments WHERE operation_id = ? FOR UPDATE', [operationId],
    );
    if (!entries.length) {
      const [reviewed] = await connection.query(
        'SELECT operation_id FROM stock_reviewed_operations WHERE operation_id = ? FOR UPDATE', [operationId],
      );
      await connection.commit();
      return reviewed.length
        ? res.json({ ok: true, already_reviewed: true })
        : res.status(404).json({ error: 'ไม่พบรายการประวัติสต็อก' });
    }
    await connection.query(
      'INSERT INTO stock_reviewed_operations (operation_id, reviewed_at) VALUES (?, ?)',
      [operationId, new Date().toISOString()],
    );
    await connection.query('DELETE FROM stock_adjustments WHERE operation_id = ?', [operationId]);
    await connection.commit();
    return res.json({ ok: true });
  } catch (err) {
    if (connection) { try { await connection.rollback(); } catch (_) {} }
    console.error('Stock review error:', err);
    return res.status(503).json({ error: 'ลบประวัติไม่ได้ กรุณาตรวจสอบการตั้งค่าฐานข้อมูล' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/stock/adjust', requireAppSession, requireEmployer, async (req, res) => {
  const { product_id: productId, mode, note } = req.body || {};
  const amount = Number(req.body?.amount_kg);
  const operationId = String(req.body?.operation_id || '').trim();
  if (!productId || !['receive', 'count'].includes(mode) || !Number.isFinite(amount) || amount < 0 || amount > 100000 || (mode === 'receive' && amount === 0)) {
    return res.status(400).json({ error: 'กรอกสินค้าและน้ำหนักให้ถูกต้อง (กิโลกรัม)' });
  }
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(operationId)) return res.status(400).json({ error: 'รหัสรายการไม่ถูกต้อง' });

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [previous] = await connection.query(
      'SELECT product_id, mode, weight_kg, before_kg, after_kg, note, created_at FROM stock_adjustments WHERE operation_id = ? FOR UPDATE',
      [operationId],
    );
    if (previous.length) {
      await connection.commit();
      const saved = previous[0];
      return res.json({
        ok: true, replayed: true, product_id: saved.product_id, mode: saved.mode,
        before_kg: Number(saved.before_kg), after_kg: Number(saved.after_kg),
        difference_kg: Number(saved.after_kg) - Number(saved.before_kg),
      });
    }
    const [reviewed] = await connection.query(
      'SELECT operation_id FROM stock_reviewed_operations WHERE operation_id = ? FOR UPDATE', [operationId],
    );
    if (reviewed.length) {
      await connection.rollback();
      return res.status(409).json({ error: 'รายการนี้ตรวจแล้ว กรุณาตรวจยอดก่อนบันทึกใหม่' });
    }

    const [products] = await connection.query(
      'SELECT idProduct, ProductName, quantity FROM product WHERE idProduct = ? AND isDeleted = 0 FOR UPDATE',
      [productId],
    );
    if (!products.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'ไม่พบสินค้าในสต็อก' });
    }
    const product = products[0];
    const roundKg = (value) => Math.round((Number(value) + Number.EPSILON) * 1000) / 1000;
    const before = roundKg(product.quantity);
    const entered = roundKg(amount);
    const after = mode === 'receive' ? roundKg(before + entered) : entered;
    const difference = roundKg(after - before);
    const dbMode = mode === 'receive' ? 'add' : 'replace';
    const safeNote = typeof note === 'string' ? note.trim().slice(0, 255) : '';
    const createdAt = new Date().toISOString();

    await connection.query('UPDATE product SET quantity = ? WHERE idProduct = ? AND isDeleted = 0', [after, productId]);
    await connection.query(`
      INSERT INTO stock_adjustments
        (operation_id, product_id, product_name, user_id, mode, weight_kg, before_kg, after_kg, photo, photo_captured_at, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `, [operationId, String(productId), product.ProductName, String(req.appSession.user_id), dbMode, entered, before, after, safeNote || null, createdAt]);
    await connection.commit();
    return res.json({ ok: true, product_id: productId, product_name: product.ProductName, mode, before_kg: before, after_kg: after, difference_kg: difference, created_at: createdAt });
  } catch (err) {
    if (connection) {
      try { await connection.rollback(); } catch (_) {}
    }
    console.error('Stock adjustment error:', err);
    return res.status(503).json({ error: 'บันทึกสต็อกไม่สำเร็จ กรุณาตรวจสอบ migration และลองอีกครั้ง' });
  } finally {
    if (connection) connection.release();
  }
});

app.get('/', (req, res) => {
  res.json({ msg: 'it working!' });
});

// User endpoints
app.get('/allUsers', async (req, res) => {
  try {
    const users = await query('SELECT user_id,user_name,role FROM users');
    res.send(users);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.post('/user', async (req, res) => {
  const user = req.body;
  if (!user) return res.status(400).send({ error: true, message: 'Please provide user data' });

  try {
    const result = await query('INSERT INTO users SET ?', [user]);
    res.send(result);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.put('/update/:id', async (req, res) => {
  const user_id = req.params.id;
  const user_data = req.body;

  if (!user_id || !user_data || Object.keys(user_data).length === 0) {
    return res.status(400).send({ error: true, message: 'Please provide user data' });
  }

  try {
    const result = await query('UPDATE users SET ? WHERE user_id = ?', [user_data, user_id]);
    if (result.affectedRows === 0) {
      return res.status(404).send({ error: true, message: 'User not found' });
    }
    res.send({ error: false, data: result, message: 'User updated successfully.' });
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.delete('/delete/:id', async (req, res) => {
  const user_id = req.params.id;
  if (!user_id) {
    return res.status(400).send({ error: true, message: 'Please provide user ID' });
  }

  try {
    const result = await query('DELETE FROM users WHERE user_id = ?', [user_id]);
    res.send({ error: false, data: result, message: 'User deleted successfully.' });
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.post('/register', async (req, res) => {
  const { user_id, user_name, password } = req.body;
  const role = 'employee';

  try {
    const salt = await bcrypt.genSalt(10);
    const password_hash = await bcrypt.hash(password, salt);

    const exists = await query('SELECT * FROM users WHERE user_id = ?', [user_id]);
    if (exists.length > 0) {
      return res.status(400).send({ error: true, message: 'This user ID is already in the database.' });
    }

    await query('INSERT INTO users (user_id, user_name, password, role) VALUES (?, ?, ?, ?)', [user_id, user_name, password_hash, role]);
    res.send({ success: true, message: 'User registered successfully.' });
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.post('/login', async (req, res) => {
  const { user_id, password } = req.body;

  if (!user_id || !password) {
    return res.status(400).send({ error: true, message: 'Please provide user ID and password.' });
  }

  try {
    const users = await query('SELECT * FROM users WHERE user_id = ?', [user_id]);
    const user = users[0];

    if (user && await bcrypt.compare(password, user.password)) {
      return res.send({ success: true, user_id: user.user_id, role: user.role });
    } else {
      return res.send({ success: false, message: 'Incorrect user ID or password' });
    }
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.get('/search/:id', async (req, res) => {
  const user_id = req.params.id;
  if (!user_id) return res.status(400).send({ error: true, message: 'Please provide user ID' });

  try {
    const results = await query('SELECT * FROM users WHERE user_id = ?', [user_id]);
    const user = results[0];
    if (!user) return res.status(404).send({ error: true, message: 'User not found' });

    res.send({ user_id: user.user_id, user_name: user.user_name, role: user.role });
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

// ✅ /products endpoints

app.get('/search/products', async (req, res) => {
  const { keyword } = req.query;

  if (!keyword) {
    return res.status(400).json({ error: true, message: 'Missing search keyword' });
  }

  try {
    const results = await query(
      'SELECT * FROM product WHERE isDeleted = 0 AND ProductName LIKE ?',
      [`%${keyword}%`]
    );
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.post('/products/filter', async (req, res) => {
  const { types } = req.body;

  if (!Array.isArray(types) || types.length === 0) {
    return res.status(400).json({ error: true, message: 'Invalid product type list' });
  }

  const placeholders = types.map(() => '?').join(',');
  const sql = `
    SELECT * FROM product
    WHERE ProductType_idProductType IN (${placeholders}) AND isDeleted = 0
  `;

  try {
    const results = await query(sql, types);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.post('/products', async (req, res) => {
  const { ProductName, Price_gram, quantity, ProductType_idProductType, img } = req.body;

  if (!ProductName || !Price_gram || !quantity || !ProductType_idProductType || !img) {
    return res.status(400).send({ error: true, message: 'Please provide all product details.' });
  }

  try {
    const result = await query(
      'INSERT INTO product (ProductName, Price_gram, quantity, ProductType_idProductType, img) VALUES (?, ?, ?, ?, ?)',
      [ProductName, Price_gram, quantity, ProductType_idProductType, img]
    );
    res.send({ success: true, message: 'Product added successfully.', productId: result.insertId });
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.patch('/products/:id', async (req, res) => {
  const product_id = req.params.id;
  const updateData = req.body;

  if (!product_id || Object.keys(updateData).length === 0) {
    return res.status(400).json({ error: true, message: 'กรุณาระบุข้อมูลสินค้าให้ครบถ้วน' });
  }

  try {
    const existing = await query('SELECT * FROM product WHERE idProduct = ?', [product_id]);
    if (existing.length === 0) {
      return res.status(404).json({ error: true, message: 'ไม่พบสินค้าที่ต้องการอัปเดต' });
    }

    await query('UPDATE product SET ? WHERE idProduct = ?', [updateData, product_id]);
    res.json({ success: true, message: 'อัปเดตสินค้าสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.put('/deleteProduct/:id', async (req, res) => {
  const id = req.params.id;

  if (!id || isNaN(id)) {
    return res.status(400).json({ error: 'รหัสสินค้าที่ส่งมาไม่ถูกต้อง' });
  }

  try {
    const exists = await query('SELECT * FROM product WHERE idProduct = ?', [id]);
    if (exists.length === 0) {
      return res.status(404).json({ error: 'ไม่พบสินค้า' });
    }

    await query('UPDATE product SET isDeleted = TRUE WHERE idProduct = ?', [id]);
    res.status(200).json({ message: 'ลบสินค้าสำเร็จ' });
  } catch (err) {
    res.status(500).json({ error: 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์', details: err.message });
  }
});

app.get('/products', async (req, res) => {
  const { ProductType_idProductType } = req.query;
  let sql = 'SELECT * FROM product WHERE isDeleted = FALSE';
  const params = [];

  if (ProductType_idProductType) {
    sql += ' AND ProductType_idProductType = ?';
    params.push(ProductType_idProductType);
  }

  try {
    const products = await query(sql, params);
    res.json(products);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.get('/products/:id', async (req, res) => {
  const productId = req.params.id;

  try {
    const result = await query('SELECT * FROM product WHERE idProduct = ?', [productId]);
    if (result.length === 0) return res.status(404).json({ message: 'ไม่พบสินค้า' });
    res.json(result[0]);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

// ✅ /orders & /orderdetail endpoints

app.post('/neworder', async (req, res) => {
  const { user_id } = req.body || {};
  const newOrder = { created_at: new Date() };
  if (user_id) newOrder.user_id = user_id;

  try {
    const result = await query('INSERT INTO orders SET ?', [newOrder]);
    res.send({ success: true, message: 'New order created successfully.', order_id: result.insertId });
  } catch (error) {
    res.status(500).send({ error: true, message: 'Database error', details: error.message });
  }
});



app.get('/orders', async (req, res) => {
  try {
    const results = await query('SELECT * FROM orderdetail');
    res.send(results);
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.get('/order/:id', async (req, res) => {
  const order_id = req.params.id;
  if (!order_id) return res.status(400).send({ error: true, message: 'Please provide order ID' });

  try {
    const results = await query('SELECT * FROM orderdetail WHERE order_id = ?', [order_id]);
    res.send(results);
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.delete('/order/:id', async (req, res) => {
  const order_id = req.params.id;
  if (!order_id) return res.status(400).send({ error: true, message: 'Please provide order ID' });

  try {
    const result = await query('DELETE FROM orderdetail WHERE order_id = ?', [order_id]);
    if (result.affectedRows === 0) return res.status(404).send({ error: true, message: 'Order not found' });
    res.send({ success: true, message: 'Order deleted successfully.' });
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.post('/orderdetail/add', async (req, res) => {
  const { order_id, product_name, product_weight, idProduct } = req.body;

  if (!order_id || !product_name || !product_weight || !idProduct) {
    return res.status(400).json({
      success: false,
      message: 'ข้อมูลไม่ครบ'
    });
  }

  try {
    await query(
      'INSERT INTO orderdetail (order_id, product_name, product_weight, idProduct) VALUES (?, ?, ?, ?)',
      [order_id, product_name, product_weight, idProduct]
    );
    res.status(201).json({
      success: true,
      message: 'เพิ่ม orderdetail สำเร็จ!'
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: 'เกิดข้อผิดพลาด',
      error: err.message
    });
  }
});

app.post('/add', async function (req, res) {
    const orderData = req.body;

    if (!orderData.product_name || !orderData.product_weight || !orderData.product_price) {
        return res.status(400).send({
            error: true,
            message: 'Please provide product_name, product_weight, and product_price'
        });
    }

    try {
        // Step 1: ดึง idProduct จากชื่อสินค้า
        const resultProduct = await query('SELECT idProduct FROM product WHERE ProductName = ?', [orderData.product_name]);

        if (resultProduct.length === 0) {
            return res.status(404).send({ error: true, message: 'ไม่พบสินค้าในระบบ' });
        }

        const idProduct = resultProduct[0].idProduct;

        // Step 2: ดึง Order ID ล่าสุด
        const resultOrders = await query('SELECT id FROM orders ORDER BY id DESC LIMIT 1');
        let orderId;

        if (resultOrders.length === 0) {
            // ยังไม่มี order => สร้างใหม่
            const resultInsertOrder = await query('INSERT INTO orders (created_at) VALUES (NOW())');
            orderId = resultInsertOrder.insertId;
        } else {
            orderId = resultOrders[0].id;
        }

        // Step 3: ตรวจสอบว่าสินค้านี้มีอยู่แล้วใน orderdetail หรือไม่
        const existingDetail = await query('SELECT * FROM orderdetail WHERE order_id = ? AND idProduct = ?', [orderId, idProduct]);

        if (existingDetail.length > 0) {
            // มีสินค้าแล้ว -> อัปเดตน้ำหนัก
            await query(
                'UPDATE orderdetail SET product_weight = ? WHERE order_id = ? AND idProduct = ?',
                [orderData.product_weight, orderId, idProduct]
            );
        } else {
            // ยังไม่มี -> เพิ่มรายการใหม่
            const newOrderDetail = {
                order_id: orderId,
                idProduct,
                product_name: orderData.product_name,
                product_weight: orderData.product_weight,
                product_price: orderData.product_price * orderData.product_weight
            };
            await query('INSERT INTO orderdetail SET ?', [newOrderDetail]);
        }

        // Step 4: ตัด stock
        await query('UPDATE product SET quantity = quantity - ? WHERE idProduct = ?', [orderData.product_weight, idProduct]);

        return res.send({ success: true, message: 'ดำเนินการเพิ่มหรืออัปเดตรายการเรียบร้อยแล้ว และตัด stock แล้ว' });

    } catch (error) {
        console.error('Error in /add:', error);
        return res.status(500).send({
            error: true,
            message: 'เกิดข้อผิดพลาดในระบบ',
            details: error.message || error
        });
    }
});


app.get('/orderdetails', async (req, res) => {
  const sql = `
    SELECT orderdetail.order_id,
           orderdetail.product_name,
           orderdetail.product_weight,
           orderdetail.product_price,
           orders.created_at
    FROM orderdetail
    JOIN orders ON orderdetail.order_id = orders.id
    WHERE orderdetail.isDelete = 0
    ORDER BY orders.created_at DESC;
  `;

  try {
    const results = await query(sql);
    res.send(results);
  } catch (err) {
    res.status(500).send({
      error: true,
      message: 'Database error',
      details: err.message
    });
  }
});
app.put('/orderdetail/update/:idProduct', async (req, res) => {
  const idProduct = req.params.idProduct;
  const { product_weight, product_price } = req.body;

  if (product_weight === undefined && product_price === undefined) {
    return res.status(400).json({ success: false, message: "กรุณาส่งข้อมูลน้ำหนักหรือราคาที่ต้องการอัพเดต" });
  }

  try {
    const fields = [];
    const values = [];

    if (product_weight !== undefined) {
      fields.push('product_weight = ?');
      values.push(product_weight);
    }
    if (product_price !== undefined) {
      fields.push('product_price = ?');
      values.push(product_price);
    }

    values.push(idProduct);

    const sql = `UPDATE orderdetail SET ${fields.join(', ')} WHERE idProduct = ? AND isDelete = 0`;

    const result = await query(sql, values);

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลที่ต้องการแก้ไข' });
    }

    res.json({ success: true, message: 'แก้ไขข้อมูลสำเร็จ' });
  } catch (error) {
    console.error('Error updating orderdetail:', error);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาด', error: error.message });
  }
});





// ✅ /dashboard & /topproducts endpoints

app.get('/dashboard', async (req, res) => {
  const sql = `
    SELECT
      (SELECT COUNT(*) FROM orderdetail WHERE isDelete = 0) AS total_orders,
      (SELECT COUNT(*) FROM product WHERE isDeleted = 0) AS total_products,
      (
        SELECT SUM(COALESCE(CAST(product_weight AS FLOAT), 0) * COALESCE(CAST(product_price AS FLOAT), 0))
        FROM orderdetail WHERE isDelete = 0
      ) AS total_sales
  `;

  try {
    const results = await query(sql);
    res.send(results[0]);
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.get('/topproducts', async (req, res) => {
  const sql = `
    SELECT * FROM product
    WHERE isDeleted = 0
    ORDER BY quantity DESC
    LIMIT 4
  `;

  try {
    const results = await query(sql);
    res.send(results);
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

// ✅ รายงานรายวัน รายสัปดาห์ รายเดือน

app.get('/moreDate/:day', async (req, res) => {
  const { day } = req.params;
  let sql = '';

  if (day == 7 || day == 30) {
    sql = `
      WITH RECURSIVE numbers AS (
        SELECT 0 AS n
        UNION ALL
        SELECT n + 1 FROM numbers WHERE n < ?
      )
      SELECT
        DATE(DATE_SUB(CURDATE(), INTERVAL numbers.n DAY)) AS time_group,
        COALESCE(COUNT(o.created_at), 0) AS total,
        SUM(COALESCE(CAST(orderdetail.product_weight AS FLOAT), 0) * COALESCE(CAST(orderdetail.product_price AS FLOAT), 0)) AS total_weight_price
      FROM numbers
      LEFT JOIN orders o ON DATE(o.created_at) = DATE_SUB(CURDATE(), INTERVAL numbers.n DAY)
      LEFT JOIN orderdetail ON o.id = orderdetail.order_id AND orderdetail.isdelete = 0
      GROUP BY time_group
      ORDER BY time_group DESC
      LIMIT 32;
    `;
  } else if (day == 1) {
    sql = `
      WITH RECURSIVE hours AS (
        SELECT 1 AS hour_group
        UNION ALL
        SELECT hour_group + 1 FROM hours WHERE hour_group < 24
      )
      SELECT
        hours.hour_group AS time_group,
        COALESCE(COUNT(o.created_at), 0) AS total,
        SUM(COALESCE(CAST(orderdetail.product_weight AS FLOAT), 0) * COALESCE(CAST(orderdetail.product_price AS FLOAT), 0)) AS total_weight_price
      FROM hours
      LEFT JOIN orders o ON FLOOR(TIME_FORMAT(o.created_at, '%H')) + 1 = hours.hour_group AND DATE(o.created_at) = CURDATE()
      LEFT JOIN orderdetail ON o.id = orderdetail.order_id AND orderdetail.isDelete = 0
      GROUP BY hours.hour_group
      ORDER BY hours.hour_group;
    `;
  } else {
    return res.status(400).send({ error: true, message: 'Invalid day parameter' });
  }

  try {
    const results = await query(sql, [parseInt(day)]);
    res.send(results);
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});
// ✅ รายงานแยกตามสินค้าและวันที่

app.get('/selectedDay/:pd/:date', async (req, res) => {
  const { pd, date } = req.params;
  let queryFormat = '';

  if (pd !== '0') {
    queryFormat = `
      WITH RECURSIVE hours AS (
        SELECT 1 AS hour_group
        UNION ALL
        SELECT hour_group + 1 FROM hours WHERE hour_group < 24
      )
      SELECT
        hours.hour_group AS time_group,
        COALESCE(SUM(CASE WHEN product.idProduct = ? THEN 1 ELSE 0 END), 0) AS total,
        COALESCE(SUM(CASE WHEN product.idProduct = ? THEN COALESCE(CAST(orderdetail.product_weight AS FLOAT), 0) * COALESCE(CAST(orderdetail.product_price AS FLOAT), 0) ELSE 0 END), 0) AS total_weight_price
      FROM hours
        LEFT JOIN orders o ON FLOOR(TIME_FORMAT(o.created_at, '%H')) + 1 = hours.hour_group AND DATE(o.created_at) = CAST(? AS DATE)
        LEFT JOIN orderdetail ON o.id = orderdetail.order_id AND orderdetail.isDelete = 0
        LEFT JOIN product ON product.idProduct = orderdetail.idProduct
      GROUP BY hours.hour_group
      ORDER BY hours.hour_group;
    `;
  } else {
    queryFormat = `
      WITH RECURSIVE hours AS (
        SELECT 1 AS hour_group
        UNION ALL
        SELECT hour_group + 1 FROM hours WHERE hour_group < 24
      )
      SELECT
        hours.hour_group AS time_group,
        COALESCE(COUNT(o.created_at), 0) AS total,
        SUM(COALESCE(CAST(orderdetail.product_weight AS FLOAT), 0) * COALESCE(CAST(orderdetail.product_price AS FLOAT), 0)) AS total_weight_price
      FROM hours
        LEFT JOIN orders o ON FLOOR(TIME_FORMAT(o.created_at, '%H')) + 1 = hours.hour_group AND DATE(o.created_at) = CAST(? AS DATE)
        LEFT JOIN orderdetail ON o.id = orderdetail.order_id AND orderdetail.isDelete = 0
        LEFT JOIN product ON product.idProduct = orderdetail.idProduct
      GROUP BY hours.hour_group
      ORDER BY hours.hour_group;
    `;
  }

  try {
    const params = pd !== '0' ? [pd, pd, date] : [date];
    const results = await query(queryFormat, params);
    res.send(results);
  } catch (err) {
    res.status(500).send({ error: true, message: 'Database error', details: err.message });
  }
});

app.get('/getProductJoinType', async (req, res) => {
  try {
    const results = await query(`
      SELECT product.*, producttype.ProductType_Name
      FROM product
      JOIN producttype ON product.ProductType_idProductType = producttype.idProductType
      WHERE product.isDeleted = 0
    `);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.get('/orderDetailJoin/:code', async (req, res) => {
  const code = req.params.code;
  try {
    const results = await query(`
      SELECT
        orderdetail.id AS od_ID,
        product.idProduct AS pd_ID,
        product.ProductName AS pd_Name,
        producttype.ProductType_Name AS pd_TypeName,
        product.img AS pd_img,
        orderdetail.product_weight,
        orderdetail.product_price,
        orders.id AS order_ID,
        orders.created_at
      FROM orderdetail
      JOIN product ON orderdetail.idProduct = product.idProduct
      JOIN producttype ON product.ProductType_idProductType = producttype.idProductType
      JOIN orders ON orderdetail.order_id = orders.id
      WHERE orderdetail.order_id = ?
    `, [code]);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: true, message: 'Database error', details: err.message });
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log('Node app is running on port', process.env.PORT || 3000);
});

module.exports = app;
