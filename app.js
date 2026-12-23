(() => {
  'use strict';

  const STORAGE_KEY = 'patente_b_state_v1';
  const SYNC_CFG_KEY = 'patente_b_sync_cfg_v1';
  const THEME_KEY = 'patente_b_theme';
  const HIGHLIGHT_GENERAL_KEY = 'patente_b_highlight_general';
  const CIRCLES_KEY = 'patente_b_circles_v1';
  const GIST_FILENAME = 'patente-b-data.json';

  // App data loaded from data/questions.json and data/dictionary.json
  let chapters = [];
  let questions = []; // [id, chapterNum, imgId, answer(1|0), text]
  let questionById = new Map();
  let chapterMap = new Map();
  let generalCategories = [];
  let generalTerms = [];
  let generalMap = new Map(); // normalizedKey -> { term, translation, note, cat }
  let generalCatMap = new Map(); // catId -> title

  // Persistent user state
  let state = {
    dictionary: {}, // normalizedKey -> { term, translation, note, updatedAt }
    mistakes: [],   // array of question IDs
    answered: {},   // id -> 1 (correct) | 0 (wrong)
    examsPassed: 0,
    updatedAt: 0
  };

  // Sync config (local only, never uploaded)
  let syncCfg = {
    token: '',
    gistId: ''
  };

  // Active quiz session
  let session = null;
  let timerInterval = null;
  let syncDebounceTimer = null;
  let activePopoverKey = null;
  let activePopoverSource = 'personal';
  let pendingSelectionText = '';
  let editingOldKey = null;
  let dictTab = 'personal'; // 'personal' | 'general'
  let dictCategory = 'all';
  let highlightGeneral = false;

  // Persistent study circles (loops of non-overlapping words)
  let circles = []; // [{ id, name, keys: string[] }]
  let replaceTarget = null; // { circleId, oldKey }

  // Flashcards session state
  let fc = {
    source: 'personal', // 'personal' | 'general' | 'all' | 'circle'
    activeCircleId: null,
    category: 'all',
    direction: 'it-uk', // 'it-uk' | 'uk-it'
    queue: [],          // remaining cards
    total: 0,
    learned: 0,
    retries: 0,
    flipped: false
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  // ---------- Storage & State ----------
  function loadLocalState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state = {
          dictionary: parsed.dictionary || {},
          mistakes: Array.isArray(parsed.mistakes) ? parsed.mistakes : [],
          answered: parsed.answered || {},
          examsPassed: Number(parsed.examsPassed) || 0,
          updatedAt: Number(parsed.updatedAt) || 0
        };
      }
    } catch (_) {}

    try {
      const cfgRaw = localStorage.getItem(SYNC_CFG_KEY);
      if (cfgRaw) {
        const parsed = JSON.parse(cfgRaw);
        syncCfg.token = parsed.token || '';
        syncCfg.gistId = parsed.gistId || '';
      }
    } catch (_) {}

    try {
      highlightGeneral = localStorage.getItem(HIGHLIGHT_GENERAL_KEY) === '1';
    } catch (_) {}

    try {
      const cRaw = localStorage.getItem(CIRCLES_KEY);
      if (cRaw) {
        const parsed = JSON.parse(cRaw);
        if (Array.isArray(parsed)) circles = parsed.filter((c) => c && c.id && Array.isArray(c.keys));
      }
    } catch (_) {}
  }

  function saveCircles() {
    try {
      localStorage.setItem(CIRCLES_KEY, JSON.stringify(circles));
    } catch (_) {}
  }

  function saveLocalState(triggerSync = true) {
    state.updatedAt = Date.now();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
    updateBadges();
    if (triggerSync && syncCfg.token) {
      scheduleSync();
    }
  }

  function saveSyncCfg() {
    try {
      localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(syncCfg));
    } catch (_) {}
  }

  // ---------- Theme ----------
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (prefersDark ? 'dark' : 'light');
    applyTheme(theme);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    $('themeIcon').textContent = theme === 'dark' ? '☀️' : '🌙';
    localStorage.setItem(THEME_KEY, theme);
  }

  // ---------- Toast ----------
  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // ---------- Dictionary Helpers ----------
  function normalizeKey(str) {
    return str.trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Render Italian question text with bold `"` at the end of saved words/phrases (NO underline)
  function renderTextWithDictionary(text) {
    const personalKeys = Object.keys(state.dictionary);
    const useGeneral = highlightGeneral && generalMap.size > 0;
    const keySet = new Set(personalKeys);
    if (useGeneral) {
      for (const k of generalMap.keys()) keySet.add(k);
    }
    const keys = Array.from(keySet);
    if (!keys.length) return escapeHtml(text);

    // Match longest phrases first
    const sorted = keys.sort((a, b) => b.length - a.length);
    const pattern = sorted.map((k) => escapeRegex(k).replace(/\s+/g, '\\s+')).join('|');

    let regex;
    try {
      regex = new RegExp(`(?<![\\p{L}\\p{N}])(${pattern})(?![\\p{L}\\p{N}])`, 'giu');
    } catch (_) {
      // Fallback for very old browsers without lookbehind
      regex = new RegExp(`(${pattern})`, 'gi');
    }

    let result = '';
    let lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const matchedStr = match[0];
      const idx = match.index;
      if (idx > lastIndex) {
        result += escapeHtml(text.slice(lastIndex, idx));
      }
      const key = normalizeKey(matchedStr);
      const isPersonal = Boolean(state.dictionary[key]);
      const cls = isPersonal ? 'dict-term' : 'dict-term general';
      const markCls = isPersonal ? 'dict-mark' : 'dict-mark general';
      const src = isPersonal ? 'personal' : 'general';
      result += `<span class="${cls}" data-key="${escapeHtml(key)}" data-src="${src}">${escapeHtml(matchedStr)}<strong class="${markCls}" aria-label="Показати переклад">"</strong></span>`;
      lastIndex = idx + matchedStr.length;
    }
    if (lastIndex < text.length) {
      result += escapeHtml(text.slice(lastIndex));
    }
    return result;
  }

  function refreshVisibleQuestionTexts() {
    if (!$('viewQuiz').classList.contains('hidden') && session) {
      const q = session.items[session.index];
      if (q) {
        $('quizQuestionText').innerHTML = renderTextWithDictionary(q[4]);
      }
    }
    if (!$('viewResults').classList.contains('hidden') && session) {
      renderResultsList();
    }
    if (!$('viewDictionary').classList.contains('hidden')) {
      renderDictionaryList();
    }
  }

  // ---------- Views & Navigation ----------
  function showView(viewName) {
    closePopover();
    hideSelectionBtn();
    ['viewLoading', 'viewHome', 'viewQuiz', 'viewResults', 'viewDictionary', 'viewFlashcards', 'viewSettings'].forEach((id) => {
      $(id).classList.add('hidden');
    });

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    if (viewName !== 'quiz') {
      stopTimer();
    }

    if (viewName === 'home') {
      $('viewHome').classList.remove('hidden');
      renderHome();
    } else if (viewName === 'quiz') {
      $('viewQuiz').classList.remove('hidden');
    } else if (viewName === 'results') {
      $('viewResults').classList.remove('hidden');
    } else if (viewName === 'dictionary') {
      $('viewDictionary').classList.remove('hidden');
      renderDictionaryList();
    } else if (viewName === 'flashcards') {
      $('viewFlashcards').classList.remove('hidden');
      openFlashcardsView();
    } else if (viewName === 'settings') {
      $('viewSettings').classList.remove('hidden');
      renderSettings();
    }
  }

  function updateBadges() {
    const dictCount = Object.keys(state.dictionary).length;
    const genCount = generalTerms.length;
    $('navDictCount').textContent = dictCount;
    $('statDict').textContent = dictCount;
    $('homeMistakesCount').textContent = `${state.mistakes.length} помилок`;
    if ($('tabPersonalCount')) $('tabPersonalCount').textContent = dictCount;
    if ($('tabGeneralCount')) $('tabGeneralCount').textContent = genCount;
    if ($('fcPersonalCount')) $('fcPersonalCount').textContent = dictCount;
    if ($('fcGeneralCount')) $('fcGeneralCount').textContent = genCount;
    if ($('fcAllCount')) $('fcAllCount').textContent = getAllUniqueCardsCount();
  }

  // ---------- Home View ----------
  function renderHome() {
    updateBadges();
    const answeredIds = Object.keys(state.answered);
    const totalAns = answeredIds.length;
    const correctAns = answeredIds.filter((id) => state.answered[id] === 1).length;
    $('statAnswered').textContent = totalAns;
    $('statAccuracy').textContent = totalAns ? `${Math.round((correctAns / totalAns) * 100)}%` : '—';
    $('statExams').textContent = state.examsPassed;

    const grid = $('chaptersGrid');
    const frag = document.createDocumentFragment();

    // Precompute counts per chapter
    const counts = new Map();
    const doneCounts = new Map();
    for (const q of questions) {
      const ch = q[1];
      counts.set(ch, (counts.get(ch) || 0) + 1);
      if (state.answered[q[0]] !== undefined) {
        doneCounts.set(ch, (doneCounts.get(ch) || 0) + 1);
      }
    }

    for (const ch of chapters) {
      const total = counts.get(ch.n) || 0;
      const done = doneCounts.get(ch.n) || 0;
      const pct = total ? Math.round((done / total) * 100) : 0;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chapter-card';
      btn.innerHTML = `
        <div class="chapter-card-top">
          <span class="chapter-num">${ch.n}</span>
          <span class="chapter-name" lang="it">${escapeHtml(ch.it)}</span>
        </div>
        <div class="chapter-meta">
          <span>${done} / ${total}</span>
          <span>${pct}%</span>
        </div>
        <div class="mini-bar"><div class="mini-bar-fill" style="width:${pct}%"></div></div>
      `;
      btn.addEventListener('click', () => startChapterQuiz(ch.n));
      frag.appendChild(btn);
    }

    grid.innerHTML = '';
    grid.appendChild(frag);
  }

  // ---------- Quiz Generation ----------
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function startExam() {
    // Pick 30 questions spread across chapters (proportional/balanced)
    const byChap = new Map();
    for (const q of questions) {
      if (!byChap.has(q[1])) byChap.set(q[1], []);
      byChap.get(q[1]).push(q);
    }

    const picked = [];
    const usedIds = new Set();
    const chapNums = shuffle(chapters.map((c) => c.n));

    // At least 1 from each of 25 chapters
    for (const cn of chapNums) {
      const pool = byChap.get(cn) || [];
      if (pool.length) {
        const q = pool[Math.floor(Math.random() * pool.length)];
        picked.push(q);
        usedIds.add(q[0]);
      }
    }

    // Remaining 5 from random questions
    const shuffledAll = shuffle(questions);
    for (const q of shuffledAll) {
      if (picked.length >= 30) break;
      if (!usedIds.has(q[0])) {
        picked.push(q);
        usedIds.add(q[0]);
      }
    }

    startSession({
      mode: 'exam',
      title: 'Симуляція іспиту',
      items: shuffle(picked),
      durationSec: 20 * 60
    });
  }

  function startQuickQuiz() {
    startSession({
      mode: 'practice',
      title: 'Швидкий квіз (20)',
      items: shuffle(questions).slice(0, 20)
    });
  }

  function startMistakesQuiz() {
    const items = state.mistakes
      .map((id) => questionById.get(id))
      .filter(Boolean);

    if (!items.length) {
      showToast('У тебе немає збережених помилок!');
      return;
    }

    startSession({
      mode: 'mistakes',
      title: 'Робота над помилками',
      items: shuffle(items)
    });
  }

  function startChapterQuiz(chapterNum) {
    let items = questions.filter((q) => q[1] === chapterNum);
    if ($('chkShuffleChapter').checked) {
      items = shuffle(items);
    }
    const ch = chapterMap.get(chapterNum);
    startSession({
      mode: 'chapter',
      chapterNum,
      title: `${chapterNum}. ${ch ? ch.it : ''}`,
      items
    });
  }

  function startSession(cfg) {
    session = {
      ...cfg,
      index: 0,
      answers: new Array(cfg.items.length).fill(null), // 1 (Vero) | 0 (Falso) | null
      remainingSec: cfg.durationSec || 0,
      finished: false
    };

    $('quizModeTitle').textContent = session.title;
    $('btnFinishExam').classList.toggle('hidden', session.mode !== 'exam');
    $('examGrid').classList.toggle('hidden', session.mode !== 'exam');
    $('quizTimer').classList.toggle('hidden', session.mode !== 'exam');

    if (session.mode === 'exam') {
      startTimer();
    }

    showView('quiz');
    renderQuestion();
  }

  function startTimer() {
    stopTimer();
    updateTimerDisplay();
    timerInterval = setInterval(() => {
      if (!session || session.finished) return stopTimer();
      session.remainingSec--;
      updateTimerDisplay();
      if (session.remainingSec <= 0) {
        stopTimer();
        finishQuiz();
      }
    }, 1000);
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function updateTimerDisplay() {
    const sec = Math.max(0, session.remainingSec);
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    const el = $('quizTimer');
    el.textContent = `${m}:${s}`;
    el.classList.toggle('low', sec <= 120);
  }

  function renderQuestion() {
    closePopover();
    hideSelectionBtn();
    const q = session.items[session.index];
    const total = session.items.length;

    $('quizProgressText').textContent = `${session.index + 1} / ${total}`;
    $('quizProgressFill').style.width = `${((session.index + 1) / total) * 100}%`;

    const ch = chapterMap.get(q[1]);
    $('quizChapterName').textContent = ch ? `${ch.n}. ${ch.it}` : `Тема ${q[1]}`;
    $('quizQuestionId').textContent = `#${q[0]}`;

    const imgWrap = $('quizImageWrap');
    const imgEl = $('quizImage');
    if (q[2]) {
      imgEl.src = `img_sign/${q[2]}.png`;
      imgWrap.classList.remove('hidden');
    } else {
      imgEl.removeAttribute('src');
      imgWrap.classList.add('hidden');
    }

    $('quizQuestionText').innerHTML = renderTextWithDictionary(q[4]);

    const userAns = session.answers[session.index];
    const btnVero = $('btnVero');
    const btnFalso = $('btnFalso');
    const feedback = $('quizFeedback');

    btnVero.className = 'ans-btn vero';
    btnFalso.className = 'ans-btn falso';
    btnVero.disabled = false;
    btnFalso.disabled = false;
    feedback.classList.add('hidden');

    if (userAns !== null) {
      if (session.mode === 'exam') {
        if (userAns === 1) btnVero.classList.add('selected');
        else btnFalso.classList.add('selected');
      } else {
        const correct = q[3];
        btnVero.disabled = true;
        btnFalso.disabled = true;
        if (userAns === correct) {
          (userAns === 1 ? btnVero : btnFalso).classList.add('correct');
          feedback.textContent = 'Правильно!';
          feedback.className = 'feedback-banner ok';
        } else {
          (userAns === 1 ? btnVero : btnFalso).classList.add('wrong');
          (correct === 1 ? btnVero : btnFalso).classList.add('correct');
          feedback.textContent = `Неправильно. Правильна відповідь: ${correct === 1 ? 'VERO' : 'FALSO'}`;
          feedback.className = 'feedback-banner bad';
        }
      }
    }

    $('btnPrevQ').disabled = session.index === 0;
    const isLast = session.index === total - 1;
    $('btnNextQ').textContent = isLast && session.mode !== 'exam' ? 'Підсумок →' : 'Далі →';
    $('btnNextQ').disabled = isLast && session.mode === 'exam';

    if (session.mode === 'exam') {
      renderExamGrid();
    }
  }

  function renderExamGrid() {
    const grid = $('examGrid');
    const frag = document.createDocumentFragment();
    session.items.forEach((_, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'exam-dot';
      if (idx === session.index) btn.classList.add('current');
      else if (session.answers[idx] !== null) btn.classList.add('answered');
      btn.textContent = idx + 1;
      btn.addEventListener('click', () => {
        session.index = idx;
        renderQuestion();
      });
      frag.appendChild(btn);
    });
    grid.innerHTML = '';
    grid.appendChild(frag);
  }

  function submitAnswer(val) {
    if (!session || session.finished) return;
    if (session.mode !== 'exam' && session.answers[session.index] !== null) return;

    const q = session.items[session.index];
    session.answers[session.index] = val;

    if (session.mode !== 'exam') {
      recordAnswer(q[0], val === q[3]);
      saveLocalState(true);
      renderQuestion();
    } else {
      renderQuestion();
      // Auto-advance to next unanswered in exam mode? Move to next if not last
      if (session.index < session.items.length - 1) {
        setTimeout(() => {
          if (session && !session.finished && session.mode === 'exam') {
            session.index++;
            renderQuestion();
          }
        }, 180);
      }
    }
  }

  function recordAnswer(qId, isCorrect) {
    state.answered[qId] = isCorrect ? 1 : 0;
    const idx = state.mistakes.indexOf(qId);
    if (!isCorrect && idx === -1) {
      state.mistakes.push(qId);
    } else if (isCorrect && idx !== -1) {
      state.mistakes.splice(idx, 1);
    }
  }

  function finishQuiz() {
    if (!session) return;
    stopTimer();
    session.finished = true;

    let errors = 0;
    let correct = 0;

    session.items.forEach((q, idx) => {
      const ans = session.answers[idx];
      const isOk = ans === q[3];
      if (isOk) correct++;
      else errors++;
      if (session.mode === 'exam') {
        recordAnswer(q[0], isOk);
      }
    });

    const isExam = session.mode === 'exam';
    const passed = isExam ? errors <= 3 : errors === 0;
    if (isExam && passed) {
      state.examsPassed++;
    }
    saveLocalState(true);

    const badge = $('resultsBadge');
    const title = $('resultsTitle');
    const sub = $('resultsSubtitle');

    if (isExam) {
      badge.textContent = passed ? 'PROMOSSO' : 'BOCCIATO';
      badge.className = `results-badge ${passed ? 'pass' : 'fail'}`;
      title.textContent = passed ? 'Іспит здано!' : 'Іспит не здано';
      sub.textContent = `Правильних відповідей: ${correct} із ${session.items.length} · Помилок: ${errors} (дозволено до 3)`;
    } else {
      badge.textContent = `${correct} / ${session.items.length}`;
      badge.className = `results-badge ${errors <= 3 ? 'pass' : 'fail'}`;
      title.textContent = 'Тренування завершено';
      sub.textContent = `Помилок: ${errors}. Усі помилкові питання додані в розділ «Робота над помилками».`;
    }

    $('chkOnlyErrors').checked = errors > 0;
    renderResultsList();
    showView('results');
  }

  function renderResultsList() {
    const onlyErrors = $('chkOnlyErrors').checked;
    const list = $('resultsList');
    const frag = document.createDocumentFragment();
    let shown = 0;

    session.items.forEach((q, idx) => {
      const ans = session.answers[idx];
      const isOk = ans === q[3];
      if (onlyErrors && isOk) return;
      shown++;

      const row = document.createElement('div');
      row.className = `result-row ${isOk ? 'ok' : 'bad'}`;

      const ansLabel = ans === null ? 'Немає відповіді' : ans === 1 ? 'VERO' : 'FALSO';
      const corrLabel = q[3] === 1 ? 'VERO' : 'FALSO';

      row.innerHTML = `
        ${q[2] ? `<img class="result-thumb" src="img_sign/${q[2]}.png" alt="Знак" loading="lazy" />` : ''}
        <div class="result-body">
          <div class="result-q" lang="it">${renderTextWithDictionary(q[4])}</div>
          <div class="result-meta">
            <span>Твоя відповідь: <strong>${ansLabel}</strong></span>
            <span>Правильно: <strong>${corrLabel}</strong></span>
          </div>
        </div>
      `;
      frag.appendChild(row);
    });

    list.innerHTML = '';
    if (!shown) {
      list.innerHTML = '<div class="card center-box"><p class="muted">Жодної помилки — чудова робота!</p></div>';
    } else {
      list.appendChild(frag);
    }
  }

  // ---------- Text Selection & Dictionary Popover/Modal ----------
  function handleTextSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      hideSelectionBtn();
      return;
    }

    const text = sel.toString().trim().replace(/\s+/g, ' ');
    if (!text || text.length > 80) {
      hideSelectionBtn();
      return;
    }

    // Only trigger inside question text elements
    const anchorEl = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    if (!anchorEl || !anchorEl.closest('.quiz-question, .result-q')) {
      hideSelectionBtn();
      return;
    }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      hideSelectionBtn();
      return;
    }

    pendingSelectionText = text;
    const btn = $('selectionBtn');
    const left = Math.min(Math.max(rect.left + rect.width / 2, 70), window.innerWidth - 70);
    const top = Math.max(rect.top - 8, 44);
    btn.style.left = `${left}px`;
    btn.style.top = `${top}px`;

    const existing = state.dictionary[normalizeKey(text)];
    btn.textContent = existing ? '✎ Змінити переклад' : '+ Переклад';
    btn.classList.remove('hidden');
  }

  function hideSelectionBtn() {
    $('selectionBtn').classList.add('hidden');
  }

  function openPopoverForTerm(key, targetEl, preferredSrc = null) {
    const personalEntry = state.dictionary[key];
    const generalEntry = generalMap.get(key);
    const usePersonal = preferredSrc === 'general' ? false : Boolean(personalEntry);
    const entry = usePersonal ? personalEntry : generalEntry;
    if (!entry) return;

    activePopoverKey = key;
    activePopoverSource = usePersonal ? 'personal' : 'general';
    $('popTerm').textContent = entry.term;
    $('popTranslation').textContent = entry.translation;

    const srcBadge = $('popSource');
    if (usePersonal) {
      srcBadge.textContent = 'Персональний';
      srcBadge.className = 'dict-source-badge';
      $('popPersonalActions').classList.remove('hidden');
      $('popGeneralActions').classList.add('hidden');
    } else {
      const catTitle = generalCatMap.get(entry.cat) || 'Загальний';
      srcBadge.textContent = catTitle;
      srcBadge.className = 'dict-source-badge general';
      $('popPersonalActions').classList.add('hidden');
      $('popGeneralActions').classList.remove('hidden');
    }

    const noteEl = $('popNote');
    if (entry.note) {
      noteEl.textContent = entry.note;
      noteEl.classList.remove('hidden');
    } else {
      noteEl.classList.add('hidden');
    }

    const pop = $('termPopover');
    pop.classList.remove('hidden');

    const rect = targetEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - popRect.width / 2;
    left = Math.min(Math.max(left, 12), window.innerWidth - popRect.width - 12);

    let top = rect.bottom + 8;
    if (top + popRect.height > window.innerHeight - 12) {
      top = Math.max(12, rect.top - popRect.height - 8);
    }

    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function promoteGeneralTerm(key) {
    const entry = generalMap.get(key);
    if (!entry) return;
    if (state.dictionary[key]) {
      showToast(`Вже у персональному: ${entry.term}`);
      return;
    }
    state.dictionary[key] = {
      term: entry.term,
      translation: entry.translation,
      note: entry.note || '',
      updatedAt: Date.now()
    };
    saveLocalState(true);
    closePopover();
    refreshVisibleQuestionTexts();
    showToast(`Додано в персональний: ${entry.term}`);
  }

  function closePopover() {
    activePopoverKey = null;
    $('termPopover').classList.add('hidden');
  }

  function openWordModal(term = '', editKey = null) {
    closePopover();
    hideSelectionBtn();
    editingOldKey = editKey;

    const existing = editKey ? state.dictionary[editKey] : state.dictionary[normalizeKey(term)];
    if (existing && !editKey) {
      editingOldKey = normalizeKey(term);
    }

    $('wordModalTitle').textContent = existing ? 'Редагувати переклад' : 'Додати переклад';
    $('inpWordIt').value = existing ? existing.term : term;
    $('inpWordUk').value = existing ? existing.translation : '';
    $('inpWordNote').value = existing ? (existing.note || '') : '';

    $('wordModalBackdrop').classList.remove('hidden');
    setTimeout(() => {
      if ($('inpWordIt').value) $('inpWordUk').focus();
      else $('inpWordIt').focus();
    }, 30);
  }

  function closeWordModal() {
    $('wordModalBackdrop').classList.add('hidden');
    editingOldKey = null;
  }

  function saveWordFromForm(e) {
    e.preventDefault();
    const term = $('inpWordIt').value.trim().replace(/\s+/g, ' ');
    const translation = $('inpWordUk').value.trim();
    const note = $('inpWordNote').value.trim();
    if (!term || !translation) return;

    const newKey = normalizeKey(term);
    if (editingOldKey && editingOldKey !== newKey) {
      delete state.dictionary[editingOldKey];
    }

    state.dictionary[newKey] = {
      term,
      translation,
      note,
      updatedAt: Date.now()
    };

    saveLocalState(true);
    closeWordModal();
    refreshVisibleQuestionTexts();
    showToast(`Збережено: ${term}`);
  }

  function deleteTerm(key) {
    if (!state.dictionary[key]) return;
    const term = state.dictionary[key].term;
    delete state.dictionary[key];
    saveLocalState(true);
    closePopover();
    refreshVisibleQuestionTexts();
    showToast(`Видалено: ${term}`);
  }

  // ---------- Dictionary View ----------
  function renderDictCategories() {
    const wrap = $('dictCategories');
    if (dictTab !== 'general' || !generalCategories.length) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    const frag = document.createDocumentFragment();

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `cat-chip${dictCategory === 'all' ? ' active' : ''}`;
    allBtn.dataset.cat = 'all';
    allBtn.textContent = `Усі (${generalTerms.length})`;
    frag.appendChild(allBtn);

    for (const cat of generalCategories) {
      const count = generalTerms.filter((t) => t.cat === cat.id).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cat-chip${dictCategory === cat.id ? ' active' : ''}`;
      btn.dataset.cat = cat.id;
      btn.textContent = `${cat.title} (${count})`;
      frag.appendChild(btn);
    }

    wrap.innerHTML = '';
    wrap.appendChild(frag);
  }

  function renderDictionaryList() {
    document.querySelectorAll('.dict-tab').forEach((btn) => {
      const active = btn.dataset.dictTab === dictTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    const isGeneral = dictTab === 'general';
    $('wrapHighlightGeneral').classList.toggle('hidden', !isGeneral);
    $('chkHighlightGeneral').checked = highlightGeneral;
    $('dictSubtitle').innerHTML = isGeneral
      ? 'Обов’язкові базові терміни для розуміння <em>quiz ministeriali</em>. Можеш додати будь-який у свій персональний словник.'
      : 'Персональні слова, які ти виділив або додав сам. Вони позначаються жирним <strong>"</strong> у кожному питанні.';

    renderDictCategories();

    const query = $('dictSearch').value.trim().toLowerCase();
    const list = $('dictList');

    if (isGeneral) {
      const entries = generalTerms.filter((item) => {
        if (dictCategory !== 'all' && item.cat !== dictCategory) return false;
        if (!query) return true;
        return (
          item.term.toLowerCase().includes(query) ||
          item.translation.toLowerCase().includes(query) ||
          (item.note && item.note.toLowerCase().includes(query))
        );
      });

      if (!entries.length) {
        list.innerHTML = `<div class="card center-box"><p class="muted">${
          query ? 'Нічого не знайдено.' : 'Загальний словник порожній.'
        }</p></div>`;
        return;
      }

      const frag = document.createDocumentFragment();
      for (const entry of entries) {
        const key = normalizeKey(entry.term);
        const inPersonal = Boolean(state.dictionary[key]);
        const catTitle = generalCatMap.get(entry.cat) || '';
        const row = document.createElement('div');
        row.className = 'dict-item';
        row.innerHTML = `
          <div class="dict-item-main">
            <div class="dict-item-meta">
              <div class="dict-item-it" lang="it">${escapeHtml(entry.term)}</div>
              ${catTitle ? `<span class="dict-item-cat">${escapeHtml(catTitle)}</span>` : ''}
            </div>
            <div class="dict-item-uk">${escapeHtml(entry.translation)}</div>
            ${entry.note ? `<div class="dict-item-note">${escapeHtml(entry.note)}</div>` : ''}
          </div>
          <div class="dict-item-actions">
            ${
              inPersonal
                ? `<button class="btn added small" data-edit="${escapeHtml(key)}" type="button" title="Редагувати у персональному">✓ У моєму</button>`
                : `<button class="btn ghost small" data-promote="${escapeHtml(key)}" type="button">+ У мій</button>`
            }
          </div>
        `;
        frag.appendChild(row);
      }

      list.innerHTML = '';
      list.appendChild(frag);
      return;
    }

    const entries = Object.entries(state.dictionary)
      .filter(([key, val]) => {
        if (!query) return true;
        return (
          key.includes(query) ||
          val.translation.toLowerCase().includes(query) ||
          (val.note && val.note.toLowerCase().includes(query))
        );
      })
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));

    if (!entries.length) {
      list.innerHTML = `<div class="card center-box"><p class="muted">${
        query
          ? 'Нічого не знайдено.'
          : 'Персональний словник порожній. Виділи будь-яке слово у питанні або додай його із вкладки «Загальний».'
      }</p></div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const [key, entry] of entries) {
      const row = document.createElement('div');
      row.className = 'dict-item';
      row.innerHTML = `
        <div class="dict-item-main">
          <div class="dict-item-it" lang="it">${escapeHtml(entry.term)}<strong class="dict-mark">"</strong></div>
          <div class="dict-item-uk">${escapeHtml(entry.translation)}</div>
          ${entry.note ? `<div class="dict-item-note">${escapeHtml(entry.note)}</div>` : ''}
        </div>
        <div class="dict-item-actions">
          <button class="btn ghost small" data-edit="${escapeHtml(key)}" type="button">Змінити</button>
          <button class="btn ghost small" data-del="${escapeHtml(key)}" type="button">✕</button>
        </div>
      `;
      frag.appendChild(row);
    }

    list.innerHTML = '';
    list.appendChild(frag);
  }

  // ---------- Circles (non-overlapping word loops) ----------
  function resolveCardByKey(key) {
    const p = state.dictionary[key];
    if (p) {
      return {
        key,
        term: p.term,
        translation: p.translation,
        note: p.note || '',
        badge: 'Персональний'
      };
    }
    const g = generalMap.get(key);
    if (g) {
      return {
        key,
        term: g.term,
        translation: g.translation,
        note: g.note || '',
        badge: generalCatMap.get(g.cat) || 'Загальний'
      };
    }
    return null;
  }

  function getUsedCircleKeys(excludeCircleId = null) {
    const used = new Set();
    for (const c of circles) {
      if (c.id === excludeCircleId) continue;
      for (const k of c.keys) used.add(k);
    }
    return used;
  }

  function getAvailablePool(source = 'all', excludeCircleId = null) {
    const used = getUsedCircleKeys(excludeCircleId);
    const seen = new Set();
    const pool = [];

    if (source === 'personal' || source === 'all') {
      for (const key of Object.keys(state.dictionary)) {
        if (used.has(key) || seen.has(key)) continue;
        seen.add(key);
        const card = resolveCardByKey(key);
        if (card) pool.push(card);
      }
    }
    if (source === 'general' || source === 'all') {
      for (const entry of generalTerms) {
        const key = normalizeKey(entry.term);
        if (used.has(key) || seen.has(key)) continue;
        seen.add(key);
        const card = resolveCardByKey(key);
        if (card) pool.push(card);
      }
    }
    return pool;
  }

  function getNextCircleName() {
    const existing = new Set(circles.map((c) => c.name.toLowerCase()));
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const ch of letters) {
      const candidate = `Коло ${ch}`;
      if (!existing.has(candidate.toLowerCase())) return candidate;
    }
    let idx = circles.length + 1;
    while (existing.has(`коло ${idx}`)) idx++;
    return `Коло ${idx}`;
  }

  function getActiveCircle() {
    return circles.find((c) => c.id === fc.activeCircleId) || null;
  }

  function renderCirclesBar() {
    const list = $('fcCirclesList');
    const frag = document.createDocumentFragment();
    for (const c of circles) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = fc.source === 'circle' && fc.activeCircleId === c.id;
      btn.className = `fc-circle-pill${isActive ? ' active' : ''}`;
      btn.dataset.circleId = c.id;
      btn.innerHTML = `${escapeHtml(c.name)} <span class="pill">${c.keys.length}</span>`;
      frag.appendChild(btn);
    }
    list.innerHTML = '';
    list.appendChild(frag);
  }

  function updateCircleAvailHint() {
    const src = $('selCircleSource').value;
    const pool = getAvailablePool(src);
    $('circleAvailHint').textContent = `Вільних слів (не входять в інші кола): ${pool.length}`;
    $('btnSubmitCircle').disabled = pool.length === 0;
  }

  function openNewCircleModal() {
    $('inpCircleName').value = getNextCircleName();
    $('selCircleSource').value = 'all';
    $('inpCircleSize').value = '20';
    document.querySelectorAll('[data-circle-size]').forEach((b) => {
      b.classList.toggle('active', b.dataset.circleSize === '20');
    });
    updateCircleAvailHint();
    $('circleModalBackdrop').classList.remove('hidden');
    setTimeout(() => $('inpCircleName').focus(), 30);
  }

  function closeNewCircleModal() {
    $('circleModalBackdrop').classList.add('hidden');
  }

  function createCircleFromForm(e) {
    e.preventDefault();
    const name = $('inpCircleName').value.trim() || getNextCircleName();
    const src = $('selCircleSource').value;
    const requested = Math.max(1, parseInt($('inpCircleSize').value, 10) || 20);
    const pool = shuffle(getAvailablePool(src));
    if (!pool.length) {
      showToast('Немає вільних слів для нового кола');
      return;
    }
    const picked = pool.slice(0, requested).map((c) => c.key);
    const newCircle = {
      id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      keys: picked
    };
    circles.push(newCircle);
    saveCircles();
    closeNewCircleModal();

    fc.source = 'circle';
    fc.activeCircleId = newCircle.id;
    startFlashcardDeck(true);
    showToast(`Створено «${newCircle.name}» (${picked.length} слів)`);
  }

  function disbandActiveCircle() {
    const c = getActiveCircle();
    if (!c) return;
    if (!confirm(`Розформувати «${c.name}»? Слова повернуться у загальний доступ і НЕ видаляться зі словника.`)) return;
    circles = circles.filter((x) => x.id !== c.id);
    saveCircles();

    if (circles.length) {
      fc.source = 'circle';
      fc.activeCircleId = circles[0].id;
    } else {
      fc.source = Object.keys(state.dictionary).length ? 'personal' : 'general';
      fc.activeCircleId = null;
    }
    startFlashcardDeck(true);
    showToast(`Розформовано «${c.name}»`);
  }

  function openManageCircleModal() {
    const c = getActiveCircle();
    if (!c) return;
    $('manageCircleTitle').textContent = `${c.name} — ${c.keys.length} слів`;
    const body = $('manageCircleBody');
    const frag = document.createDocumentFragment();
    for (const key of c.keys) {
      const card = resolveCardByKey(key);
      if (!card) continue;
      const row = document.createElement('div');
      row.className = 'circle-word-row';
      row.innerHTML = `
        <div class="circle-word-main">
          <div class="circle-word-it" lang="it">${escapeHtml(card.term)}</div>
          <div class="circle-word-uk">${escapeHtml(card.translation)}</div>
        </div>
        <button class="btn ghost small" data-replace-key="${escapeHtml(key)}" type="button">⇄ Замінити</button>
      `;
      frag.appendChild(row);
    }
    body.innerHTML = '';
    body.appendChild(frag);
    $('manageCircleBackdrop').classList.remove('hidden');
  }

  function closeManageCircleModal() {
    $('manageCircleBackdrop').classList.add('hidden');
  }

  function openReplaceWordModal(circleId, oldKey) {
    const c = circles.find((x) => x.id === circleId);
    if (!c) return;
    const oldCard = resolveCardByKey(oldKey);
    replaceTarget = { circleId, oldKey };
    $('replaceWordSubtitle').textContent = oldCard
      ? `Замість «${oldCard.term}» (${oldCard.translation}). Показані лише вільні слова, яких немає в жодному колі:`
      : 'Обери нове вільне слово:';
    $('inpReplaceSearch').value = '';
    renderReplaceWordList();
    $('replaceWordBackdrop').classList.remove('hidden');
    setTimeout(() => $('inpReplaceSearch').focus(), 30);
  }

  function closeReplaceWordModal() {
    $('replaceWordBackdrop').classList.add('hidden');
    replaceTarget = null;
  }

  function renderReplaceWordList() {
    if (!replaceTarget) return;
    const q = $('inpReplaceSearch').value.trim().toLowerCase();
    const list = $('replaceWordList');
    const pool = getAvailablePool('all') // excludes ALL active circles (incl. current one!)
      .filter((item) => {
        if (!q) return true;
        return item.term.toLowerCase().includes(q) || item.translation.toLowerCase().includes(q);
      })
      .sort((a, b) => a.term.localeCompare(b.term, 'it'));

    if (!pool.length) {
      list.innerHTML = '<p class="muted small" style="text-align:center;padding:18px 0;">Вільних слів не знайдено.</p>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of pool) {
      const row = document.createElement('div');
      row.className = 'circle-word-row';
      row.innerHTML = `
        <div class="circle-word-main">
          <div class="circle-word-it" lang="it">${escapeHtml(item.term)}</div>
          <div class="circle-word-uk">${escapeHtml(item.translation)}</div>
        </div>
        <button class="btn primary small" data-pick-key="${escapeHtml(item.key)}" type="button">Обрати</button>
      `;
      frag.appendChild(row);
    }
    list.innerHTML = '';
    list.appendChild(frag);
  }

  function applyWordReplacement(newKey) {
    if (!replaceTarget) return;
    const { circleId, oldKey } = replaceTarget;
    const c = circles.find((x) => x.id === circleId);
    if (!c) return;
    const used = getUsedCircleKeys();
    if (used.has(newKey)) {
      showToast('Це слово вже є в одному з кіл');
      return;
    }
    const idx = c.keys.indexOf(oldKey);
    if (idx === -1) return;
    const newCard = resolveCardByKey(newKey);
    if (!newCard) return;

    c.keys[idx] = newKey;
    saveCircles();

    // Update live queue in place if currently viewing this circle
    if (fc.source === 'circle' && fc.activeCircleId === circleId) {
      const qIdx = fc.queue.findIndex((item) => item.key === oldKey);
      if (qIdx !== -1) {
        fc.queue[qIdx] = newCard;
        if (qIdx === 0) fc.flipped = false;
      }
    }

    closeReplaceWordModal();
    if (!$('manageCircleBackdrop').classList.contains('hidden')) {
      openManageCircleModal();
    }
    renderFlashcards();
    showToast(`Замінено на «${newCard.term}»`);
  }

  // ---------- Flashcards View ----------
  function getAllUniqueCardsCount() {
    const keys = new Set(Object.keys(state.dictionary));
    for (const k of generalMap.keys()) keys.add(k);
    return keys.size;
  }

  function buildFlashcardDeck() {
    if (fc.source === 'circle') {
      const c = getActiveCircle();
      if (!c) return [];
      return c.keys.map((k) => resolveCardByKey(k)).filter(Boolean);
    }
    const cards = [];
    if (fc.source === 'personal' || fc.source === 'all') {
      for (const [key, entry] of Object.entries(state.dictionary)) {
        cards.push({
          key,
          term: entry.term,
          translation: entry.translation,
          note: entry.note || '',
          badge: 'Персональний',
          langFront: 'it'
        });
      }
    }
    if (fc.source === 'general' || fc.source === 'all') {
      const seen = new Set(cards.map((c) => c.key));
      for (const entry of generalTerms) {
        if (fc.source === 'general' && fc.category !== 'all' && entry.cat !== fc.category) continue;
        const key = normalizeKey(entry.term);
        if (fc.source === 'all' && seen.has(key)) continue;
        seen.add(key);
        cards.push({
          key,
          term: entry.term,
          translation: entry.translation,
          note: entry.note || '',
          badge: generalCatMap.get(entry.cat) || 'Загальний',
          langFront: 'it'
        });
      }
    }
    return cards;
  }

  function populateFcCategories() {
    const sel = $('fcCategorySelect');
    sel.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = `Усі категорії (${generalTerms.length})`;
    sel.appendChild(optAll);

    for (const cat of generalCategories) {
      const count = generalTerms.filter((t) => t.cat === cat.id).length;
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = `${cat.title} (${count})`;
      sel.appendChild(opt);
    }
    sel.value = fc.category;
  }

  function startFlashcardDeck(shouldShuffle = true) {
    const deck = buildFlashcardDeck();
    fc.queue = shouldShuffle ? shuffle(deck) : deck;
    fc.total = fc.queue.length;
    fc.learned = 0;
    fc.retries = 0;
    fc.flipped = false;
    renderFlashcards();
  }

  function openFlashcardsView() {
    updateBadges();
    populateFcCategories();
    if (fc.source === 'circle' && !getActiveCircle()) {
      fc.source = circles.length ? 'circle' : (Object.keys(state.dictionary).length ? 'personal' : 'general');
      fc.activeCircleId = circles.length ? circles[0].id : null;
    } else if (fc.source !== 'circle' && circles.length && !fc.activeCircleId) {
      fc.source = 'circle';
      fc.activeCircleId = circles[0].id;
    } else if (fc.source === 'personal' && !Object.keys(state.dictionary).length && generalTerms.length) {
      fc.source = 'general';
    }
    startFlashcardDeck(true);
  }

  function renderFlashcards() {
    renderCirclesBar();
    const isCircle = fc.source === 'circle';
    const activeCircle = isCircle ? getActiveCircle() : null;

    document.querySelectorAll('[data-fc-source]').forEach((btn) => {
      const active = !isCircle && btn.dataset.fcSource === fc.source;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    $('fcDeckControls').classList.toggle('hidden', isCircle);
    $('fcCircleToolbar').classList.toggle('hidden', !activeCircle);
    if (activeCircle) {
      $('fcCircleActiveName').textContent = activeCircle.name;
      $('fcCircleActiveMeta').textContent = `${activeCircle.keys.length} слів`;
    }
    $('btnFcReplaceCurrent').classList.toggle('hidden', !activeCircle);
    $('btnFcDoneDisband').classList.toggle('hidden', !activeCircle);

    $('fcCategorySelect').classList.toggle('hidden', fc.source !== 'general' || !generalCategories.length);
    $('btnFcDirection').textContent = fc.direction === 'it-uk' ? 'IT → UK' : 'UK → IT';

    const stage = $('fcActiveStage');
    const emptyEl = $('fcEmptyState');
    const doneEl = $('fcDoneState');

    stage.classList.add('hidden');
    emptyEl.classList.add('hidden');
    doneEl.classList.add('hidden');

    if (fc.total === 0) {
      $('fcEmptyText').textContent = fc.source === 'personal'
        ? 'У персональному словнику поки немає слів. Виділи незнайоме слово у питанні або обери «Загальний».'
        : 'У цій колоді поки немає слів.';
      $('btnFcSwitchGeneral').classList.toggle('hidden', fc.source === 'general' || !generalTerms.length);
      emptyEl.classList.remove('hidden');
      return;
    }

    if (fc.queue.length === 0) {
      $('fcDoneSubtitle').textContent = fc.retries > 0
        ? `Вивчено карток: ${fc.total} · Повторень: ${fc.retries}`
        : `Усі ${fc.total} карток пройдено без жодного повторення!`;
      doneEl.classList.remove('hidden');
      return;
    }

    stage.classList.remove('hidden');
    const card = fc.queue[0];
    const pct = Math.round((fc.learned / fc.total) * 100);
    $('fcLearnedText').textContent = `Вивчено: ${fc.learned} / ${fc.total}`;
    $('fcQueueText').textContent = `У черзі: ${fc.queue.length}`;
    $('fcProgressFill').style.width = `${pct}%`;

    const isItToUk = fc.direction === 'it-uk';
    const frontText = isItToUk ? card.term : card.translation;
    const backText = isItToUk ? card.translation : card.term;
    const frontEl = $('fcFrontWord');
    const backEl = $('fcBackWord');

    frontEl.textContent = frontText;
    frontEl.setAttribute('lang', isItToUk ? 'it' : 'uk');
    backEl.textContent = backText;
    backEl.setAttribute('lang', isItToUk ? 'uk' : 'it');

    $('fcFrontBadge').textContent = card.badge;
    $('fcBackBadge').textContent = card.badge;

    const noteEl = $('fcBackNote');
    if (card.note) {
      noteEl.textContent = card.note;
      noteEl.classList.remove('hidden');
    } else {
      noteEl.classList.add('hidden');
    }

    $('fcCard').classList.toggle('flipped', fc.flipped);
    $('fcFlipActions').classList.toggle('hidden', fc.flipped);
    $('fcRateActions').classList.toggle('hidden', !fc.flipped);
  }

  function flipFlashcard() {
    if (!fc.queue.length) return;
    fc.flipped = !fc.flipped;
    $('fcCard').classList.toggle('flipped', fc.flipped);
    $('fcFlipActions').classList.toggle('hidden', fc.flipped);
    $('fcRateActions').classList.toggle('hidden', !fc.flipped);
  }

  function rateFlashcard(known) {
    if (!fc.queue.length || !fc.flipped) return;
    const current = fc.queue.shift();
    if (known) {
      fc.learned++;
    } else {
      fc.retries++;
      fc.queue.push(current);
    }
    fc.flipped = false;
    renderFlashcards();
  }

  // ---------- GitHub Gist Sync ----------
  function setSyncStatus(status, message = '') {
    const dot = $('syncDot');
    dot.className = `sync-dot ${status}`;
    if (message) {
      $('syncStatusText').textContent = message;
    }
  }

  function scheduleSync() {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncWithGist(true);
    }, 1500);
  }

  function mergeStates(local, remote) {
    if (!remote || typeof remote !== 'object') return local;

    // Merge dictionary by latest updatedAt per word
    const mergedDict = { ...(remote.dictionary || {}) };
    for (const [k, v] of Object.entries(local.dictionary || {})) {
      const r = mergedDict[k];
      if (!r || (v.updatedAt || 0) >= (r.updatedAt || 0)) {
        mergedDict[k] = v;
      }
    }

    // Use whichever side is newer for answered/mistakes/examsPassed, while preserving union of answered
    const localNewer = (local.updatedAt || 0) >= (remote.updatedAt || 0);
    const mergedAnswered = localNewer
      ? { ...(remote.answered || {}), ...(local.answered || {}) }
      : { ...(local.answered || {}), ...(remote.answered || {}) };

    const mistakesSet = new Set(localNewer ? (local.mistakes || []) : (remote.mistakes || []));

    return {
      dictionary: mergedDict,
      mistakes: Array.from(mistakesSet),
      answered: mergedAnswered,
      examsPassed: Math.max(Number(local.examsPassed) || 0, Number(remote.examsPassed) || 0),
      updatedAt: Math.max(Number(local.updatedAt) || 0, Number(remote.updatedAt) || 0)
    };
  }

  async function syncWithGist(silent = false) {
    if (!syncCfg.token) {
      if (!silent) showToast('Спочатку введи GitHub Token');
      return;
    }

    setSyncStatus('syncing', 'Синхронізація...');
    const headers = {
      Authorization: `token ${syncCfg.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json'
    };

    try {
      // 1. If we have a gistId, pull & merge first
      if (syncCfg.gistId) {
        const res = await fetch(`https://api.github.com/gists/${syncCfg.gistId}`, { headers });
        if (!res.ok) throw new Error(`Помилка читання Gist (${res.status})`);
        const gist = await res.json();
        const file = gist.files && gist.files[GIST_FILENAME];
        if (file && file.content) {
          try {
            const remoteState = JSON.parse(file.content);
            state = mergeStates(state, remoteState);
            saveLocalState(false);
          } catch (_) {}
        }

        // Push merged state back
        const patchRes = await fetch(`https://api.github.com/gists/${syncCfg.gistId}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            files: {
              [GIST_FILENAME]: { content: JSON.stringify(state) }
            }
          })
        });
        if (!patchRes.ok) throw new Error(`Помилка збереження Gist (${patchRes.status})`);
      } else {
        // Create new private Gist
        const createRes = await fetch('https://api.github.com/gists', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            description: 'Patente B — особистий словник та прогрес',
            public: false,
            files: {
              [GIST_FILENAME]: { content: JSON.stringify(state) }
            }
          })
        });
        if (!createRes.ok) throw new Error(`Помилка створення Gist (${createRes.status})`);
        const created = await createRes.json();
        syncCfg.gistId = created.id;
        saveSyncCfg();
        $('inpGistId').value = syncCfg.gistId;
      }

      const nowStr = new Date().toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
      setSyncStatus('synced', `Синхронізовано о ${nowStr}`);
      refreshVisibleQuestionTexts();
      if (!$('viewHome').classList.contains('hidden')) renderHome();
      if (!silent) showToast('Синхронізацію завершено');
    } catch (err) {
      setSyncStatus('error', `Помилка: ${err.message}`);
      if (!silent) showToast(`Помилка синхронізації: ${err.message}`);
    }
  }

  function renderSettings() {
    $('inpGistToken').value = syncCfg.token;
    $('inpGistId').value = syncCfg.gistId;
  }

  // ---------- Export / Import ----------
  function exportData() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `patente-b-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Файл збережено');
  }

  function importData(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        state = mergeStates(state, parsed);
        saveLocalState(true);
        renderHome();
        showToast('Дані успішно імпортовано');
      } catch (_) {
        showToast('Некоректний JSON-файл');
      }
    };
    reader.readAsText(file);
  }

  // ---------- Event Listeners ----------
  function bindEvents() {
    $('btnTheme').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    $('btnHomeLogo').addEventListener('click', () => showView('home'));
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => showView(btn.dataset.view));
    });

    $('btnStartExam').addEventListener('click', startExam);
    $('btnStartQuick').addEventListener('click', startQuickQuiz);
    $('btnStartMistakes').addEventListener('click', startMistakesQuiz);

    $('btnExitQuiz').addEventListener('click', () => {
      if (session && session.mode === 'exam' && !session.finished) {
        if (!confirm('Вийти з іспиту? Поточні відповіді не збережуться.')) return;
      }
      showView('home');
    });

    $('btnVero').addEventListener('click', () => submitAnswer(1));
    $('btnFalso').addEventListener('click', () => submitAnswer(0));

    $('btnPrevQ').addEventListener('click', () => {
      if (session && session.index > 0) {
        session.index--;
        renderQuestion();
      }
    });

    $('btnNextQ').addEventListener('click', () => {
      if (!session) return;
      if (session.index < session.items.length - 1) {
        session.index++;
        renderQuestion();
      } else if (session.mode !== 'exam') {
        finishQuiz();
      }
    });

    $('btnFinishExam').addEventListener('click', () => {
      if (!session) return;
      const unanswered = session.answers.filter((a) => a === null).length;
      if (unanswered > 0 && !confirm(`Залишилось ${unanswered} питань без відповіді. Завершити іспит?`)) {
        return;
      }
      finishQuiz();
    });

    $('btnResultsHome').addEventListener('click', () => showView('home'));
    $('btnRetryMode').addEventListener('click', () => {
      if (!session) return showView('home');
      if (session.mode === 'exam') startExam();
      else if (session.mode === 'mistakes') startMistakesQuiz();
      else if (session.mode === 'chapter') startChapterQuiz(session.chapterNum);
      else startQuickQuiz();
    });
    $('chkOnlyErrors').addEventListener('change', renderResultsList);

    // Selection -> "+ Переклад"
    document.addEventListener('mouseup', () => setTimeout(handleTextSelection, 10));
    document.addEventListener('touchend', () => setTimeout(handleTextSelection, 80));
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) hideSelectionBtn();
    });

    $('selectionBtn').addEventListener('mousedown', (e) => e.preventDefault());
    $('selectionBtn').addEventListener('click', () => {
      if (pendingSelectionText) {
        openWordModal(pendingSelectionText);
        window.getSelection().removeAllRanges();
      }
    });

    // Click on saved word or bold `"`
    document.addEventListener('click', (e) => {
      const termEl = e.target.closest('.dict-term');
      if (termEl) {
        // Don't open popover if user is currently selecting text
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        e.stopPropagation();
        openPopoverForTerm(termEl.dataset.key, termEl, termEl.dataset.src || null);
        return;
      }

      if (!e.target.closest('#termPopover')) {
        closePopover();
      }

      // Lightbox for road sign images
      if (e.target.matches('#quizImage, .result-thumb')) {
        $('imgLightboxSrc').src = e.target.src;
        $('imgLightbox').classList.remove('hidden');
      }
    });

    $('imgLightbox').addEventListener('click', () => $('imgLightbox').classList.add('hidden'));

    $('btnClosePopover').addEventListener('click', closePopover);
    $('btnEditTerm').addEventListener('click', () => {
      if (activePopoverKey) openWordModal('', activePopoverKey);
    });
    $('btnDeleteTerm').addEventListener('click', () => {
      if (activePopoverKey && activePopoverSource === 'personal') deleteTerm(activePopoverKey);
    });
    $('btnPromoteTerm').addEventListener('click', () => {
      if (activePopoverKey) promoteGeneralTerm(activePopoverKey);
    });

    // Word modal
    $('btnAddWordManual').addEventListener('click', () => openWordModal(''));
    $('btnCloseModal').addEventListener('click', closeWordModal);
    $('btnCancelModal').addEventListener('click', closeWordModal);
    $('wordModalBackdrop').addEventListener('click', (e) => {
      if (e.target === $('wordModalBackdrop')) closeWordModal();
    });
    $('wordForm').addEventListener('submit', saveWordFromForm);

    // Dictionary tabs, filters & list actions
    document.querySelectorAll('.dict-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        dictTab = btn.dataset.dictTab;
        renderDictionaryList();
      });
    });
    $('dictCategories').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-cat]');
      if (!chip) return;
      dictCategory = chip.dataset.cat;
      renderDictionaryList();
    });
    $('chkHighlightGeneral').addEventListener('change', (e) => {
      highlightGeneral = e.target.checked;
      try {
        localStorage.setItem(HIGHLIGHT_GENERAL_KEY, highlightGeneral ? '1' : '0');
      } catch (_) {}
      refreshVisibleQuestionTexts();
    });
    $('dictSearch').addEventListener('input', renderDictionaryList);
    $('dictList').addEventListener('click', (e) => {
      const promoteBtn = e.target.closest('[data-promote]');
      if (promoteBtn) return promoteGeneralTerm(promoteBtn.dataset.promote);
      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) return openWordModal('', editBtn.dataset.edit);
      const delBtn = e.target.closest('[data-del]');
      if (delBtn) return deleteTerm(delBtn.dataset.del);
    });

    // Flashcards
    document.querySelectorAll('[data-fc-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        fc.source = btn.dataset.fcSource;
        fc.activeCircleId = null;
        startFlashcardDeck(true);
      });
    });
    $('fcCirclesList').addEventListener('click', (e) => {
      const pill = e.target.closest('[data-circle-id]');
      if (!pill) return;
      fc.source = 'circle';
      fc.activeCircleId = pill.dataset.circleId;
      startFlashcardDeck(true);
    });
    $('btnNewCircle').addEventListener('click', openNewCircleModal);
    $('btnCloseCircleModal').addEventListener('click', closeNewCircleModal);
    $('btnCancelCircleModal').addEventListener('click', closeNewCircleModal);
    $('circleModalBackdrop').addEventListener('click', (e) => {
      if (e.target === $('circleModalBackdrop')) closeNewCircleModal();
    });
    $('selCircleSource').addEventListener('change', updateCircleAvailHint);
    document.querySelectorAll('[data-circle-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('inpCircleSize').value = btn.dataset.circleSize;
        document.querySelectorAll('[data-circle-size]').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
    $('inpCircleSize').addEventListener('input', () => {
      const val = $('inpCircleSize').value;
      document.querySelectorAll('[data-circle-size]').forEach((b) => b.classList.toggle('active', b.dataset.circleSize === val));
    });
    $('circleCreateForm').addEventListener('submit', createCircleFromForm);

    $('btnManageCircle').addEventListener('click', openManageCircleModal);
    $('btnCloseManageCircle').addEventListener('click', closeManageCircleModal);
    $('btnDoneManageCircle').addEventListener('click', closeManageCircleModal);
    $('manageCircleBackdrop').addEventListener('click', (e) => {
      if (e.target === $('manageCircleBackdrop')) closeManageCircleModal();
    });
    $('manageCircleBody').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-replace-key]');
      if (btn && fc.activeCircleId) openReplaceWordModal(fc.activeCircleId, btn.dataset.replaceKey);
    });

    $('btnFcReplaceCurrent').addEventListener('click', () => {
      if (fc.source === 'circle' && fc.activeCircleId && fc.queue.length) {
        openReplaceWordModal(fc.activeCircleId, fc.queue[0].key);
      }
    });
    $('btnCloseReplaceWord').addEventListener('click', closeReplaceWordModal);
    $('replaceWordBackdrop').addEventListener('click', (e) => {
      if (e.target === $('replaceWordBackdrop')) closeReplaceWordModal();
    });
    $('inpReplaceSearch').addEventListener('input', renderReplaceWordList);
    $('replaceWordList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pick-key]');
      if (btn) applyWordReplacement(btn.dataset.pickKey);
    });

    $('btnDisbandCircle').addEventListener('click', disbandActiveCircle);
    $('btnFcDoneDisband').addEventListener('click', disbandActiveCircle);
    $('fcCategorySelect').addEventListener('change', (e) => {
      fc.category = e.target.value;
      startFlashcardDeck(true);
    });
    $('btnFcDirection').addEventListener('click', () => {
      fc.direction = fc.direction === 'it-uk' ? 'uk-it' : 'it-uk';
      fc.flipped = false;
      renderFlashcards();
    });
    $('btnFcShuffle').addEventListener('click', () => startFlashcardDeck(true));
    $('fcCard').addEventListener('click', flipFlashcard);
    $('btnFcFlip').addEventListener('click', flipFlashcard);
    $('btnFcAgain').addEventListener('click', () => rateFlashcard(false));
    $('btnFcKnow').addEventListener('click', () => rateFlashcard(true));
    $('btnFcRestart').addEventListener('click', () => startFlashcardDeck(false));
    $('btnFcRestartShuffle').addEventListener('click', () => startFlashcardDeck(true));
    $('btnFcSwitchGeneral').addEventListener('click', () => {
      fc.source = 'general';
      startFlashcardDeck(true);
    });
    $('btnFcGoDict').addEventListener('click', () => showView('dictionary'));

    // Settings
    $('btnSaveSync').addEventListener('click', () => {
      syncCfg.token = $('inpGistToken').value.trim();
      syncCfg.gistId = $('inpGistId').value.trim();
      saveSyncCfg();
      syncWithGist(false);
    });
    $('btnSyncNow').addEventListener('click', () => syncWithGist(false));
    $('btnExportData').addEventListener('click', exportData);
    $('btnImportData').addEventListener('click', () => $('inpImportFile').click());
    $('inpImportFile').addEventListener('change', (e) => {
      if (e.target.files[0]) importData(e.target.files[0]);
      e.target.value = '';
    });
    $('btnResetProgress').addEventListener('click', () => {
      if (!confirm('Скинути весь прогрес і список помилок? Словник залишиться без змін.')) return;
      state.answered = {};
      state.mistakes = [];
      state.examsPassed = 0;
      saveLocalState(true);
      showToast('Прогрес скинуто');
    });

    // Keyboard shortcuts during quiz & flashcards
    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea, select')) return;
      if (!$('wordModalBackdrop').classList.contains('hidden')) {
        if (e.key === 'Escape') closeWordModal();
        return;
      }
      if (e.key === 'Escape') {
        closePopover();
        closeNewCircleModal();
        closeManageCircleModal();
        closeReplaceWordModal();
        $('imgLightbox').classList.add('hidden');
        return;
      }

      if (!$('viewFlashcards').classList.contains('hidden')) {
        if (
          !$('circleModalBackdrop').classList.contains('hidden') ||
          !$('manageCircleBackdrop').classList.contains('hidden') ||
          !$('replaceWordBackdrop').classList.contains('hidden')
        ) {
          return;
        }
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          flipFlashcard();
        } else if (fc.flipped && (e.key === '1' || e.key === 'ArrowLeft')) {
          rateFlashcard(false);
        } else if (fc.flipped && (e.key === '2' || e.key === 'ArrowRight')) {
          rateFlashcard(true);
        }
        return;
      }

      if ($('viewQuiz').classList.contains('hidden') || !session) return;

      const k = e.key.toLowerCase();
      if (k === 'v' || k === '1') submitAnswer(1);
      else if (k === 'f' || k === '2') submitAnswer(0);
      else if (e.key === 'ArrowRight' || e.key === 'Enter') $('btnNextQ').click();
      else if (e.key === 'ArrowLeft') $('btnPrevQ').click();
    });
  }

  // ---------- Init ----------
  async function init() {
    initTheme();
    loadLocalState();
    bindEvents();

    try {
      const [resQ, resD] = await Promise.all([
        fetch('data/questions.json'),
        fetch('data/dictionary.json').catch(() => null)
      ]);
      if (!resQ.ok) throw new Error(`HTTP ${resQ.status}`);
      const data = await resQ.json();
      chapters = data.chapters || [];
      questions = data.q || [];

      chapters.forEach((c) => chapterMap.set(c.n, c));
      questions.forEach((q) => questionById.set(q[0], q));

      if (resD && resD.ok) {
        try {
          const dictData = await resD.json();
          generalCategories = dictData.categories || [];
          generalTerms = dictData.terms || [];
          generalCategories.forEach((c) => generalCatMap.set(c.id, c.title));
          generalTerms.forEach((t) => {
            if (t && t.term) generalMap.set(normalizeKey(t.term), t);
          });
        } catch (_) {}
      }

      showView('home');

      // Auto-pull from Gist on startup if configured
      if (syncCfg.token && syncCfg.gistId) {
        syncWithGist(true);
      }
    } catch (err) {
      $('viewLoading').innerHTML = `<p class="muted">Не вдалося завантажити базу питань (${escapeHtml(err.message)}). Запусти сайт через локальний сервер або GitHub Pages.</p>`;
    }
  }

  init();
})();
