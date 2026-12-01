// Results webview script. Renders state sent by the extension; never fetches anything itself.
// All data is inserted via textContent (no innerHTML with data).
// @ts-check
(function () {
   
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  /** @type {any} */
  let state = undefined;
  const saved = vscode.getState() || {};
  let tab = saved.tab || 'results';
  const queryMode = document.body.dataset.mode === 'query';
  /** @type {HTMLTextAreaElement|undefined} */
  let editor = undefined;
  let connLabel = undefined;
  const saveState = () => vscode.setState({ tab, sql: editor ? editor.value : undefined });
  let tickTimer = undefined;
  let deferred = false;
  document.addEventListener('focusout', () => {
    if (deferred) {
      deferred = false;
      setTimeout(render, 0);
    }
  });

  const PAGE_SIZES = [50, 100, 250, 500];
  const LIMITS = [100, 500, 1000, 5000, 10000];
  const KIND_CLASS = { '+I': 'k-I', '-U': 'k-UB', '+U': 'k-UA', '-D': 'k-D' };
  const KIND_TITLE = { '+I': 'INSERT', '-U': 'UPDATE_BEFORE', '+U': 'UPDATE_AFTER', '-D': 'DELETE' };

  /** @param {string} tag @param {Record<string, any>} [attrs] @param {(Node|string|undefined|false)[]} [children] */
  function h(tag, attrs, children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === false) continue;
      if (k === 'text') el.textContent = String(v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children || []) {
      if (c === undefined || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }
  const send = (msg) => vscode.postMessage(msg);

  function fmtDuration(ms) {
    if (ms < 1000) return `${ms} ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1).replace('.', ',')} s`;
    const m = Math.floor(s / 60);
    return `${m} min ${Math.round(s % 60)} s`;
  }
  function fmtAgo(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 5) return 'gerade eben';
    if (s < 60) return `vor ${s} Sek.`;
    const m = Math.round(s / 60);
    return m < 60 ? `vor ${m} Min.` : `vor ${Math.round(m / 60)} Std.`;
  }
  const n = (x) => x.toLocaleString('de-DE');

  function statusEl(s) {
    const elapsed = (s.finishedAt || Date.now()) - s.startedAt;
    switch (s.phase) {
      case 'submitting':
        return h('span', { class: 'status' }, [h('span', { class: 'spinner' }), 'Wird gesendet …']);
      case 'pending':
        return h('span', { class: 'status' }, [h('span', { class: 'spinner' }), `Wartet … (${s.operationState || 'PENDING'})`]);
      case 'running':
        return h('span', { class: 'status' }, [h('span', { class: 'spinner' }), `Läuft … ${fmtDuration(elapsed)}`]);
      case 'fetching':
        return h('span', { class: 'status ok' }, [h('span', { class: 'spinner' }), `Lädt Ergebnisse … ${fmtDuration(elapsed)}`]);
      case 'paused':
        return h('span', { class: 'status warn' }, [s.limitReached ? `Limit erreicht · ${fmtDuration(elapsed)}` : `Pausiert · ${fmtDuration(elapsed)}`]);
      case 'complete':
        return h('span', { class: 'status ok' }, ['✓ ', `Abgeschlossen in ${fmtDuration(elapsed)}`]);
      case 'detached':
        return h('span', { class: 'status ok' }, ['✓ ', 'Als Job gestartet']);
      case 'failed':
        return h('span', { class: 'status err' }, ['✕ ', 'Fehlgeschlagen']);
      case 'cancelled':
        return h('span', { class: 'status warn' }, ['■ ', 'Abgebrochen']);
      case 'stopped':
        return h('span', { class: 'status warn' }, ['■ ', 'Abruf beendet']);
      default:
        return h('span', { class: 'status' }, [s.phase]);
    }
  }

  function tabsEl(s) {
    const mk = (id, label, extra) =>
      h('button', {
        class: 'tab', role: 'tab', 'aria-selected': String(tab === id),
        onclick: () => { tab = id; saveState(); render(); },
      }, [label, extra]);
    return h('div', { class: 'tabs', role: 'tablist' }, [
      mk('results', 'Ergebnisse', s ? h('span', { class: 'pill', text: n(s.rowCount) }) : undefined),
      mk('output', 'Ausgabe'),
      mk('plan', 'Abfrageplan'),
      h('span', { class: 'spacer' }),
      s ? statusEl(s) : undefined,
    ]);
  }

  function metaEl(s) {
    const live = ['fetching'].includes(s.phase);
    const mode = s.changelog ? 'Changelog-Modus' : s.rolling ? 'Streaming-Ergebnis' : 'Tabellenergebnis';
    const history = h('select', {
      class: 'history', title: 'Frühere Ergebnisse', 'aria-label': 'Ergebnis auswählen',
      onchange: (e) => send({ type: 'selectResult', id: e.target.value }),
    }, s.history.map((it) => h('option', { value: it.id, selected: it.id === s.id, text: it.label })));
    const limit = h('select', {
      'aria-label': 'Maximale Zeilen', title: 'Maximale Anzahl Zeilen im Speicher (Einstellung flinkSql.results.maxRows)',
      onchange: (e) => send({ type: 'setLimit', limit: Number(e.target.value) }),
    }, LIMITS.map((l) => h('option', { value: l, selected: l === s.limit, text: n(l) })));
    const canPause = s.phase === 'fetching';
    const canResume = (s.phase === 'paused' || s.phase === 'stopped') && s.hasMore && !s.limitReached;
    return h('div', { class: 'meta' }, [
      h('span', { class: 'mode' }, ['▦ ', mode]),
      live ? h('span', { class: 'live-label' }, [h('span', { class: 'dot live' }), s.rolling ? 'Live-Ergebnisse' : 'Wird geladen']) : undefined,
      h('span', { class: 'src', text: `${s.backend} · ${s.connection}` }),
      h('span', { class: 'spacer' }),
      h('div', { class: 'controls' }, [
        queryMode ? undefined : history,
        h('label', { class: 'inline' }, ['Limit', limit]),
        s.limitReached ? h('button', { class: 'btn primary', onclick: () => send({ type: 'loadMore' }), title: 'Weitere Zeilen laden', text: 'Mehr laden' }) : undefined,
        canPause ? h('button', { class: 'btn', onclick: () => send({ type: 'pause' }), title: 'Abruf pausieren (das Statement läuft weiter)', text: '❚❚ Pause' }) : undefined,
        canResume ? h('button', { class: 'btn', onclick: () => send({ type: 'resume' }), title: 'Abruf fortsetzen', text: '▶ Fortsetzen' }) : undefined,
        h('button', {
          class: 'btn danger', disabled: !s.canCancel,
          title: s.canCancel ? 'Statement auf dem Server abbrechen' : (s.cancelReason || 'Nichts abzubrechen'),
          onclick: () => send({ type: 'cancel' }), text: '■ Abbrechen',
        }),
        h('button', { class: 'btn', disabled: !s.rowCount, onclick: () => send({ type: 'export', format: 'csv' }), text: 'CSV' }),
        h('button', { class: 'btn', disabled: !s.rowCount, onclick: () => send({ type: 'export', format: 'json' }), text: 'JSON' }),
      ]),
    ]);
  }

  function tableEl(s) {
    const offset = s.page * s.pageSize;
    const head = h('tr', {}, [
      h('th', { class: 'num', text: '#' }),
      s.changelog ? h('th', {}, ['Art', h('span', { class: 'ty', text: 'ROW KIND' })]) : undefined,
      ...s.columns.map((c) => h('th', { title: c.type }, [c.name, h('span', { class: 'ty', text: c.shortType })])),
    ]);
    const body = h('tbody', {}, s.rows.map((r, i) =>
      h('tr', {}, [
        h('td', { class: 'num', text: String(offset + i + 1) }),
        s.changelog ? h('td', {}, [h('span', { class: `kind ${KIND_CLASS[r.kind] || ''}`, title: KIND_TITLE[r.kind] || r.kind, text: r.kind })]) : undefined,
        ...r.values.map((v) => h('td', { class: v === 'NULL' ? 'null' : undefined, title: v.length > 40 ? v : undefined, text: v })),
      ])));
    return h('table', { role: 'grid' }, [h('thead', {}, [head]), body]);
  }

  function resultsContent(s) {
    if (s.phase === 'failed') {
      return h('div', { class: 'message error', role: 'alert' }, [
        h('span', { class: 'title', text: 'Das Statement ist fehlgeschlagen.' }),
        s.error || s.detail || 'Unbekannter Fehler.',
      ]);
    }
    if (s.phase === 'detached') {
      return h('div', { class: 'message info' }, [
        h('span', { class: 'title', text: 'Das Statement läuft als Job im Hintergrund.' }),
        s.detail || 'Es liefert keine Zeilen an den Client. Stoppen mit „Abbrechen“.',
      ]);
    }
    if (!s.columns.length && !s.rowCount) {
      if (['submitting', 'pending', 'running', 'fetching'].includes(s.phase)) {
        return h('div', { class: 'empty', text: 'Warte auf Ergebnisse …' });
      }
      if (s.phase === 'cancelled') return h('div', { class: 'empty', text: 'Das Statement wurde abgebrochen.' });
      return h('div', { class: 'empty', text: s.hasRows ? 'Keine Zeilen.' : `Statement ausgeführt${s.detail ? ': ' + s.detail : '.'}` });
    }
    return tableEl(s);
  }

  function planContent(s) {
    if (!s.isExplain) {
      return h('div', { class: 'empty', text: 'Kein Abfrageplan. Erzeuge einen mit „Flink SQL: Explain Statement“.' });
    }
    if (s.phase === 'failed') return resultsContent(s);
    const text = s.rows.map((r) => r.values.join('\n')).join('\n');
    return text ? h('pre', { class: 'plan', text }) : h('div', { class: 'empty', text: 'Plan wird erstellt …' });
  }

  function footerEl(s) {
    const pages = Math.max(1, Math.ceil(s.rowCount / s.pageSize));
    const elapsed = (s.finishedAt || Date.now()) - s.startedAt;
    const parts = [h('span', { text: `${n(s.rowCount)} Zeilen` })];
    if (s.dropped) parts.push(h('span', { text: `${n(s.dropped)} ältere verworfen (${n(s.totalReceived)} empfangen)` }));
    if (s.phase === 'fetching' && s.rolling) parts.push(h('span', { text: `Live seit ${fmtAgo(s.startedAt)}` }));
    else parts.push(h('span', { text: `Laufzeit ${fmtDuration(elapsed)}` }));
    parts.push(h('span', { class: 'spacer' }));
    parts.push(h('div', { class: 'pager' }, [
      h('button', { class: 'btn', disabled: s.page <= 0, 'aria-label': 'Vorherige Seite', onclick: () => send({ type: 'page', page: s.page - 1 }), text: '‹' }),
      h('span', { text: `Seite ${s.page + 1} / ${pages}` }),
      h('button', { class: 'btn', disabled: s.page >= pages - 1, 'aria-label': 'Nächste Seite', onclick: () => send({ type: 'page', page: s.page + 1 }), text: '›' }),
      h('select', { 'aria-label': 'Zeilen pro Seite', onchange: (e) => send({ type: 'pageSize', size: Number(e.target.value) }) },
        PAGE_SIZES.map((p) => h('option', { value: p, selected: p === s.pageSize, text: `${p} / Seite` }))),
    ]));
    return h('div', { class: 'footer' }, parts);
  }

  function render() {
    const old = app.querySelector('.content');
    const scroll = old ? [old.scrollTop, old.scrollLeft] : [0, 0];
    const content = h('div', { class: 'content' });
    app.replaceChildren();
    queueMicrotask(() => { content.scrollTop = scroll[0]; content.scrollLeft = scroll[1]; });
    if (!state || state.type === 'empty') {
      app.append(tabsEl(undefined), content);
      content.append(h('div', { class: 'empty', text: state ? state.message : 'Lade …' }));
      return;
    }
    const s = state;
    app.append(tabsEl(s), metaEl(s), content);
    if (tab === 'output') {
      content.append(h('pre', { class: 'log', text: [`-- ${s.backend} · ${s.connection}`, s.statement, '', ...s.log].join('\n') }));
    } else if (tab === 'plan') {
      content.append(planContent(s));
    } else {
      content.append(resultsContent(s));
      app.append(footerEl(s));
    }
  }

  /** Query mode: SQL editor above the results (kept outside #app so re-renders never touch it). */
  function setupEditor() {
    editor = /** @type {HTMLTextAreaElement} */ (h('textarea', {
      class: 'sql', spellcheck: 'false', 'aria-label': 'SQL-Abfrage',
      oninput: () => saveState(),
    }));
    if (saved.sql) editor.value = saved.sql;
    const run = () => {
      const sel = editor.value.slice(editor.selectionStart, editor.selectionEnd);
      const sql = sel.trim() ? sel : editor.value;
      if (sql.trim()) send({ type: 'run', sql });
    };
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        run();
      } else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
        saveState();
      }
    });
    connLabel = h('span', { class: 'src' });
    const bar = h('div', { class: 'editor-bar' }, [
      h('button', { class: 'btn primary', title: 'Markierung bzw. ganze Abfrage ausführen (Strg+Enter)', onclick: run, text: '▶ Ausführen' }),
      h('span', { class: 'hint', text: 'Strg+Enter' }),
      h('span', { class: 'spacer' }),
      connLabel,
    ]);
    document.body.insertBefore(h('div', { class: 'editor' }, [bar, editor]), app);
  }
  if (queryMode) setupEditor();

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (msg && msg.type === 'query' && editor) {
      if (!saved.sql) { editor.value = msg.sql; saveState(); }
      connLabel.textContent = `Verbindung: ${msg.connection}`;
      editor.focus();
      return;
    }
    if (!msg || (msg.type !== 'state' && msg.type !== 'empty')) return;
    const prevId = state && state.id;
    state = msg;
    if (msg.type === 'state' && msg.id !== prevId && msg.isExplain) tab = 'plan';
    if (document.activeElement instanceof HTMLSelectElement) {
      deferred = true; // re-render after the dropdown closes
    } else {
      render();
    }
    clearInterval(tickTimer);
    if (msg.type === 'state' && ['submitting', 'pending', 'running', 'fetching'].includes(msg.phase)) {
      // keep elapsed time current, but never while the user operates a dropdown
      tickTimer = setInterval(() => { if (!(document.activeElement instanceof HTMLSelectElement)) render(); }, 1000);
    }
  });

  render();
  send({ type: 'ready' });
})();
