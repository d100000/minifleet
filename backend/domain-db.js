import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import mysql from "mysql2/promise";

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function invalid(message) {
  throw new RequestError(400, message);
}

function configured(name) {
  if (!process.env[name]) throw new Error(`请配置 ${name}`);
  return process.env[name];
}

const encodedKey = configured("ENCRYPTION_KEY");
const key = Buffer.from(
  encodedKey,
  /^[a-f0-9]{64}$/i.test(encodedKey) ? "hex" : "base64",
);
if (key.length !== 32) throw new Error("ENCRYPTION_KEY 需要 32 字节的密钥");
export const pool = mysql.createPool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  database: configured("DB_NAME"),
  user: configured("DB_USER"),
  password: configured("DB_PASSWORD"),
  charset: "utf8mb4",
  dateStrings: true,
  timezone: "Z",
  connectionLimit: 6,
  connectTimeout: 5000,
});
pool.on("connection", (connection) =>
  connection.query("SET time_zone = '+00:00'"),
);

export function seal(value, purpose) {
  if (!value) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    "base64",
  );
}

export function openSecret(value, purpose) {
  if (!value) return "";
  const bytes = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  decipher.setAAD(Buffer.from(purpose));
  return Buffer.concat([
    decipher.update(bytes.subarray(28)),
    decipher.final(),
  ]).toString("utf8");
}

const chinaDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
});
export function today() {
  return chinaDate.format(new Date());
}

export function date(value, label, required = false) {
  if (value == null || value === "") {
    if (required) invalid(`请填写${label}`);
    return null;
  }
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value))
    invalid(`${label}格式不正确`);
  const stamp = Date.parse(value + "T00:00:00Z");
  if (
    !Number.isFinite(stamp) ||
    new Date(stamp).toISOString().slice(0, 10) !== value
  )
    invalid(`${label}不是有效日期`);
  return value;
}

export function text(
  value,
  label,
  limit,
  { required = false, secret = false } = {},
) {
  if (value == null) value = "";
  if (typeof value !== "string") invalid(`${label}需要填写文本`);
  if (!secret) value = value.trim();
  if (required && !value.trim()) invalid(`请填写${label}`);
  if ([...value].length > limit) invalid(`${label}最多可填 ${limit} 个字符`);
  return value;
}

export function amount(value) {
  if (value == null || value === "") return null;
  if (
    !["string", "number"].includes(typeof value) ||
    !/^\d{1,10}(\.\d{1,2})?$/.test(String(value))
  ) {
    invalid("请输入有效的租金金额，最多保留两位小数");
  }
  return String(value);
}

export function recordId(value) {
  if (typeof value !== "string" && typeof value !== "number")
    invalid("设备或租约编号无效");
  if (!/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > 4294967295)
    invalid("设备或租约编号无效");
  return Number(value);
}

export async function transaction(work) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await work(db);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}
