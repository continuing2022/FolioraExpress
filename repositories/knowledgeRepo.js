const { createHash, randomUUID } = require("node:crypto");
const { getPool } = require("../db/pool");

const MAX_SOURCES = 30;
const METADATA = "id, kind, name, url, created_at AS createdAt, updated_at AS updatedAt";

function sourceKey({ kind, name, url }) {
  return createHash("sha256").update(`${kind}:${url || name.normalize("NFC")}`).digest("hex");
}

async function list(userId) {
  const pool = await getPool();
  const [rows] = await pool.execute(
    `SELECT ${METADATA} FROM knowledge_sources WHERE user_id = ? ORDER BY updated_at DESC, id`,
    [userId],
  );
  return rows;
}

async function get(userId, id) {
  const pool = await getPool();
  const [rows] = await pool.execute(
    `SELECT ${METADATA}, revision FROM knowledge_sources WHERE user_id = ? AND id = ?`,
    [userId, id],
  );
  return rows[0];
}

async function create(userId, source) {
  const pool = await getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    // Serialize additions by this owner so concurrent imports respect the quota.
    const [owners] = await connection.execute("SELECT id FROM users WHERE id = ? FOR UPDATE", [userId]);
    if (!owners.length) throw Object.assign(new Error("账号不存在"), { statusCode: 404 });
    const [[{ total }]] = await connection.execute(
      "SELECT COUNT(*) AS total FROM knowledge_sources WHERE user_id = ?", [userId],
    );
    if (total >= MAX_SOURCES) {
      throw Object.assign(new Error(`每个知识库最多保存 ${MAX_SOURCES} 条资料`), { statusCode: 409 });
    }
    const id = randomUUID();
    await connection.execute(
      "INSERT INTO knowledge_sources (id, user_id, source_key, kind, name, url, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, userId, sourceKey(source), source.kind, source.name, source.url, source.content],
    );
    const [[created]] = await connection.execute(
      `SELECT ${METADATA} FROM knowledge_sources WHERE user_id = ? AND id = ?`,
      [userId, id],
    );
    await connection.commit();
    return created;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function replace(userId, source, { name, content }) {
  const pool = await getPool();
  const [result] = await pool.execute(
    `UPDATE knowledge_sources
     SET source_key = ?, name = ?, content = ?, revision = revision + 1
     WHERE user_id = ? AND id = ? AND revision = ?`,
    [sourceKey({ ...source, name }), name, content, userId, source.id, source.revision],
  );
  return result.affectedRows === 1;
}

async function remove(userId, id) {
  const pool = await getPool();
  const [result] = await pool.execute(
    "DELETE FROM knowledge_sources WHERE user_id = ? AND id = ?", [userId, id],
  );
  return result.affectedRows === 1;
}

async function listForSearch(userId) {
  const pool = await getPool();
  const [rows] = await pool.execute(
    "SELECT id, name, url, content FROM knowledge_sources WHERE user_id = ? ORDER BY id", [userId],
  );
  return rows;
}

module.exports = { MAX_SOURCES, list, get, create, replace, remove, listForSearch };
