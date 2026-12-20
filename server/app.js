import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getDb, ensureDbReady, getTursoConfig } from './db.js';
import {
  hashPassword,
  verifyPassword,
  signToken,
  sanitizeUser,
  requireAuth,
  getTableAccess
} from './auth.js';
import {
  getUploadDir,
  singleAvatarUpload,
  saveVerifiedAvatar,
  removeAvatarIfLocal,
  singleImageUpload,
  saveVerifiedImage,
  removeImageIfLocal
} from './uploads.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function formatCharacter(row, currentUserId = null) {
  if (!row) return null;
  const isCharacterOwner = currentUserId != null && Number(row.user_id) === Number(currentUserId);
  return {
    id: row.id,
    table_id: row.table_id,
    table_name: row.table_name || undefined,
    table_system: row.table_system || undefined,
    table_owner_id: row.table_owner_id || undefined,
    user_id: row.user_id,
    owner_name: row.owner_name || undefined,
    owner_username: row.owner_username || undefined,
    name: row.name,
    title: row.title || '',
    avatar_url: row.avatar_url || null,
    biography: row.biography || '',
    gender: row.gender,
    race: row.race,
    class: row.character_class,
    character_class: row.character_class,
    entry_count: row.entry_count != null ? Number(row.entry_count) : undefined,
    created_at: row.created_at,
    updated_at: row.updated_at,
    is_owner: isCharacterOwner,
    can_edit: isCharacterOwner,
    can_write_diary: isCharacterOwner
  };
}

function formatDiaryEntry(row, currentUserId = null) {
  if (!row) return null;
  const isAuthor = currentUserId != null && Number(row.author_id) === Number(currentUserId);
  return {
    id: row.id,
    character_id: row.character_id,
    character_name: row.character_name,
    character_title: row.character_title || '',
    character_avatar: row.character_avatar || null,
    character_race: row.character_race || '',
    character_class: row.character_class || '',
    table_id: row.table_id,
    table_name: row.table_name,
    author_id: row.author_id,
    author_name: row.author_name,
    author_username: row.author_username,
    title: row.title,
    content: row.content,
    session_label: row.session_label || '',
    image_url: row.image_url || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    is_owner: isAuthor,
    can_edit: isAuthor
  };
}

