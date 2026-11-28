// Server-side quiz module: definitions, live sessions, participant API,
// presenter monitor and statistics export.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const yaml = require('js-yaml');

module.exports = function setupQuiz(app, deps) {
  const {
    DATA,
    ROOT,
    requireAuth,
    currentUser,
    canManageDeck,
    findDeckEntry,
    escapeHtml,
    layout,
  } = deps;

  const DECKS = path.join(DATA, 'decks');
  const QUIZZES_FILE = path.join(DATA, 'quizzes.json');
  const SESSIONS_DIR = path.join(DATA, 'quiz-sessions');
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });

  function nowISO() { return new Date().toISOString(); }
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
  }
  function writeJson(file, data) {
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o644 });
    fs.renameSync(tmp, file);
  }
  function formatTime(value) {
    try { return new Date(value).toLocaleString('ru-RU'); } catch (e) { return ''; }
  }

  // ── Quiz definitions (seeded from deck markdown) ───────────────────────────

  let registry = readJson(QUIZZES_FILE, {});
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) registry = {};

  function saveRegistry() { writeJson(QUIZZES_FILE, registry); }

  function splitDeckParts(text) { return String(text).split(/\n---\n/); }

  function normalizeOptions(options) {
    return (options || []).map((o) => ({ label: String(o && o.label), text: String(o && o.text) }));
  }

  function parseQuizFromDeck(deckSlug) {
    const entry = findDeckEntry(deckSlug);
    if (!entry) return null;
    let text;
    try { text = fs.readFileSync(entry.entry, 'utf8'); } catch (e) { return null; }
    if (!/^\s*layout:\s*quiz(-results)?\s*$/m.test(text)) return null;
    const parts = splitDeckParts(text);
    let title = deckSlug;
    for (const part of parts) {
      let obj;
      try { obj = yaml.load(part); } catch (e) { continue; }
      if (obj && typeof obj === 'object' && obj.title) { title = String(obj.title); break; }
    }
    const questions = {};
    const order = [];
    parts.forEach((part, index) => {
      let obj;
      try { obj = yaml.load(part); } catch (e) { return; }
      if (!obj || typeof obj !== 'object' || !obj.quizId) return;
      const id = String(obj.quizId);
      if (obj.layout === 'quiz') {
        const question = {
          id,
          text: String(obj.question || ''),
          type: obj.type === 'multi' || obj.type === 'text' ? obj.type : 'choice',
          options: normalizeOptions(obj.options),
          hint: obj.hintText ? String(obj.hintText) : '',
          order: index,
          correct: null,
        };
        questions[id] = question;
        order.push(id);
      } else if (obj.layout === 'quiz-results') {
        const correct = [];
        for (const opt of obj.options || []) {
          if (opt && opt.correct) correct.push(String(opt.label));
        }
        const existing = questions[id] || {
          id,
          text: String(obj.question || ''),
          type: obj.type === 'multi' || obj.type === 'text' ? obj.type : 'choice',
          options: normalizeOptions(obj.options),
          hint: '',
          order: order.length ? index : index,
          correct: null,
        };
        const type = existing.type;
        if (type === 'text') existing.correct = obj.correctText != null ? String(obj.correctText) : existing.correct;
        else existing.correct = correct.length ? correct : existing.correct;
        if (!existing.options.length) existing.options = normalizeOptions(obj.options);
        if (!existing.text && obj.question) existing.text = String(obj.question);
        if (!questions[id]) { questions[id] = existing; order.push(id); }
      }
    });
    if (!order.length) return null;
    const questionList = order.map((id) => questions[id]);
    const map = {};
    for (const q of questionList) map[q.id] = q;
    try {
      const stat = fs.statSync(entry.entry);
      return { deck: deckSlug, title, questions: map, updatedAt: stat.mtime.toISOString(), importedAt: nowISO() };
    } catch (e) {
      return { deck: deckSlug, title, questions: map, updatedAt: nowISO(), importedAt: nowISO() };
    }
  }

  function ensureQuiz(deckSlug, force) {
    if (!deckSlug) return null;
    const entry = findDeckEntry(deckSlug);
    if (!entry) return null;
    const existing = registry[deckSlug];
    let needs = force || !existing;
    if (!needs) {
      const count = existing.questions ? Object.keys(existing.questions).length : 0;
      if (!count) needs = true;
      else {
        try {
          const mtime = fs.statSync(entry.entry).mtime.toISOString();
          if (mtime !== existing.updatedAt) needs = true;
        } catch (e) {}
      }
    }
    if (needs) {
      const parsed = parseQuizFromDeck(deckSlug);
      if (parsed) { registry[deckSlug] = parsed; saveRegistry(); }
    }
    return registry[deckSlug] || null;
  }

  function scanQuizDecks() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(DECKS); } catch (e) { return out; }
    for (const name of names) {
      let slug = null;
      try {
        const full = path.join(DECKS, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) slug = name;
        else if (stat.isFile() && /\.md$/i.test(name)) slug = name.replace(/\.md$/i, '');
      } catch (e) { continue; }
      if (!slug) continue;
      if (['components', 'assets', 'public', 'Mult', 'node_modules', 'theme-spbu', 'slidev-deploy'].includes(slug)) continue;
      const quiz = ensureQuiz(slug, false);
      if (quiz && quiz.questions && Object.keys(quiz.questions).length) out.push(quiz);
    }
    return out;
  }

  function questionList(source) {
    const questions = (source && source.questions) || {};
    return Object.values(questions).sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  function questionMap(source) {
    const map = {};
    for (const q of questionList(source)) map[q.id] = q;
    return map;
  }

  function publicQuestion(q, index, total) {
    return {
      id: q.id,
      text: q.text,
      type: q.type,
      options: q.options,
      hint: q.hint || '',
      index: index + 1,
      total,
    };
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  const memory = new Map();

  function validSessionId(id) { return typeof id === 'string' && /^[a-z0-9-]{6,40}$/i.test(id); }
  function sessionPath(id) { return path.join(SESSIONS_DIR, id + '.json'); }

  function loadSession(id) {
    if (!validSessionId(id)) return null;
    if (memory.has(id)) return memory.get(id);
    const s = readJson(sessionPath(id), null);
    if (s) memory.set(id, s);
    return s;
  }
  function saveSession(session) {
    session.updatedAt = nowISO();
    memory.set(session.id, session);
    writeJson(sessionPath(session.id), session);
  }
  function listSessions() {
    let files = [];
    try { files = fs.readdirSync(SESSIONS_DIR); } catch (e) { return []; }
    const out = [];
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const s = readJson(path.join(SESSIONS_DIR, name), null);
      if (s) out.push(s);
    }
    out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
    return out;
  }
  function liveSessionForDeck(deckSlug) {
    const live = listSessions().filter((s) => s.status === 'live' && (!deckSlug || s.deck === deckSlug));
    return live[0] || null;
  }
  function latestSessionForDeck(deckSlug) {
    return listSessions().find((s) => s.deck === deckSlug) || null;
  }

  // Closes the active question once its timer runs out. Called on every read
  // path, so a question closes even when nobody answered all of it.
  function enforceTimer(session) {
    if (!session || session.status !== 'live') return false;
    if (!session.activeQuestionId || !session.activeEndsAt) return false;
    if (Date.parse(session.activeEndsAt) > Date.now()) return false;
    session.closed = Array.from(new Set([...(session.closed || []), session.activeQuestionId]));
    session.activeQuestionId = null;
    session.activeEndsAt = null;
    saveSession(session);
    return true;
  }

  function remainingMs(session) {
    if (!session || !session.activeEndsAt) return null;
    return Math.max(0, Date.parse(session.activeEndsAt) - Date.now());
  }

  function startSession(deckSlug, user) {
    const quiz = ensureQuiz(deckSlug, true);
    if (!quiz) return null;
    for (const s of listSessions()) {
      if (s.status === 'live' && s.deck === deckSlug) {
        s.status = 'finished';
        s.activeQuestionId = null;
        s.finishedAt = nowISO();
        saveSession(s);
      }
    }
    const id = 'q' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const session = {
      id,
      deck: deckSlug,
      title: quiz.title,
      status: 'live',
      activeQuestionId: null,
      activeEndsAt: null,
      closed: [],
      revealed: {},
      questions: JSON.parse(JSON.stringify(quiz.questions)),
      participants: {},
      startedAt: nowISO(),
      createdBy: user ? user.username : null,
      updatedAt: nowISO(),
    };
    saveSession(session);
    return session;
  }

  function questionIndex(session, qid) {
    const list = questionList(session);
    const i = list.findIndex((q) => q.id === qid);
    return i;
  }

  function normalizeText(value) {
    return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, '');
  }

  function computeCorrect(question, value) {
    if (!question || value == null) return null;
    if (question.type === 'text') {
      if (question.correct == null || question.correct === '') return null;
      return normalizeText(value) === normalizeText(question.correct);
    }
    const correct = Array.isArray(question.correct) ? question.correct : (question.correct == null ? null : [String(question.correct)]);
    if (!correct || !correct.length) return null;
    if (question.type === 'multi') {
      const given = (Array.isArray(value) ? value : [value]).map(String).sort();
      const want = correct.map(String).sort();
      return given.length === want.length && given.every((v, i) => v === want[i]);
    }
    return correct.length === 1 && String(value) === correct[0];
  }

  function aggregate(session, qid) {
    const map = questionMap(session);
    const question = map[qid];
    const optionCounts = {};
    const textCounts = {};
    if (question) for (const o of question.options || []) optionCounts[o.label] = 0;
    let answered = 0;
    let correct = 0;
    let unknown = 0;
    for (const p of Object.values(session.participants || {})) {
      const a = p.answers && p.answers[qid];
      if (!a || a.value == null || a.value === '') continue;
      answered++;
      const ok = computeCorrect(question, a.value);
      if (ok === true) correct++;
      else if (ok === null) unknown++;
      if (question) {
        if (question.type === 'multi') {
          for (const v of (Array.isArray(a.value) ? a.value : [a.value])) {
            optionCounts[v] = (optionCounts[v] || 0) + 1;
          }
        } else if (question.type === 'text') {
          const key = String(a.value);
          textCounts[key] = (textCounts[key] || 0) + 1;
        } else {
          const key = String(a.value);
          optionCounts[key] = (optionCounts[key] || 0) + 1;
        }
      }
    }
    return {
      questionId: qid,
      answered,
      correct,
      unknown,
      optionCounts,
      textCounts,
      correctValue: question ? question.correct : null,
      type: question ? question.type : null,
    };
  }

  function participantSummary(session, participant) {
    const list = questionList(session);
    let score = 0;
    let known = 0;
    let answered = 0;
    const items = list.map((q) => {
      const a = participant.answers && participant.answers[q.id];
      const value = a ? a.value : null;
      const ok = value == null ? null : computeCorrect(q, value);
      if (value != null) answered++;
      if (ok !== null) known++;
      if (ok === true) score++;
      return { id: q.id, text: q.text, type: q.type, answer: value, correct: ok, correctValue: q.correct };
    });
    return { score, known, answered, total: list.length, items };
  }

  function participantByToken(session, token) {
    if (!token) return null;
    for (const p of Object.values(session.participants || {})) {
      if (p.token && p.token === token) return p;
    }
    return null;
  }

  // ── Auth helpers ───────────────────────────────────────────────────────────

  function canManageQuiz(user, quiz) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    return quiz && canManageDeck(user, quiz.deck);
  }
  function canManageSession(user, session) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    return session && canManageDeck(user, session.deck);
  }

  // ── Export helpers ─────────────────────────────────────────────────────────

  function csvField(value) {
    const s = value == null ? '' : String(value);
    if (/[",\n\r;]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function toCsv(rows) {
    return '\uFEFF' + rows.map((row) => row.map(csvField).join(';')).join('\r\n') + '\r\n';
  }
  function xmlEscape(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  }
  function columnName(index) {
    let n = index;
    let s = '';
    do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
    return s;
  }
  function sheetXml(rows) {
    const body = rows.map((row, r) => {
      const cells = row.map((value, c) => {
        const ref = columnName(c) + (r + 1);
        return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(value) + '</t></is></c>';
      }).join('');
      return '<row r="' + (r + 1) + '">' + cells + '</row>';
    }).join('');
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + body + '</sheetData></worksheet>';
  }
  function safeSheetName(name) {
    return String(name).replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31) || 'Лист';
  }
  function buildXlsx(sheets) {
    const zip = new AdmZip();
    const files = {
      '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') +
        '</Types>',
      '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
      'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        sheets.map((s, i) => '<sheet name="' + xmlEscape(safeSheetName(s.name)) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') +
        '</sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
        '</Relationships>',
    };
    for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content, 'utf8'));
    sheets.forEach((s, i) => zip.addFile('xl/worksheets/sheet' + (i + 1) + '.xml', Buffer.from(sheetXml(s.rows), 'utf8')));
    return zip.toBuffer();
  }

  function displayAnswer(question, value) {
    if (value == null || value === '') return '';
    if (question && question.type === 'multi') return (Array.isArray(value) ? value : [value]).join(', ');
    return String(value);
  }

  function buildExport(session) {
    const list = questionList(session);
    const participants = Object.values(session.participants || {})
      .sort((a, b) => String(a.group || '').localeCompare(String(b.group || '')) || String(a.name || '').localeCompare(String(b.name || '')));

    const studentRows = [['st', 'ФИО', 'Группа', 'Вошёл', 'Ответил вопросов', 'Балл', 'Проверено', 'Из вопросов']];
    for (const q of list) {
      studentRows[0].push(q.id + ': ответ', q.id + ': верно');
    }
    for (const p of participants) {
      const summary = participantSummary(session, p);
      const row = [p.st, p.name, p.group, formatTime(p.joinedAt), summary.answered, summary.score, summary.known, list.length];
      for (const q of list) {
        const a = p.answers && p.answers[q.id];
        const value = a ? a.value : null;
        const ok = value == null ? null : computeCorrect(q, value);
        row.push(displayAnswer(q, value), ok === true ? 'верно' : ok === false ? 'неверно' : '');
      }
      studentRows.push(row);
    }

    const questionRows = [['№', 'id', 'Вопрос', 'Тип', 'Правильный ответ', 'Ответили', 'Верно', 'Не проверено', 'Распределение']];
    list.forEach((q, i) => {
      const ag = aggregate(session, q.id);
      const parts = [];
      for (const o of q.options || []) parts.push(o.label + '=' + (ag.optionCounts[o.label] || 0));
      if (q.type === 'text') {
        for (const [text, count] of Object.entries(ag.textCounts).sort((a, b) => b[1] - a[1])) parts.push(text + '=' + count);
      }
      const correctText = Array.isArray(q.correct) ? q.correct.join(', ') : (q.correct == null ? '' : String(q.correct));
      questionRows.push([i + 1, q.id, q.text, q.type || 'choice', correctText, ag.answered, ag.correct, ag.unknown, parts.join('; ')]);
    });

    const answerRows = [['st', 'ФИО', 'Группа', 'Вопрос', 'Ответ', 'Верно', 'Когда']];
    for (const p of participants) {
      for (const q of list) {
        const a = p.answers && p.answers[q.id];
        if (!a) continue;
        const ok = computeCorrect(q, a.value);
        answerRows.push([p.st, p.name, p.group, q.id + '. ' + q.text, displayAnswer(q, a.value), ok === true ? 'верно' : ok === false ? 'неверно' : '', formatTime(a.at)]);
      }
    }

    return {
      sheets: [
        { name: 'Студенты', rows: studentRows },
        { name: 'Вопросы', rows: questionRows },
        { name: 'Ответы', rows: answerRows },
      ],
      csvRows: studentRows,
    };
  }

  // ── Public participant API ─────────────────────────────────────────────────

  app.get('/quiz', (req, res) => {
    res.sendFile(path.join(ROOT, 'public', 'quiz.html'));
  });

  app.get('/api/quiz/info', (req, res) => {
    const deck = String(req.query.deck || '').trim();
    const session = deck ? liveSessionForDeck(deck) : liveSessionForDeck();
    if (!session) return res.json({ live: false });
    res.json({
      live: true,
      sessionId: session.id,
      deck: session.deck,
      title: session.title,
      total: questionList(session).length,
      participants: Object.keys(session.participants || {}).length,
    });
  });

  app.post('/api/quiz/join', (req, res) => {
    const body = req.body || {};
    const deck = String(body.deck || '').trim();
    let session = body.sessionId ? loadSession(String(body.sessionId)) : null;
    if (!session && deck) session = liveSessionForDeck(deck);
    if (!session && !deck) session = liveSessionForDeck();
    if (!session || session.status !== 'live') {
      return res.status(400).json({ error: 'Сейчас нет запущенного квиза.' });
    }
    const st = String(body.st || '').trim().toLowerCase();
    const name = String(body.name || '').trim().slice(0, 80);
    const group = String(body.group || '').trim().slice(0, 40);
    if (!/^st\d{5,10}$/.test(st)) return res.status(400).json({ error: 'Введите номер студенческого в формате stXXXXXX.' });
    if (name.length < 2) return res.status(400).json({ error: 'Введите ФИО.' });
    if (!group) return res.status(400).json({ error: 'Введите группу.' });
    if (session.participants[st]) return res.status(409).json({ error: 'Этот номер уже вошёл в квиз. Если это вы — откройте страницу заново на том же устройстве.' });
    const token = crypto.randomBytes(16).toString('hex');
    session.participants[st] = { st, name, group, token, joinedAt: nowISO(), lastSeen: nowISO(), answers: {} };
    saveSession(session);
    res.json({ ok: true, sessionId: session.id, token, st, title: session.title });
  });

  app.get('/api/quiz/state', (req, res) => {
    const session = loadSession(String(req.query.session || ''));
    if (!session) return res.status(404).json({ error: 'Квиз не найден.' });
    enforceTimer(session);
    const participant = participantByToken(session, String(req.query.token || ''));
    if (!participant) return res.status(403).json({ error: 'Нет доступа к этому квизу.' });
    participant.lastSeen = nowISO();
    const total = questionList(session).length;
    const base = {
      sessionId: session.id,
      title: session.title,
      status: session.status,
      total,
      participants: Object.keys(session.participants || {}).length,
    };
    if (session.status === 'finished') {
      return res.json(Object.assign(base, { finished: true, summary: participantSummary(session, participant) }));
    }
    const activeId = session.activeQuestionId;
    if (!activeId) return res.json(Object.assign(base, { waiting: true }));
    const map = questionMap(session);
    const q = map[activeId];
    if (!q) return res.json(Object.assign(base, { waiting: true }));
    const index = questionIndex(session, activeId);
    const mine = participant.answers && participant.answers[activeId];
    const ag = aggregate(session, activeId);
    const payload = Object.assign(base, {
      question: publicQuestion(q, index, total),
      answered: !!mine,
      myAnswer: mine ? mine.value : null,
      answeredCount: ag.answered,
      closed: false,
      endsAt: session.activeEndsAt || null,
      remainingMs: remainingMs(session),
    });
    // Live distribution is shown to a participant only after they answered.
    // No correctness fields here: the right answer is still end-of-quiz only.
    if (mine) {
      payload.results = {
        answered: ag.answered,
        participants: Object.keys(session.participants || {}).length,
        optionCounts: ag.optionCounts,
        textCounts: ag.textCounts,
      };
    }
    res.json(payload);
  });

  app.post('/api/quiz/answer', (req, res) => {
    const body = req.body || {};
    const session = loadSession(String(body.session || ''));
    if (session) enforceTimer(session);
    if (!session || session.status !== 'live') return res.status(400).json({ error: 'Квиз не активен.' });
    const participant = participantByToken(session, String(body.token || ''));
    if (!participant) return res.status(403).json({ error: 'Нет доступа.' });
    const qid = String(body.questionId || '');
    if (session.activeQuestionId !== qid) return res.status(409).json({ error: 'Этот вопрос уже закрыт.' });
    if (participant.answers && participant.answers[qid]) {
      return res.status(409).json({ error: 'Ответ уже принят — изменить его нельзя.' });
    }
    const question = questionMap(session)[qid];
    if (!question) return res.status(404).json({ error: 'Вопрос не найден.' });
    let value = body.answer;
    if (question.type === 'text') {
      value = String(value == null ? '' : value).trim().slice(0, 200);
      if (!value) return res.status(400).json({ error: 'Введите ответ.' });
    } else if (question.type === 'multi') {
      if (!Array.isArray(value) || !value.length) return res.status(400).json({ error: 'Выберите хотя бы один вариант.' });
      const labels = new Set((question.options || []).map((o) => o.label));
      value = value.map(String).filter((v) => labels.has(v));
      if (!value.length) return res.status(400).json({ error: 'Некорректный ответ.' });
    } else {
      value = String(value == null ? '' : value);
      const labels = new Set((question.options || []).map((o) => o.label));
      if (!labels.has(value)) return res.status(400).json({ error: 'Выберите вариант ответа.' });
    }
    participant.answers[qid] = { value, at: nowISO() };
    participant.lastSeen = nowISO();
    saveSession(session);
    res.json({ ok: true });
  });

  // ── Presenter: sessions and monitor ────────────────────────────────────────

  function sessionPayload(session, withParticipants) {
    const list = questionList(session);
    const payload = {
      id: session.id,
      deck: session.deck,
      title: session.title,
      status: session.status,
      activeQuestionId: session.activeQuestionId,
      activeEndsAt: session.activeEndsAt || null,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt || null,
      participants: Object.keys(session.participants || {}).length,
      questions: list.map((q, i) => {
        const ag = aggregate(session, q.id);
        return Object.assign({ index: i + 1, id: q.id, text: q.text, type: q.type, options: q.options, revealed: !!(session.revealed && session.revealed[q.id]) }, ag);
      }),
    };
    if (withParticipants) {
      payload.list = Object.values(session.participants || {}).map((p) => {
        const summary = participantSummary(session, p);
        return { st: p.st, name: p.name, group: p.group, joinedAt: p.joinedAt, answered: summary.answered, score: summary.score, known: summary.known };
      });
    }
    return payload;
  }

  app.get('/api/quiz/session/:id', requireAuth, (req, res) => {
    const session = loadSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Сессия не найдена.' });
    if (!canManageSession(req.currentUser, session)) return res.status(403).json({ error: 'Нет доступа.' });
    enforceTimer(session);
    res.json(sessionPayload(session, true));
  });

  app.post('/api/quiz/session/:id/control', requireAuth, (req, res) => {
    const session = loadSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Сессия не найдена.' });
    if (!canManageSession(req.currentUser, session)) return res.status(403).json({ error: 'Нет доступа.' });
    const action = String((req.body || {}).action || '');
    if (action === 'open') {
      const qid = String((req.body || {}).questionId || '');
      if (!questionMap(session)[qid]) return res.status(400).json({ error: 'Вопрос не найден.' });
      session.status = 'live';
      session.activeQuestionId = qid;
      session.closed = (session.closed || []).filter((id) => id !== qid);
      if (session.revealed) delete session.revealed[qid];
      let duration = parseInt((req.body || {}).duration, 10);
      if (!Number.isFinite(duration) || duration < 0) duration = 0;
      if (duration > 3600) duration = 3600;
      session.activeEndsAt = duration > 0 ? new Date(Date.now() + duration * 1000).toISOString() : null;
      saveSession(session);
      return res.json({ ok: true });
    }
    if (action === 'close') {
      if (session.activeQuestionId) session.closed = Array.from(new Set([...(session.closed || []), session.activeQuestionId]));
      session.activeQuestionId = null;
      session.activeEndsAt = null;
      saveSession(session);
      return res.json({ ok: true });
    }
    if (action === 'reveal') {
      const qid = String((req.body || {}).questionId || session.activeQuestionId || '');
      if (!qid || !questionMap(session)[qid]) return res.status(400).json({ error: 'Вопрос не найден.' });
      session.revealed = session.revealed || {};
      session.revealed[qid] = true;
      session.closed = Array.from(new Set([...(session.closed || []), qid]));
      if (session.activeQuestionId === qid) session.activeQuestionId = null;
      session.activeEndsAt = null;
      saveSession(session);
      return res.json({ ok: true });
    }
    if (action === 'finish') {
      session.status = 'finished';
      session.activeQuestionId = null;
      session.activeEndsAt = null;
      session.finishedAt = nowISO();
      saveSession(session);
      return res.json({ ok: true });
    }
    res.status(400).json({ error: 'Неизвестное действие.' });
  });

  // Deck-facing API: the Slidev deck drives question activation automatically.
  function liveSessionByRequestDeck(req) {
    const deck = String((req.body && req.body.deck) || req.query.deck || '').trim();
    return { deck, session: deck ? liveSessionForDeck(deck) : null };
  }

  app.get('/api/quiz/deck/state', requireAuth, (req, res) => {
    const { deck, session } = liveSessionByRequestDeck(req);
    if (!session) return res.json({ live: false, deck });
    enforceTimer(session);
    const qid = String(req.query.questionId || '');
    const list = questionList(session);
    const map = questionMap(session);
    const targetId = qid || session.activeQuestionId;
    const index = targetId ? list.findIndex((q) => q.id === targetId) : -1;
    const payload = {
      live: true,
      sessionId: session.id,
      title: session.title,
      status: session.status,
      activeQuestionId: session.activeQuestionId,
      activeEndsAt: session.activeEndsAt || null,
      remainingMs: remainingMs(session),
      participants: Object.keys(session.participants || {}).length,
      total: list.length,
      questionIndex: index >= 0 ? index + 1 : null,
      revealed: !!(targetId && session.revealed && session.revealed[targetId]),
      closed: !!(targetId && (session.closed || []).includes(targetId)),
    };
    if (targetId && map[targetId]) {
      payload.aggregate = aggregate(session, targetId);
    }
    res.json(payload);
  });

  app.post('/api/quiz/deck/start', requireAuth, (req, res) => {
    const deck = String((req.body || {}).deck || req.query.deck || '').trim();
    if (!deck) return res.status(400).json({ error: 'Не указана дека.' });
    if (!canManageDeck(req.currentUser, deck)) return res.status(403).json({ error: 'Нет доступа.' });
    let session = liveSessionForDeck(deck);
    if (!session) session = startSession(deck, req.currentUser);
    if (!session) return res.status(400).json({ error: 'Не удалось запустить квиз.' });
    res.json({ live: true, sessionId: session.id, title: session.title });
  });

  app.post('/api/quiz/deck/finish', requireAuth, (req, res) => {
    const deck = String((req.body || {}).deck || req.query.deck || '').trim();
    if (!deck) return res.status(400).json({ error: 'Не указана дека.' });
    if (!canManageDeck(req.currentUser, deck)) return res.status(403).json({ error: 'Нет доступа.' });
    const session = liveSessionForDeck(deck);
    if (!session) return res.json({ ok: true, live: false });
    session.status = 'finished';
    session.activeQuestionId = null;
    session.finishedAt = nowISO();
    saveSession(session);
    res.json({ ok: true, live: false });
  });

  app.post('/api/quiz/deck/activate', requireAuth, (req, res) => {
    let { deck, session } = liveSessionByRequestDeck(req);
    if (!session && deck && canManageDeck(req.currentUser, deck)) {
      // Auto-start only on a deck that has never been run. Once a session is
      // finished, going back to a question slide must not silently start a new
      // quiz; use the "Запустить квиз" button instead.
      const hasHistory = listSessions().some((s) => s.deck === deck);
      if (!hasHistory) session = startSession(deck, req.currentUser);
    }
    if (!session) return res.json({ live: false, deck });
    enforceTimer(session);
    const qid = String((req.body || {}).questionId || '');
    if (!questionMap(session)[qid]) return res.status(400).json({ error: 'Вопрос не найден.' });
    const sameActive = session.activeQuestionId === qid;
    session.status = 'live';
    session.activeQuestionId = qid;
    session.closed = (session.closed || []).filter((id) => id !== qid);
    if (!sameActive) session.activeEndsAt = null;
    saveSession(session);
    res.json({ ok: true, sessionId: session.id });
  });

  app.post('/api/quiz/deck/close', requireAuth, (req, res) => {
    const { deck, session } = liveSessionByRequestDeck(req);
    if (!session) return res.json({ live: false, deck });
    if (session.activeQuestionId) {
      session.closed = Array.from(new Set([...(session.closed || []), session.activeQuestionId]));
    }
    session.activeQuestionId = null;
    saveSession(session);
    res.json({ ok: true });
  });

  app.post('/api/quiz/deck/reveal', requireAuth, (req, res) => {
    const { deck, session } = liveSessionByRequestDeck(req);
    if (!session) return res.json({ live: false, deck });
    const qid = String((req.body || {}).questionId || session.activeQuestionId || '');
    if (!qid || !questionMap(session)[qid]) return res.status(400).json({ error: 'Вопрос не найден.' });
    session.revealed = session.revealed || {};
    session.revealed[qid] = true;
    session.closed = Array.from(new Set([...(session.closed || []), qid]));
    if (session.activeQuestionId === qid) session.activeQuestionId = null;
    saveSession(session);
    res.json({ ok: true });
  });

  // ── Presenter pages ────────────────────────────────────────────────────────

  app.get('/quizzes', requireAuth, (req, res) => {
    const user = req.currentUser;
    const quizzes = scanQuizDecks().filter((quiz) => canManageQuiz(user, quiz));
    const sessions = listSessions();
    const notice = req.query.msg === 'started' ? '<div class="msg ok">Квиз запущен.</div>' : '';
    const cards = quizzes.map((quiz) => {
      const list = questionList(quiz);
      const live = liveSessionForDeck(quiz.deck);
      const history = sessions.filter((s) => s.deck === quiz.deck).slice(0, 5);
      const questionRows = list.map((q, i) => {
        const correct = Array.isArray(q.correct) ? q.correct.join(', ') : (q.correct == null ? '—' : String(q.correct));
        return `<tr><td>${i + 1}</td><td>${escapeHtml(q.id)}</td><td>${escapeHtml(q.text)}</td><td>${escapeHtml(q.type || 'choice')}</td><td>${escapeHtml(correct)}</td></tr>`;
      }).join('');
      const historyRows = history.map((s) => `<div class="deck">
  <div class="meta"><div class="name">${escapeHtml(formatTime(s.startedAt))} · ${s.status === 'live' ? 'идёт' : 'завершён'}</div><div class="sub">участников: ${Object.keys(s.participants || {}).length} · ${escapeHtml(s.id)}</div></div>
  <a class="btn small secondary" href="/quizzes/s/${encodeURIComponent(s.id)}">Монитор</a>
  <a class="btn small secondary" href="/quizzes/s/${encodeURIComponent(s.id)}/export.csv">CSV</a>
  <a class="btn small secondary" href="/quizzes/s/${encodeURIComponent(s.id)}/export.xlsx">XLSX</a>
</div>`).join('');
      return `<div class="card" style="margin-bottom:16px">
  <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
    <div style="flex:1;min-width:220px">
      <h2 style="margin:0 0 4px">${escapeHtml(quiz.title)}</h2>
      <div class="sub" style="margin:0">дека ${escapeHtml(quiz.deck)} · вопросов: ${list.length}${live ? ' · <span class="badge ok">идёт сейчас</span>' : ''}</div>
    </div>
    <form class="inline" method="post" action="/quizzes/${encodeURIComponent(quiz.deck)}/import"><button class="btn small secondary" type="submit">Переимпортировать вопросы</button></form>
    <form class="inline" method="post" action="/quizzes/${encodeURIComponent(quiz.deck)}/start"><button class="btn small" type="submit">${live ? 'Перезапустить квиз' : 'Запустить квиз'}</button></form>
    ${live ? `<a class="btn small" href="/quizzes/s/${encodeURIComponent(live.id)}">Монитор live</a>` : ''}
    <a class="btn small secondary" href="/quiz?deck=${encodeURIComponent(quiz.deck)}" target="_blank" rel="noopener">Страница студента</a>
  </div>
  <details style="margin-top:12px"><summary class="sub" style="cursor:pointer">Вопросы (${list.length})</summary>
    <table class="quiz-table"><thead><tr><th>№</th><th>id</th><th>Вопрос</th><th>Тип</th><th>Правильный</th></tr></thead><tbody>${questionRows}</tbody></table>
  </details>
  <details style="margin-top:10px"><summary class="sub" style="cursor:pointer">Сессии (${history.length})</summary>
    <div class="grid" style="margin-top:10px">${historyRows || '<div class="card empty">Сессий пока нет.</div>'}</div>
  </details>
</div>`;
    }).join('');
    res.set('Cache-Control', 'no-store');
    res.send(layout('Квизы', `<h1>Квизы</h1>
${notice}
<div class="card" style="margin-bottom:16px">
  <p class="sub" style="margin:0">Студенты открывают раздел <b>«Квизы» → «Страница студента»</b>, вводят st, ФИО и группу. Преподаватель запускает квиз, открывает вопросы со слайдов деки, в конце скачивает статистику в CSV или XLSX. Вопросы импортируются из markdown-деки (слайды <code>layout: quiz</code> и <code>layout: quiz-results</code>).</p>
</div>
${cards || '<div class="card empty">Квизов не найдено. Добавьте в деку слайды с <code>layout: quiz</code>.</div>'}`, user));
  });

  app.post('/quizzes/:deck/import', requireAuth, (req, res) => {
    const deck = String(req.params.deck || '');
    if (!canManageDeck(req.currentUser, deck)) return res.redirect('/?error=decknotfound');
    ensureQuiz(deck, true);
    res.redirect('/quizzes');
  });

  app.post('/quizzes/:deck/start', requireAuth, (req, res) => {
    const deck = String(req.params.deck || '');
    if (!canManageDeck(req.currentUser, deck)) return res.redirect('/?error=decknotfound');
    const session = startSession(deck, req.currentUser);
    if (!session) return res.redirect('/quizzes');
    res.redirect('/quizzes/s/' + encodeURIComponent(session.id) + '?msg=started');
  });

  app.get('/quizzes/s/:id', requireAuth, (req, res) => {
    const session = loadSession(req.params.id);
    if (!session) return res.redirect('/quizzes');
    if (!canManageSession(req.currentUser, session)) return res.redirect('/quizzes');
    enforceTimer(session);
    const user = req.currentUser;
    const payload = sessionPayload(session, true);
    const isFinished = session.status === 'finished';
    const questionOptions = payload.questions
      .map((q) => `<option value="${escapeHtml(q.id)}"${session.activeQuestionId === q.id ? ' selected' : ''}>${q.index}. ${escapeHtml(q.text.slice(0, 70))}</option>`)
      .join('');
    const questionCards = payload.questions.map((q) => {
      const parts = [];
      if (q.type === 'text') {
        for (const [text, count] of Object.entries(q.textCounts || {}).sort((a, b) => b[1] - a[1])) parts.push(`${escapeHtml(text)} — ${count}`);
      } else {
        for (const o of q.options || []) parts.push(`${escapeHtml(o.label)}: ${escapeHtml(o.text)} — ${q.optionCounts[o.label] || 0}`);
      }
      const correct = Array.isArray(q.correctValue) ? q.correctValue.join(', ') : (q.correctValue == null ? '—' : String(q.correctValue));
      const isOpen = session.activeQuestionId === q.id;
      const toggle = isOpen
        ? `<form class="inline" method="post" action="/api/quiz/session/${encodeURIComponent(session.id)}/control" data-api><input type="hidden" name="action" value="close"><button class="btn small danger" type="submit">Закрыть</button></form>`
        : `<form class="inline" method="post" action="/api/quiz/session/${encodeURIComponent(session.id)}/control" data-api><input type="hidden" name="action" value="open"><input type="hidden" name="questionId" value="${escapeHtml(q.id)}"><button class="btn small secondary" type="submit">Открыть</button></form>`;
      const resultsUrl = `/quizzes/s/${encodeURIComponent(session.id)}/question/${encodeURIComponent(q.id)}`;
      const reveal = `<form class="inline" method="post" action="/api/quiz/session/${encodeURIComponent(session.id)}/control" data-api data-results="${escapeHtml(resultsUrl)}"><input type="hidden" name="action" value="reveal"><input type="hidden" name="questionId" value="${escapeHtml(q.id)}"><button class="btn small" type="submit"${q.revealed ? ' disabled' : ''}>${q.revealed ? 'Верные выведены' : 'Вывести верные'}</button></form>`;
      return `<div class="card" style="margin-top:10px">
  <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
    <div style="flex:1;min-width:200px"><b>${q.index}. ${escapeHtml(q.text)}</b><div class="sub">${escapeHtml(q.type || 'choice')} · верно: ${escapeHtml(correct)}</div></div>
    <span class="badge ${isOpen ? 'ok' : ''}">${isOpen ? 'открыт' : 'закрыт'}</span>
    ${q.revealed ? '<span class="badge ok">верные выведены</span>' : ''}
    <span class="sub">ответили ${q.answered} · верно ${q.correct}${q.unknown ? ' · не проверено ' + q.unknown : ''}</span>
    ${isFinished ? '' : toggle}
    ${isFinished ? '' : reveal}
    <a class="btn small secondary" href="${escapeHtml(resultsUrl)}" target="_blank" rel="noopener">Диаграмма</a>
  </div>
  <div class="sub" style="margin-top:6px">${parts.join(' · ') || 'ответов пока нет'}</div>
</div>`;
    }).join('');
    const participantRows = (payload.list || []).map((p) => `<tr><td>${escapeHtml(p.st)}</td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.group)}</td><td>${p.answered}</td><td>${p.score}${p.known ? ' / ' + p.known : ''}</td></tr>`).join('');
    const topControls = isFinished
      ? `<span class="badge building" style="padding:6px 10px">Квиз завершён</span>
    <form class="inline" method="post" action="/quizzes/${encodeURIComponent(session.deck)}/start"><button class="btn small" type="submit">Перезапустить квиз</button></form>`
      : `<form class="inline" method="post" action="/api/quiz/session/${encodeURIComponent(session.id)}/control" data-api><input type="hidden" name="action" value="close"><button class="btn small secondary" type="submit">Закрыть вопрос</button></form>
    <form class="inline" method="post" action="/api/quiz/session/${encodeURIComponent(session.id)}/control" data-api><input type="hidden" name="action" value="finish"><button class="btn small danger" type="submit">Завершить квиз</button></form>`;
    const openForm = isFinished ? '' : `<form class="upload" style="margin-top:12px" method="post" action="/api/quiz/session/${encodeURIComponent(session.id)}/control" data-api>
    <input type="hidden" name="action" value="open">
    <select name="questionId" class="group-select" style="max-width:520px">${questionOptions}</select>
    <select name="duration" id="q-duration" class="group-select" title="Таймер">
      <option value="0">Без таймера</option>
      <option value="30">30 секунд</option>
      <option value="60" selected>1 минута</option>
      <option value="90">1,5 минуты</option>
      <option value="120">2 минуты</option>
      <option value="180">3 минуты</option>
      <option value="300">5 минут</option>
    </select>
    <button class="btn small" type="submit">Открыть вопрос</button>
    <a class="btn small secondary" href="/quiz?deck=${encodeURIComponent(session.deck)}" target="_blank" rel="noopener">Страница студента</a>
  </form>`;
    res.set('Cache-Control', 'no-store');
    res.send(layout('Монитор квиза', `<h1>${escapeHtml(session.title)}</h1>
<p style="margin-top:-10px"><a href="/quizzes">← К квизам</a></p>
<div class="card">
  <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
    <div style="flex:1;min-width:220px">
      <div class="sub">сессия ${escapeHtml(session.id)} · старт ${escapeHtml(formatTime(session.startedAt))}</div>
      <div style="font-size:18px;font-weight:700">Участников: <span id="q-participants">${payload.participants}</span> · статус: <span id="q-status">${session.status === 'live' ? 'идёт' : 'завершён'}</span> <span id="q-timer" class="badge ok"></span></div>
      <div class="sub" id="q-active">${session.activeQuestionId ? 'Открыт вопрос ' + escapeHtml(session.activeQuestionId) : 'Вопрос не открыт'}</div>
    </div>
    <a class="btn small secondary" href="/quizzes/s/${encodeURIComponent(session.id)}/export.csv">Скачать CSV</a>
    <a class="btn small secondary" href="/quizzes/s/${encodeURIComponent(session.id)}/export.xlsx">Скачать XLSX</a>
    ${topControls}
  </div>
  ${openForm}
</div>
<h2>Живая статистика</h2>
<div id="q-questions">${questionCards}</div>
<h2>Студенты (${payload.participants})</h2>
<div class="card" style="overflow:auto"><table class="quiz-table"><thead><tr><th>st</th><th>ФИО</th><th>Группа</th><th>Ответил</th><th>Балл</th></tr></thead><tbody id="q-students">${participantRows || '<tr><td colspan="5" class="sub">Пока никто не вошёл.</td></tr>'}</tbody></table></div>
<script>
(function () {
  var id = ${JSON.stringify(session.id)};
  document.querySelectorAll('form[data-api]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var data = {};
      new FormData(form).forEach(function (v, k) { data[k] = v; });
      if (data.action === 'finish' && !confirm('Завершить квиз? Студенты увидят итоги.')) return;
      if (data.action === 'open' && !data.duration) {
        var dur = document.getElementById('q-duration');
        if (dur) data.duration = dur.value;
      }
      var results = form.getAttribute('data-results');
      var win = null;
      if (results && data.action === 'reveal') {
        win = window.open('about:blank', '_blank');
      }
      var endpoint = form.getAttribute('action');
      fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
        .then(function () {
          if (results) {
            if (win) {
              win.location = results;
              setTimeout(function () { location.reload(); }, 700);
            } else {
              location.href = results;
            }
            return;
          }
          setTimeout(function () { location.reload(); }, 200);
        })
        .catch(function () {
          if (win) try { win.close(); } catch (e) {}
          form.submit();
        });
    });
  });
  var lastActive = ${JSON.stringify(session.activeQuestionId || null)};
  var endsAt = ${JSON.stringify(session.activeEndsAt || null)};
  function tickTimer() {
    var el = document.getElementById('q-timer');
    if (!el) return;
    if (!endsAt) { el.textContent = ''; return; }
    var ms = Date.parse(endsAt) - Date.now();
    if (ms <= 0) { el.textContent = 'время вышло'; return; }
    var s = Math.round(ms / 1000);
    el.textContent = '⏱ ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  tickTimer();
  setInterval(tickTimer, 1000);
  setInterval(function () {
    fetch('/api/quiz/session/' + encodeURIComponent(id), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        if (!s) return;
        var el = document.getElementById('q-participants');
        if (el) el.textContent = s.participants;
        endsAt = s.activeEndsAt || null;
        if ((s.activeQuestionId || null) !== lastActive) location.reload();
      })
      .catch(function () {});
  }, 3000);
})();
</script>`, user));
  });

  app.get('/quizzes/s/:id/question/:qid', requireAuth, (req, res) => {
    const session = loadSession(req.params.id);
    if (!session) return res.redirect('/quizzes');
    if (!canManageSession(req.currentUser, session)) return res.redirect('/quizzes');
    enforceTimer(session);
    const qid = String(req.params.qid || '');
    const list = questionList(session);
    const q = questionMap(session)[qid];
    if (!q) return res.redirect('/quizzes/s/' + encodeURIComponent(session.id));
    const index = list.findIndex((item) => item.id === qid);
    const correctText = Array.isArray(q.correct) ? q.correct.join(', ') : (q.correct == null ? '' : String(q.correct));
    const config = JSON.stringify({ sessionId: session.id, qid, type: q.type, options: q.options });
    res.set('Cache-Control', 'no-store');
    res.send(`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(q.text)} — результаты</title>
<style>
  :root { --terracotta:#9f2d20; --graphite:#181818; --paper:#fbf9f7; --muted:#5f6064; --line:#e8e9eb; --ok:#2f6b5b; --okbg:#e3f2ed; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--paper); color:var(--graphite); font-family:'Open Sans','Segoe UI',system-ui,sans-serif; }
  header { display:flex; align-items:center; gap:14px; padding:12px 22px; background:#181818; color:#fff; }
  header .brand { font-weight:800; }
  header .brand span { color:#93cfbd; }
  header .spacer { flex:1; }
  header a { color:#e8dedb; font-size:13px; }
  main { max-width:1100px; margin:0 auto; padding:22px 22px 60px; }
  .kicker { color:var(--terracotta); font-size:0.72rem; font-weight:800; letter-spacing:0.14em; text-transform:uppercase; }
  h1 { font-size:clamp(1.5rem,2.6vw,2.4rem); line-height:1.15; margin:6px 0 14px; }
  .summary { display:flex; flex-wrap:wrap; gap:10px 24px; align-items:baseline; margin-bottom:18px; color:var(--muted); font-size:1rem; }
  .summary b { color:var(--graphite); font-size:1.25rem; }
  .timer { padding:2px 10px; border-radius:999px; background:#f3e4e0; color:var(--terracotta); font-weight:700; }
  .chart { display:grid; gap:12px; }
  .row { padding:10px 14px; border:1px solid var(--line); border-radius:12px; background:#fff; }
  .row.correct { border-color:#93cfbd; background:#f2faf7; }
  .rowtop { display:flex; align-items:center; gap:12px; margin-bottom:8px; font-size:1.15rem; }
  .letter { display:grid; place-items:center; width:1.8rem; height:1.8rem; flex:0 0 1.8rem; border-radius:50%; background:#f3e4e0; color:var(--terracotta); font-size:0.85rem; font-weight:800; }
  .text { flex:1; min-width:0; }
  .num { color:var(--muted); font-size:1rem; white-space:nowrap; }
  .track { height:1rem; border-radius:999px; background:#eef1f4; overflow:hidden; }
  .fill { height:100%; border-radius:inherit; background:#a8adb4; transition:width .4s ease; }
  .row.correct .fill { background:#93cfbd; }
  .correct-line { margin-top:18px; color:var(--ok); font-size:1.05rem; }
  .empty { color:var(--muted); padding:30px 0; text-align:center; }
</style>
</head>
<body>
<header>
  <div class="brand">slidev<span>.portal</span></div>
  <div class="spacer"></div>
  <a href="/quizzes/s/${encodeURIComponent(session.id)}">← Монитор</a>
</header>
<main>
  <div class="kicker">Вопрос ${index + 1} из ${list.length} · ${escapeHtml(session.title)}</div>
  <h1>${escapeHtml(q.text)}</h1>
  <div class="summary">
    <span>Ответили: <b id="answered">0</b></span>
    <span>Участников: <b id="participants">0</b></span>
    <span>Верно: <b id="correct">0</b></span>
    <span id="timer" class="timer"></span>
  </div>
  <div id="chart" class="chart"><div class="empty">Загрузка…</div></div>
  <div class="correct-line">Правильный ответ: <b>${escapeHtml(correctText || '—')}</b></div>
</main>
<script>
(function () {
  var Q = ${config};
  var endsAt = ${JSON.stringify(session.activeEndsAt || null)};
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function pct(n, d) { return d ? Math.round((n / d) * 100) : 0; }
  function isCorrectLabel(label, value) {
    if (Array.isArray(value)) return value.map(String).indexOf(String(label)) !== -1;
    return value != null && String(value) === String(label);
  }
  function norm(v) { return String(v == null ? '' : v).trim().toLowerCase().replace(/\\s+/g, ''); }
  function render(s) {
    var q = (s.questions || []).filter(function (x) { return x.id === Q.qid; })[0];
    if (!q) return;
    document.getElementById('answered').textContent = q.answered;
    document.getElementById('participants').textContent = s.participants;
    document.getElementById('correct').textContent = q.correct;
    endsAt = s.activeEndsAt || null;
    var chart = document.getElementById('chart');
    if (q.type === 'text') {
      var entries = Object.keys(q.textCounts || {}).map(function (k) { return { text: k, count: q.textCounts[k] }; }).sort(function (a, b) { return b.count - a.count; });
      if (!entries.length) { chart.innerHTML = '<div class="empty">Ответов пока нет</div>'; return; }
      chart.innerHTML = entries.slice(0, 20).map(function (e) {
        var ok = norm(e.text) === norm(q.correctValue);
        return '<div class="row' + (ok ? ' correct' : '') + '"><div class="rowtop"><span class="text">' + esc(e.text) + '</span><span class="num">' + e.count + ' · ' + pct(e.count, q.answered) + '%</span></div><div class="track"><div class="fill" style="width:' + pct(e.count, q.answered) + '%"></div></div></div>';
      }).join('');
      return;
    }
    chart.innerHTML = (Q.options || []).map(function (o) {
      var count = q.optionCounts[o.label] || 0;
      var ok = isCorrectLabel(o.label, q.correctValue);
      return '<div class="row' + (ok ? ' correct' : '') + '"><div class="rowtop"><span class="letter">' + esc(o.label) + '</span><span class="text">' + esc(o.text) + '</span><span class="num">' + count + ' · ' + pct(count, q.answered) + '%</span></div><div class="track"><div class="fill" style="width:' + pct(count, q.answered) + '%"></div></div></div>';
    }).join('');
  }
  function poll() {
    fetch('/api/quiz/session/' + encodeURIComponent(Q.sessionId), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) { if (s) render(s); })
      .catch(function () {});
  }
  function tick() {
    var el = document.getElementById('timer');
    if (!el) return;
    if (!endsAt) { el.textContent = ''; return; }
    var ms = Date.parse(endsAt) - Date.now();
    if (ms <= 0) { el.textContent = 'время вышло'; return; }
    var s = Math.round(ms / 1000);
    el.textContent = '⏱ ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  poll();
  setInterval(poll, 2000);
  setInterval(tick, 1000);
  tick();
})();
</script>
</body>
</html>`);
  });

  function sendExport(req, res, format) {
    const session = loadSession(req.params.id);
    if (!session) return res.redirect('/quizzes');
    if (!canManageSession(req.currentUser, session)) return res.redirect('/quizzes');
    const data = buildExport(session);
    const base = (session.title || session.deck || 'quiz').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'quiz';
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(base + '.csv') + '"');
      return res.send(toCsv(data.csvRows));
    }
    const buffer = buildXlsx(data.sheets);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(base + '.xlsx') + '"');
    res.send(buffer);
  }

  app.get('/quizzes/s/:id/export.csv', requireAuth, (req, res) => sendExport(req, res, 'csv'));
  app.get('/quizzes/s/:id/export.xlsx', requireAuth, (req, res) => sendExport(req, res, 'xlsx'));

  // ── Styles for quiz pages (injected once per page) ─────────────────────────
  // The admin pages use the shared portal layout; only the table needs a rule.
  // Kept minimal to avoid touching the global stylesheet.
  void currentUser;
  void latestSessionForDeck;
};