export function createApp() {
  const app = express();

  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: '6mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Serve uploaded character avatars persistently when stored on local disk
  app.use('/uploads/avatars', (req, res, next) => {
    express.static(getUploadDir())(req, res, next);
  });

  // Health check
  app.get('/api/health', async (_req, res) => {
    try {
      const db = await ensureDbReady();
      res.json({
        status: 'ok',
        service: 'rpg-diaries-archive',
        database: db.isTurso ? 'turso-libsql' : 'local-sqlite'
      });
    } catch (err) {
      res.status(500).json({
        status: 'error',
        error: err.message
      });
    }
  });

  // =========================================================================
  // 1. AUTHENTICATION & ACCOUNT ROUTES
  // =========================================================================
  app.post('/api/auth/register', async (req, res) => {
    try {
      await ensureDbReady();
      const db = getDb();
      const { username, email, display_name, password, bio } = req.body || {};

      const cleanUsername = String(username || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanDisplayName = String(display_name || cleanUsername || '').trim();
      const rawPassword = String(password || '');
      const cleanBio = String(bio || '').trim();

      if (cleanUsername.length < 3 || !/^[a-zA-Z0-9_.-]+$/.test(cleanUsername)) {
        return res.status(400).json({
          error: 'O nome de usuário deve ter pelo menos 3 caracteres e conter apenas letras, números, pontos, hífens ou sublinhados.'
        });
      }
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Informe um endereço de e-mail válido.' });
      }
      if (!cleanDisplayName) {
        return res.status(400).json({ error: 'O nome de exibição é obrigatório.' });
      }
      if (rawPassword.length < 6) {
        return res.status(400).json({ error: 'A senha deve ter pelo menos 6 caracteres.' });
      }

      const existing = await db
        .prepare('SELECT id, username, email FROM users WHERE username = ? OR email = ?')
        .get(cleanUsername, cleanEmail);

      if (existing) {
        if (existing.username.toLowerCase() === cleanUsername.toLowerCase()) {
          return res.status(409).json({ error: 'Este nome de usuário já está cadastrado no Arquivo.' });
        }
        return res.status(409).json({ error: 'Este endereço de e-mail já está cadastrado.' });
      }

      const passwordHash = hashPassword(rawPassword);
      const result = await db
        .prepare(
          `INSERT INTO users (username, email, display_name, password_hash, bio)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(cleanUsername, cleanEmail, cleanDisplayName, passwordHash, cleanBio);

      const newUser = await db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
      const token = signToken(newUser);

      res.cookie('rpg_token', token, {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000
      });

      return res.status(201).json({
        token,
        user: sanitizeUser(newUser)
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Erro interno ao criar conta.' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      await ensureDbReady();
      const db = getDb();
      const { username, password } = req.body || {};
      const identifier = String(username || '').trim();
      const rawPassword = String(password || '');

      if (!identifier || !rawPassword) {
        return res.status(400).json({ error: 'Nome de usuário/e-mail e senha são obrigatórios.' });
      }

      const user = await db
        .prepare('SELECT * FROM users WHERE username = ? OR email = ?')
        .get(identifier, identifier);

      if (!user || !verifyPassword(rawPassword, user.password_hash)) {
        return res.status(401).json({ error: 'Credenciais inválidas. Verifique seu usuário e senha.' });
      }

      const token = signToken(user);
      res.cookie('rpg_token', token, {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000
      });

      return res.json({
        token,
        user: sanitizeUser(user)
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Erro interno ao realizar login.' });
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie('rpg_token');
    return res.json({ message: 'Sessão encerrada com sucesso.' });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    return res.json({ user: req.user });
  });

  app.put('/api/auth/account', requireAuth, async (req, res) => {
    const db = getDb();
    const { display_name, email, bio, current_password, new_password } = req.body || {};
    const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);

    const nextDisplayName = display_name !== undefined ? String(display_name).trim() : userRow.display_name;
    const nextEmail = email !== undefined ? String(email).trim().toLowerCase() : userRow.email;
    const nextBio = bio !== undefined ? String(bio).trim() : userRow.bio;

    if (!nextDisplayName) {
      return res.status(400).json({ error: 'O nome de exibição não pode ficar vazio.' });
    }
    if (!nextEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
      return res.status(400).json({ error: 'Informe um endereço de e-mail válido.' });
    }

    const emailConflict = await db
      .prepare('SELECT id FROM users WHERE email = ? AND id != ?')
      .get(nextEmail, req.user.id);
    if (emailConflict) {
      return res.status(409).json({ error: 'Este endereço de e-mail já está em uso por outra conta.' });
    }

    let nextPasswordHash = userRow.password_hash;
    if (new_password) {
      if (!current_password || !verifyPassword(String(current_password), userRow.password_hash)) {
        return res.status(400).json({ error: 'A senha atual está incorreta.' });
      }
      if (String(new_password).length < 6) {
        return res.status(400).json({ error: 'A nova senha deve ter pelo menos 6 caracteres.' });
      }
      nextPasswordHash = hashPassword(String(new_password));
    }

    await db
      .prepare(
        `UPDATE users
         SET display_name = ?, email = ?, bio = ?, password_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?`
      )
      .run(nextDisplayName, nextEmail, nextBio, nextPasswordHash, req.user.id);

    const updated = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({ user: sanitizeUser(updated) });
  });

  // Search registered users
  app.get('/api/users/search', requireAuth, async (req, res) => {
    const db = getDb();
    const q = String(req.query.q || '').trim();
    const rows = await db
      .prepare(
        `SELECT id, username, display_name, bio, avatar_url
         FROM users
         WHERE (? = '' OR username LIKE ? OR display_name LIKE ?)
         ORDER BY display_name ASC
         LIMIT 25`
      )
      .all(q, `%${q}%`, `%${q}%`);
    return res.json({ users: rows });
  });

  // =========================================================================
  // 2. DASHBOARD SUMMARY ROUTE (GLOBAL VISIBILITY)
  // =========================================================================
  app.get('/api/dashboard', requireAuth, async (req, res) => {
    const db = getDb();
    const userId = req.user.id;

    const rawTables = await db
      .prepare(
        `SELECT
           t.*,
           u.display_name AS owner_name,
           u.username AS owner_username,
           tm.role AS member_role,
           (SELECT COUNT(DISTINCT c2.user_id) FROM characters c2 WHERE c2.table_id = t.id) AS active_players_count,
           (SELECT COUNT(*) FROM table_members m WHERE m.table_id = t.id) + 1 AS member_count,
           (SELECT COUNT(*) FROM characters c WHERE c.table_id = t.id) AS character_count,
           (SELECT COUNT(*) FROM diary_entries d JOIN characters c ON c.id = d.character_id WHERE c.table_id = t.id) AS entry_count
         FROM rpg_tables t
         JOIN users u ON u.id = t.owner_id
         LEFT JOIN table_members tm ON tm.table_id = t.id AND tm.user_id = ?
         ORDER BY t.updated_at DESC, t.id DESC`
      )
      .all(userId);

    const tables = rawTables.map((row) => ({
      ...row,
      is_owner: Number(row.owner_id) === Number(userId),
      my_role: Number(row.owner_id) === Number(userId) ? 'owner' : row.member_role || 'player'
    }));

    const ownedTables = tables.filter((t) => t.is_owner);
    const otherTables = tables.filter((t) => !t.is_owner);

    const rawCharacters = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           (SELECT COUNT(*) FROM diary_entries d WHERE d.character_id = c.id) AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         ORDER BY c.updated_at DESC, c.id DESC`
      )
      .all();

    const characters = rawCharacters.map((row) => formatCharacter(row, userId));
    const myCharacters = characters.filter((c) => c.is_owner);

    const rawEntries = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         ORDER BY d.created_at DESC, d.id DESC
         LIMIT 12`
      )
      .all();

    const recentEntries = rawEntries.map((row) => formatDiaryEntry(row, userId));

    return res.json({
      stats: {
        total_tables: tables.length,
        owned_tables_count: ownedTables.length,
        participating_tables_count: otherTables.length,
        total_characters: characters.length,
        my_characters_count: myCharacters.length,
        total_entries: tables.reduce((acc, t) => acc + Number(t.entry_count || 0), 0)
      },
      owned_tables: ownedTables,
      participating_tables: otherTables,
      tables,
      my_characters: myCharacters,
      characters,
      recent_entries: recentEntries
    });
  });

  // =========================================================================
  // 3. RPG TABLES & TIMELINE ROUTES (GLOBAL READ, OWNER WRITE)
  // =========================================================================
  app.get('/api/tables', requireAuth, async (req, res) => {
    const db = getDb();
    const userId = req.user.id;

    const rawTables = await db
      .prepare(
        `SELECT
           t.*,
           u.display_name AS owner_name,
           u.username AS owner_username,
           tm.role AS member_role,
           (SELECT COUNT(*) FROM table_members m WHERE m.table_id = t.id) + 1 AS member_count,
           (SELECT COUNT(*) FROM characters c WHERE c.table_id = t.id) AS character_count,
           (SELECT COUNT(*) FROM diary_entries d JOIN characters c ON c.id = d.character_id WHERE c.table_id = t.id) AS entry_count
         FROM rpg_tables t
         JOIN users u ON u.id = t.owner_id
         LEFT JOIN table_members tm ON tm.table_id = t.id AND tm.user_id = ?
         ORDER BY t.updated_at DESC, t.id DESC`
      )
      .all(userId);

    const tables = rawTables.map((row) => ({
      ...row,
      is_owner: Number(row.owner_id) === Number(userId),
      my_role: Number(row.owner_id) === Number(userId) ? 'owner' : row.member_role || 'player'
    }));

    return res.json({ tables });
  });

  app.post('/api/tables', requireAuth, async (req, res) => {
    const db = getDb();
    const { name, description, system, era_label, status } = req.body || {};
    const cleanName = String(name || '').trim();
    const cleanDesc = String(description || '').trim();
    const cleanSystem = String(system || 'Medieval Fantasy').trim() || 'Medieval Fantasy';
    const cleanEra = String(era_label || 'Primeira Era das Crônicas').trim() || 'Primeira Era das Crônicas';
    const cleanStatus = ['active', 'hiatus', 'completed'].includes(status) ? status : 'active';

    if (!cleanName) {
      return res.status(400).json({ error: 'O nome da mesa de RPG é obrigatório.' });
    }

    const result = await db
      .prepare(
        `INSERT INTO rpg_tables (name, description, system, era_label, status, owner_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(cleanName, cleanDesc, cleanSystem, cleanEra, cleanStatus, req.user.id);

    const created = await db
      .prepare(
        `SELECT t.*, u.display_name AS owner_name, u.username AS owner_username
         FROM rpg_tables t
         JOIN users u ON u.id = t.owner_id
         WHERE t.id = ?`
      )
      .get(result.lastInsertRowid);

    return res.status(201).json({
      table: {
        ...created,
        is_owner: true,
        my_role: 'owner',
        member_count: 1,
        character_count: 0,
        entry_count: 0
      }
    });
  });

  app.get('/api/tables/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const { table, isOwner, membership } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada no Arquivo.' });
    }

    const ownerUser = await db
      .prepare('SELECT id, username, display_name, email, bio, avatar_url FROM users WHERE id = ?')
      .get(table.owner_id);

    const members = await db
      .prepare(
        `SELECT
           tm.id AS membership_id,
           tm.table_id,
           tm.user_id,
           tm.role,
           tm.joined_at,
           u.username,
           u.display_name,
           u.email,
           u.bio,
           u.avatar_url
         FROM table_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.table_id = ?
         ORDER BY tm.joined_at ASC`
      )
      .all(tableId);

    const rawCharacters = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           (SELECT COUNT(*) FROM diary_entries d WHERE d.character_id = c.id) AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         WHERE c.table_id = ?
         ORDER BY c.name ASC`
      )
      .all(tableId);

    const characters = rawCharacters.map((row) => formatCharacter(row, req.user.id));

    const rawChronicles = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE c.table_id = ?
         ORDER BY d.created_at DESC, d.id DESC`
      )
      .all(tableId);

    const chronicles = rawChronicles.map((row) => formatDiaryEntry(row, req.user.id));

    return res.json({
      table: {
        ...table,
        is_owner: isOwner,
        my_role: isOwner ? 'owner' : membership?.role || 'player',
        member_count: members.length + 1,
        character_count: characters.length,
        entry_count: chronicles.length
      },
      owner: ownerUser,
      members,
      characters,
      chronicles,
      timeline: chronicles
    });
  });

  // Dedicated Campaign Timeline endpoint
  app.get('/api/tables/:id/timeline', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const { table } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada no Arquivo.' });
    }

    const { character_id, date } = req.query;
    const charFilter = character_id ? Number(character_id) : null;
    const dateFilter = String(date || '').trim();

    const rawEntries = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE c.table_id = ?
           AND (? IS NULL OR c.id = ?)
           AND (? = '' OR substr(d.created_at, 1, 10) = ?)
         ORDER BY d.created_at DESC, d.id DESC`
      )
      .all(tableId, charFilter, charFilter, dateFilter, dateFilter);

    const entries = rawEntries.map((row) => formatDiaryEntry(row, req.user.id));

    return res.json({
      table_id: tableId,
      table_name: table.name,
      entries,
      timeline: entries
    });
  });

  app.put('/api/tables/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const { table, isOwner } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }
    if (!isOwner) {
      return res.status(403).json({ error: 'Apenas o dono da mesa pode alterar suas configurações.' });
    }

    const { name, description, system, era_label, status } = req.body || {};
    const nextName = name !== undefined ? String(name).trim() : table.name;
    const nextDesc = description !== undefined ? String(description).trim() : table.description;
    const nextSystem = system !== undefined ? String(system).trim() || 'Medieval Fantasy' : table.system;
    const nextEra = era_label !== undefined ? String(era_label).trim() || 'Primeira Era das Crônicas' : table.era_label;
    const nextStatus = ['active', 'hiatus', 'completed'].includes(status) ? status : table.status;

    if (!nextName) {
      return res.status(400).json({ error: 'O nome da mesa não pode ficar vazio.' });
    }

    await db
      .prepare(
        `UPDATE rpg_tables
         SET name = ?, description = ?, system = ?, era_label = ?, status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?`
      )
      .run(nextName, nextDesc, nextSystem, nextEra, nextStatus, tableId);

    const updated = await db
      .prepare(
        `SELECT t.*, u.display_name AS owner_name, u.username AS owner_username
         FROM rpg_tables t
         JOIN users u ON u.id = t.owner_id
         WHERE t.id = ?`
      )
      .get(tableId);

    return res.json({
      table: {
        ...updated,
        is_owner: true,
        my_role: 'owner'
      }
    });
  });

  app.delete('/api/tables/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const { table, isOwner } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }
    if (!isOwner) {
      return res.status(403).json({ error: 'Apenas o dono da mesa pode excluir esta campanha.' });
    }

    const chars = await db.prepare('SELECT avatar_url FROM characters WHERE table_id = ?').all(tableId);
    for (const c of chars) {
      removeAvatarIfLocal(c.avatar_url);
    }

    const diaryImgs = await db
      .prepare(
        `SELECT d.image_url FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         WHERE c.table_id = ? AND d.image_url IS NOT NULL`
      )
      .all(tableId);
    for (const d of diaryImgs) {
      removeImageIfLocal(d.image_url);
    }

    await db.prepare('DELETE FROM rpg_tables WHERE id = ?').run(tableId);
    return res.json({ message: 'A mesa de RPG e suas crônicas foram excluídas.' });
  });

  // Table Membership Management (Administrative / Optional Roster)
  app.get('/api/tables/:id/members', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const { table } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }

    const owner = await db
      .prepare('SELECT id, username, display_name, email, bio, avatar_url FROM users WHERE id = ?')
      .get(table.owner_id);

    const members = await db
      .prepare(
        `SELECT
           tm.id AS membership_id,
           tm.table_id,
           tm.user_id,
           tm.role,
           tm.joined_at,
           u.username,
           u.display_name,
           u.email,
           u.bio,
           u.avatar_url
         FROM table_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.table_id = ?
         ORDER BY tm.joined_at ASC`
      )
      .all(tableId);

    return res.json({ owner, members });
  });

  app.post('/api/tables/:id/members', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const { table, isOwner } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }
    if (!isOwner) {
      return res.status(403).json({ error: 'Apenas o dono da mesa pode gerenciar seus participantes.' });
    }

    const { username, user_id, role } = req.body || {};
    const validRole = ['player', 'chronicler', 'co-gm'].includes(role) ? role : 'player';

    let targetUser = null;
    if (user_id) {
      targetUser = await db.prepare('SELECT * FROM users WHERE id = ?').get(Number(user_id));
    } else if (username) {
      const ident = String(username).trim();
      targetUser = await db
        .prepare('SELECT * FROM users WHERE username = ? OR email = ?')
        .get(ident, ident);
    }

    if (!targetUser) {
      return res.status(404).json({ error: 'Usuário não encontrado no Arquivo. Verifique o nome de usuário ou e-mail.' });
    }

    if (Number(targetUser.id) === Number(table.owner_id)) {
      return res.status(400).json({ error: 'O dono da mesa já possui acesso total a esta campanha.' });
    }

    const existing = await db
      .prepare('SELECT id FROM table_members WHERE table_id = ? AND user_id = ?')
      .get(tableId, targetUser.id);
    if (existing) {
      return res.status(409).json({ error: 'Este usuário já está registrado nesta mesa.' });
    }

    await db
      .prepare('INSERT INTO table_members (table_id, user_id, role) VALUES (?, ?, ?)')
      .run(tableId, targetUser.id, validRole);

    const memberRecord = await db
      .prepare(
        `SELECT
           tm.id AS membership_id,
           tm.table_id,
           tm.user_id,
           tm.role,
           tm.joined_at,
           u.username,
           u.display_name,
           u.email,
           u.bio,
           u.avatar_url
         FROM table_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.table_id = ? AND tm.user_id = ?`
      )
      .get(tableId, targetUser.id);

    return res.status(201).json({ member: memberRecord });
  });

  app.put('/api/tables/:id/members/:userId', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const targetUserId = Number(req.params.userId);
    const { table, isOwner } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }
    if (!isOwner) {
      return res.status(403).json({ error: 'Apenas o dono da mesa pode alterar o papel dos membros.' });
    }

    const { role } = req.body || {};
    if (!['player', 'chronicler', 'co-gm'].includes(role)) {
      return res.status(400).json({ error: 'Papel inválido informado.' });
    }

    const result = await db
      .prepare('UPDATE table_members SET role = ? WHERE table_id = ? AND user_id = ?')
      .run(role, tableId, targetUserId);

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Membro não encontrado nesta mesa.' });
    }

    const memberRecord = await db
      .prepare(
        `SELECT
           tm.id AS membership_id,
           tm.table_id,
           tm.user_id,
           tm.role,
           tm.joined_at,
           u.username,
           u.display_name,
           u.email,
           u.bio,
           u.avatar_url
         FROM table_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.table_id = ? AND tm.user_id = ?`
      )
      .get(tableId, targetUserId);

    return res.json({ member: memberRecord });
  });

  app.delete('/api/tables/:id/members/:userId', requireAuth, async (req, res) => {
    const db = getDb();
    const tableId = Number(req.params.id);
    const targetUserId = Number(req.params.userId);
    const { table, isOwner } = await getTableAccess(db, tableId, req.user.id);

    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }
    const isSelfLeave = Number(req.user.id) === targetUserId && !isOwner;
    if (!isOwner && !isSelfLeave) {
      return res.status(403).json({ error: 'Apenas o dono da mesa pode remover membros.' });
    }

    const result = await db
      .prepare('DELETE FROM table_members WHERE table_id = ? AND user_id = ?')
      .run(tableId, targetUserId);

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Membro não encontrado nesta mesa.' });
    }

    return res.json({ message: 'Membro removido da mesa.' });
  });

  // =========================================================================
  // 4. CHARACTERS & CHARACTER PROFILE ROUTES (GLOBAL READ, STRICT OWNER WRITE)
  // =========================================================================
  app.get('/api/characters', requireAuth, async (req, res) => {
    const db = getDb();
    const userId = req.user.id;
    const { table_id, mine, q } = req.query;

    if (table_id) {
      const access = await getTableAccess(db, Number(table_id), userId);
      if (!access.table) {
        return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
      }
    }

    const search = String(q || '').trim();
    const onlyMine = mine === 'true' || mine === '1';

    const rows = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           (SELECT COUNT(*) FROM diary_entries d WHERE d.character_id = c.id) AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         WHERE (? IS NULL OR c.table_id = ?)
           AND (? = 0 OR c.user_id = ?)
           AND (
             ? = ''
             OR c.name LIKE ?
             OR c.race LIKE ?
             OR c.character_class LIKE ?
             OR c.biography LIKE ?
           )
         ORDER BY c.updated_at DESC, c.id DESC`
      )
      .all(
        table_id ? Number(table_id) : null,
        table_id ? Number(table_id) : null,
        onlyMine ? 1 : 0,
        userId,
        search,
        `%${search}%`,
        `%${search}%`,
        `%${search}%`,
        `%${search}%`
      );

    return res.json({
      characters: rows.map((r) => formatCharacter(r, userId))
    });
  });

  app.post('/api/characters', requireAuth, singleAvatarUpload('avatar'), async (req, res) => {
    const db = getDb();
    const body = req.body || {};
    const tableId = Number(body.table_id);

    if (!tableId || Number.isNaN(tableId)) {
      return res.status(400).json({ error: 'É necessário selecionar uma mesa de RPG válida (table_id) para criar um personagem.' });
    }

    const { table } = await getTableAccess(db, tableId, req.user.id);
    if (!table) {
      return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
    }

    const cleanName = String(body.name || '').trim();
    const cleanTitle = String(body.title || '').trim();
    const cleanBio = String(body.biography || '').trim();
    const cleanGender = String(body.gender || '').trim();
    const cleanRace = String(body.race || '').trim();
    const cleanClass = String(body.class ?? body.character_class ?? '').trim();

    if (!cleanName) {
      return res.status(400).json({ error: 'O nome do personagem é obrigatório.' });
    }
    if (!cleanRace) {
      return res.status(400).json({ error: 'A raça do personagem é obrigatória.' });
    }
    if (!cleanClass) {
      return res.status(400).json({ error: 'A classe do personagem é obrigatória.' });
    }
    if (!cleanGender) {
      return res.status(400).json({ error: 'O gênero do personagem é obrigatório.' });
    }

    let avatarUrl = null;
    if (req.file && req.file.buffer) {
      try {
        avatarUrl = saveVerifiedAvatar(req.file.buffer, 'char');
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message });
      }
    }

    const result = await db
      .prepare(
        `INSERT INTO characters (table_id, user_id, name, title, avatar_url, biography, gender, race, character_class)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        tableId,
        req.user.id,
        cleanName,
        cleanTitle,
        avatarUrl,
        cleanBio,
        cleanGender,
        cleanRace,
        cleanClass
      );

    await db
      .prepare(`UPDATE rpg_tables SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`)
      .run(tableId);

    const created = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           0 AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         WHERE c.id = ?`
      )
      .get(result.lastInsertRowid);

    return res.status(201).json({
      character: formatCharacter(created, req.user.id)
    });
  });

  app.get('/api/characters/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const charId = Number(req.params.id);

    const row = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.era_label AS table_era,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           (SELECT COUNT(*) FROM diary_entries d WHERE d.character_id = c.id) AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         WHERE c.id = ?`
      )
      .get(charId);

    if (!row) {
      return res.status(404).json({ error: 'Perfil de personagem não encontrado no Arquivo.' });
    }

    const rawEntries = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE d.character_id = ?
         ORDER BY d.created_at DESC, d.id DESC`
      )
      .all(charId);

    const diaryEntries = rawEntries.map((entry) => formatDiaryEntry(entry, req.user.id));

    const companions = await db
      .prepare(
        `SELECT id, name, title, avatar_url, race, character_class AS class, user_id
         FROM characters
         WHERE table_id = ? AND id != ?
         ORDER BY name ASC`
      )
      .all(row.table_id, charId);

    return res.json({
      character: {
        ...formatCharacter(row, req.user.id),
        table_era: row.table_era
      },
      diary_entries: diaryEntries,
      companions
    });
  });

  app.put('/api/characters/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const charId = Number(req.params.id);

    const existing = await db
      .prepare(
        `SELECT c.*, t.owner_id AS table_owner_id
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         WHERE c.id = ?`
      )
      .get(charId);

    if (!existing) {
      return res.status(404).json({ error: 'Personagem não encontrado.' });
    }

    const isCharOwner = Number(existing.user_id) === Number(req.user.id);
    if (!isCharOwner) {
      return res.status(403).json({
        error: 'Apenas o dono do personagem pode editar este perfil.'
      });
    }

    const body = req.body || {};
    const nextName = body.name !== undefined ? String(body.name).trim() : existing.name;
    const nextTitle = body.title !== undefined ? String(body.title).trim() : existing.title;
    const nextBio = body.biography !== undefined ? String(body.biography).trim() : existing.biography;
    const nextGender = body.gender !== undefined ? String(body.gender).trim() : existing.gender;
    const nextRace = body.race !== undefined ? String(body.race).trim() : existing.race;
    const rawClass = body.class !== undefined ? body.class : body.character_class;
    const nextClass = rawClass !== undefined ? String(rawClass).trim() : existing.character_class;

    if (!nextName || !nextGender || !nextRace || !nextClass) {
      return res.status(400).json({
        error: 'Nome, gênero, raça e classe do personagem não podem ficar vazios.'
      });
    }

    await db
      .prepare(
        `UPDATE characters
         SET name = ?, title = ?, biography = ?, gender = ?, race = ?, character_class = ?,
             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?`
      )
      .run(nextName, nextTitle, nextBio, nextGender, nextRace, nextClass, charId);

    const updated = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           (SELECT COUNT(*) FROM diary_entries d WHERE d.character_id = c.id) AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         WHERE c.id = ?`
      )
      .get(charId);

    return res.json({
      character: formatCharacter(updated, req.user.id)
    });
  });

  // Upload or replace character profile picture (strictly character owner only)
  app.post('/api/characters/:id/avatar', requireAuth, singleAvatarUpload('avatar'), async (req, res) => {
    const db = getDb();
    const charId = Number(req.params.id);

    const existing = await db
      .prepare(
        `SELECT c.*, t.owner_id AS table_owner_id
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         WHERE c.id = ?`
      )
      .get(charId);

    if (!existing) {
      return res.status(404).json({ error: 'Personagem não encontrado.' });
    }

    const isCharOwner = Number(existing.user_id) === Number(req.user.id);
    if (!isCharOwner) {
      return res.status(403).json({
        error: 'Apenas o dono do personagem pode alterar a foto de perfil.'
      });
    }

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'Selecione um arquivo de imagem para enviar.' });
    }

    let avatarUrl;
    try {
      avatarUrl = saveVerifiedAvatar(req.file.buffer, `char-${charId}`);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }

    if (existing.avatar_url) {
      removeAvatarIfLocal(existing.avatar_url);
    }

    await db
      .prepare(
        `UPDATE characters
         SET avatar_url = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?`
      )
      .run(avatarUrl, charId);

    const updated = await db
      .prepare(
        `SELECT
           c.*,
           t.name AS table_name,
           t.system AS table_system,
           t.owner_id AS table_owner_id,
           u.display_name AS owner_name,
           u.username AS owner_username,
           (SELECT COUNT(*) FROM diary_entries d WHERE d.character_id = c.id) AS entry_count
         FROM characters c
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = c.user_id
         WHERE c.id = ?`
      )
      .get(charId);

    return res.json({
      character: formatCharacter(updated, req.user.id)
    });
  });

  app.delete('/api/characters/:id/avatar', requireAuth, async (req, res) => {
    const db = getDb();
    const charId = Number(req.params.id);

    const existing = await db.prepare('SELECT * FROM characters WHERE id = ?').get(charId);
    if (!existing) {
      return res.status(404).json({ error: 'Personagem não encontrado.' });
    }

    const isCharOwner = Number(existing.user_id) === Number(req.user.id);
    if (!isCharOwner) {
      return res.status(403).json({ error: 'Apenas o dono do personagem pode alterar o retrato.' });
    }

    if (existing.avatar_url) {
      removeAvatarIfLocal(existing.avatar_url);
    }

    await db
      .prepare(
        `UPDATE characters SET avatar_url = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`
      )
      .run(charId);

    return res.json({ message: 'Retrato do personagem restaurado para o brasão padrão.' });
  });

  app.delete('/api/characters/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const charId = Number(req.params.id);

    const existing = await db.prepare('SELECT * FROM characters WHERE id = ?').get(charId);
    if (!existing) {
      return res.status(404).json({ error: 'Personagem não encontrado.' });
    }

    const isCharOwner = Number(existing.user_id) === Number(req.user.id);
    if (!isCharOwner) {
      return res.status(403).json({
        error: 'Apenas o dono do personagem pode excluí-lo.'
      });
    }

    if (existing.avatar_url) {
      removeAvatarIfLocal(existing.avatar_url);
    }

    const diaryImgs = await db
      .prepare('SELECT image_url FROM diary_entries WHERE character_id = ? AND image_url IS NOT NULL')
      .all(charId);
    for (const d of diaryImgs) {
      removeImageIfLocal(d.image_url);
    }

    await db.prepare('DELETE FROM characters WHERE id = ?').run(charId);
    return res.json({ message: 'Personagem e seus registros de diário foram excluídos.' });
  });

  // =========================================================================
  // 5. DIARY ENTRIES (CHRONICLES) ROUTES (GLOBAL READ, STRICT OWNER WRITE)
  // =========================================================================
  app.get('/api/diaries', requireAuth, async (req, res) => {
    const db = getDb();
    const userId = req.user.id;
    const { table_id, character_id, date, q } = req.query;

    if (table_id) {
      const access = await getTableAccess(db, Number(table_id), userId);
      if (!access.table) {
        return res.status(404).json({ error: 'Mesa de RPG não encontrada.' });
      }
    }

    if (character_id) {
      const charRow = await db
        .prepare('SELECT id, table_id FROM characters WHERE id = ?')
        .get(Number(character_id));
      if (!charRow) {
        return res.status(404).json({ error: 'Personagem não encontrado.' });
      }
    }

    const search = String(q || '').trim();
    const dateFilter = String(date || '').trim();

    const rows = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE (? IS NULL OR t.id = ?)
           AND (? IS NULL OR c.id = ?)
           AND (? = '' OR substr(d.created_at, 1, 10) = ?)
           AND (
             ? = ''
             OR d.title LIKE ?
             OR d.content LIKE ?
             OR d.session_label LIKE ?
             OR c.name LIKE ?
           )
         ORDER BY d.created_at DESC, d.id DESC`
      )
      .all(
        table_id ? Number(table_id) : null,
        table_id ? Number(table_id) : null,
        character_id ? Number(character_id) : null,
        character_id ? Number(character_id) : null,
        dateFilter,
        dateFilter,
        search,
        `%${search}%`,
        `%${search}%`,
        `%${search}%`,
        `%${search}%`
      );

    return res.json({
      entries: rows.map((r) => formatDiaryEntry(r, userId))
    });
  });

  app.get('/api/diaries/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const entryId = Number(req.params.id);

    const row = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE d.id = ?`
      )
      .get(entryId);

    if (!row) {
      return res.status(404).json({ error: 'Registro de diário não encontrado no Arquivo.' });
    }

    return res.json({
      entry: formatDiaryEntry(row, req.user.id)
    });
  });

  app.post('/api/diaries', requireAuth, singleImageUpload('image'), async (req, res) => {
    const db = getDb();
    const { character_id, title, content, session_label } = req.body || {};

    if (!character_id || Number.isNaN(Number(character_id))) {
      return res.status(400).json({
        error: 'Todo registro de diário deve estar associado a um personagem existente (character_id é obrigatório).'
      });
    }

    const charId = Number(character_id);
    const character = await db.prepare('SELECT * FROM characters WHERE id = ?').get(charId);
    if (!character) {
      return res.status(404).json({ error: 'O personagem selecionado não existe.' });
    }

    const isCharOwner = Number(character.user_id) === Number(req.user.id);
    if (!isCharOwner) {
      return res.status(403).json({
        error: 'Você só pode escrever registros de diário para os seus próprios personagens.'
      });
    }

    const cleanTitle = String(title || '').trim();
    const cleanContent = String(content || '').trim();
    const cleanSession = String(session_label || '').trim();

    if (!cleanTitle) {
      return res.status(400).json({ error: 'O título do registro de diário é obrigatório.' });
    }
    if (!cleanContent) {
      return res.status(400).json({ error: 'O conteúdo do registro de diário não pode ficar vazio.' });
    }

    let imageUrl = null;
    if (req.file && req.file.buffer) {
      try {
        imageUrl = saveVerifiedImage(req.file.buffer, 'diary');
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message });
      }
    }

    const result = await db
      .prepare(
        `INSERT INTO diary_entries (character_id, author_id, title, content, session_label, image_url)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(charId, req.user.id, cleanTitle, cleanContent, cleanSession, imageUrl);

    await db
      .prepare(`UPDATE characters SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`)
      .run(charId);
    await db
      .prepare(`UPDATE rpg_tables SET updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`)
      .run(character.table_id);

    const created = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE d.id = ?`
      )
      .get(result.lastInsertRowid);

    return res.status(201).json({
      entry: formatDiaryEntry(created, req.user.id)
    });
  });

  app.put('/api/diaries/:id', requireAuth, singleImageUpload('image'), async (req, res) => {
    const db = getDb();
    const entryId = Number(req.params.id);

    const existing = await db
      .prepare(
        `SELECT
           d.*,
           c.table_id,
           c.user_id AS character_owner_id
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         WHERE d.id = ?`
      )
      .get(entryId);

    if (!existing) {
      return res.status(404).json({ error: 'Registro de diário não encontrado.' });
    }

    const isAuthor = Number(existing.author_id) === Number(req.user.id);
    if (!isAuthor) {
      return res.status(403).json({ error: 'Apenas o autor deste registro de diário pode editá-lo.' });
    }

    const { title, content, session_label, remove_image } = req.body || {};
    const nextTitle = title !== undefined ? String(title).trim() : existing.title;
    const nextContent = content !== undefined ? String(content).trim() : existing.content;
    const nextSession = session_label !== undefined ? String(session_label).trim() : existing.session_label;

    if (!nextTitle || !nextContent) {
      return res.status(400).json({ error: 'O título e o conteúdo do registro não podem ficar vazios.' });
    }

    let nextImageUrl = existing.image_url || null;
    const shouldRemoveImage =
      remove_image === true || remove_image === 'true' || remove_image === '1';

    if (req.file && req.file.buffer) {
      let uploadedUrl;
      try {
        uploadedUrl = saveVerifiedImage(req.file.buffer, `diary-${entryId}`);
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message });
      }
      if (existing.image_url) {
        removeImageIfLocal(existing.image_url);
      }
      nextImageUrl = uploadedUrl;
    } else if (shouldRemoveImage) {
      if (existing.image_url) {
        removeImageIfLocal(existing.image_url);
      }
      nextImageUrl = null;
    }

    await db
      .prepare(
        `UPDATE diary_entries
         SET title = ?, content = ?, session_label = ?, image_url = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?`
      )
      .run(nextTitle, nextContent, nextSession, nextImageUrl, entryId);

    const updated = await db
      .prepare(
        `SELECT
           d.*,
           c.name AS character_name,
           c.title AS character_title,
           c.avatar_url AS character_avatar,
           c.race AS character_race,
           c.character_class AS character_class,
           c.user_id AS character_owner_id,
           t.id AS table_id,
           t.name AS table_name,
           t.owner_id AS table_owner_id,
           u.display_name AS author_name,
           u.username AS author_username
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         JOIN rpg_tables t ON t.id = c.table_id
         JOIN users u ON u.id = d.author_id
         WHERE d.id = ?`
      )
      .get(entryId);

    return res.json({
      entry: formatDiaryEntry(updated, req.user.id)
    });
  });

  app.delete('/api/diaries/:id', requireAuth, async (req, res) => {
    const db = getDb();
    const entryId = Number(req.params.id);

    const existing = await db
      .prepare(
        `SELECT
           d.*,
           c.table_id,
           c.user_id AS character_owner_id
         FROM diary_entries d
         JOIN characters c ON c.id = d.character_id
         WHERE d.id = ?`
      )
      .get(entryId);

    if (!existing) {
      return res.status(404).json({ error: 'Registro de diário não encontrado.' });
    }

    const isAuthor = Number(existing.author_id) === Number(req.user.id);
    if (!isAuthor) {
      return res.status(403).json({ error: 'Apenas o autor deste registro de diário pode excluí-lo.' });
    }

    if (existing.image_url) {
      removeImageIfLocal(existing.image_url);
    }

    await db.prepare('DELETE FROM diary_entries WHERE id = ?').run(entryId);
    return res.json({ message: 'Registro de diário excluído do Arquivo.' });
  });

  // Serve built frontend in production if dist/ exists (skip on Vercel where static files are served by CDN)
  if (!process.env.VERCEL) {
    const distDir = path.resolve(__dirname, '..', 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
          return next();
        }
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  return app;
}
