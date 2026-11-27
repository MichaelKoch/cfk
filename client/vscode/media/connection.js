// Connection editor webview. Holds the non-secret draft as model; typed secrets are kept only in
// memory (never in vscode.setState) and sent to the extension on "test" / "save".
// The extension never sends secret values here, only whether one is stored.
// @ts-check
(function () {
   
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  /** @type {any} */ let draft = undefined;
  /** @type {{password:boolean, bearerToken:boolean, headers:Record<string, boolean>}} */
  let stored = { password: false, bearerToken: false, headers: {} };
  let mode = 'add';
  /** @type {string[]} */ let existingNames = [];
  /** typed secrets: memory only */
  const secrets = { password: '', bearerToken: '', headers: /** @type {Record<string,string>} */ ({}) };
  /** @type {{ok:boolean, message:string, warnings?:string[]}|undefined} */ let result;
  /** @type {string|undefined} */ let busy;
  /** text of the key=value textareas (kept verbatim while typing) */
  const mapText = {};

  /** @param {string} tag @param {Record<string, any>} [attrs] @param {(Node|string|undefined|false)[]} [children] */
  function h(tag, attrs, children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === false || v === null) continue;
      if (k === 'text') el.textContent = String(v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') /** @type {any} */ (el).value = v;
      else if (k === 'checked') /** @type {any} */ (el).checked = !!v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children || []) {
      if (c === undefined || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }
  const send = (m) => vscode.postMessage(m);

  // ---- model helpers ----
  const sub = (key) => (draft[key] = draft[key] || {});
  function setPath(path, value) {
    const parts = path.split('.');
    let o = draft;
    for (const p of parts.slice(0, -1)) o = o[p] = o[p] || {};
    const last = parts[parts.length - 1];
    if (value === '' || value === undefined) delete o[last];
    else o[last] = value;
  }
  function getPath(path) {
    return path.split('.').reduce((o, p) => (o ? o[p] : undefined), draft);
  }
  function mapToText(m) {
    return Object.entries(m || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  }
  /** @returns {{map?: Record<string,string>, error?: string}} */
  function parseMap(text, label) {
    const map = {};
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) return { error: `${label}, Zeile ${i + 1}: erwartet schluessel=wert` };
      map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return { map };
  }

  // ---- field builders ----
  function field(label, input, hint, required) {
    return h('label', { class: 'field' }, [
      h('span', { class: 'label' }, [label, required ? h('span', { class: 'req', text: ' *' }) : undefined]),
      input,
      hint ? h('span', { class: 'hint', text: hint }) : undefined,
    ]);
  }
  function text(path, opts = {}) {
    return h('input', {
      type: opts.type || 'text',
      value: getPath(path) ?? '',
      placeholder: opts.placeholder,
      spellcheck: 'false',
      autocomplete: 'off',
      oninput: (e) => {
        const v = e.target.value;
        setPath(path, opts.type === 'number' ? (v === '' ? undefined : Number(v)) : v.trim());
        if (opts.rerender) render();
      },
    });
  }
  /** @param {string} kind @param {{name?: string}} [hd] header model (name read at input time) */
  function secretInput(kind, hd) {
    const isStored = hd ? !!stored.headers[hd.name || ''] : stored[kind];
    const current = hd ? secrets.headers[hd.name || ''] || '' : secrets[kind];
    return h('input', {
      type: 'password',
      value: current,
      autocomplete: 'new-password',
      placeholder: isStored ? '•••••• gespeichert – leer lassen zum Beibehalten' : 'wird im sicheren Speicher abgelegt',
      oninput: (e) => {
        if (hd) secrets.headers[hd.name || ''] = e.target.value;
        else secrets[kind] = e.target.value;
      },
    });
  }
  function mapArea(path, label, placeholder) {
    if (mapText[path] === undefined) mapText[path] = mapToText(getPath(path));
    return h('textarea', {
      rows: 3,
      spellcheck: 'false',
      placeholder,
      value: mapText[path],
      oninput: (e) => (mapText[path] = e.target.value),
      'aria-label': label,
    });
  }
  function segmented(path, options, onchange) {
    const cur = getPath(path);
    return h('div', { class: 'segmented', role: 'radiogroup' }, options.map((o) =>
      h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(cur === o.value), class: cur === o.value ? 'on' : '',
        onclick: () => { setPath(path, o.value); if (onchange) onchange(o.value); render(); },
      }, [h('span', { class: 'seg-title', text: o.label }), o.detail ? h('span', { class: 'seg-detail', text: o.detail }) : undefined])));
  }
  function section(title, children, note) {
    return h('section', {}, [h('h2', { text: title }), note ? h('p', { class: 'note', text: note }) : undefined, ...children]);
  }

  // ---- sections ----
  function generalSection() {
    const isCmf = draft.backendType === 'cmf-rest-sql';
    return section('Allgemein', [
      h('div', { class: 'grid' }, [
        field('Name', text('name', { placeholder: 'z. B. production-eu' }), 'Eindeutig; erscheint in der Statusleiste.', true),
        field('Request-Timeout (ms)', text('requestTimeout', { type: 'number', placeholder: '30000' }), '1000 – 600000'),
      ]),
      field('Backend', segmented('backendType', [
        { value: 'cmf-rest-sql', label: 'CMF REST SQL', detail: 'Confluent Manager for Apache Flink 2.5' },
        { value: 'flink-sql-gateway', label: 'SQL Gateway', detail: 'Apache Flink SQL Gateway, REST v1–v4' },
      ]), undefined, true),
      field('Basis-URL', text('baseUrl', { placeholder: isCmf ? 'http://<host>:30080' : 'http://<host>:8083', rerender: false }),
        isCmf ? 'URL, unter der /cmf/api/v1 liegt.' : 'REST-Endpoint des SQL Gateways.', true),
    ]);
  }

  function backendSection() {
    if (draft.backendType === 'cmf-rest-sql') {
      sub('cmf');
      return section('CMF', [
        h('div', { class: 'grid' }, [
          field('Environment', text('cmf.environment', { placeholder: 'confluent-sql-shared' }), undefined, true),
          field('Compute Pool', text('cmf.computePool', { placeholder: 'shared' }), undefined, true),
          field('Standard-Catalog', text('cmf.catalog', { placeholder: '_env_confluent-sql-shared' })),
          field('Standard-Database', text('cmf.database', { placeholder: 'default' })),
        ]),
        field('Statement-Präfix', text('cmf.statementNamePrefix', { placeholder: 'vscode' }), 'Namen: <präfix>-<zeit>-<zufall>'),
        h('div', { class: 'grid' }, [
          field('Flink-Konfiguration', mapArea('cmf.flinkConfiguration', 'Flink-Konfiguration', 'execution.runtime-mode=STREAMING'), 'Eine Zeile pro Eintrag: schluessel=wert'),
          field('Session-Properties', mapArea('cmf.properties', 'Session-Properties', 'sql.local-time-zone=UTC'), 'spec.properties jedes Statements'),
        ]),
        h('label', { class: 'check' }, [
          h('input', { type: 'checkbox', checked: draft.cmf.deleteStatementsOnClose !== false, onchange: (e) => (draft.cmf.deleteStatementsOnClose = e.target.checked) }),
          'SELECT- und beendete Statements beim Schließen der Session löschen',
        ]),
      ], 'CMF hat keine serverseitigen Sessions; USE und SET wirken clientseitig.');
    }
    sub('gateway');
    return section('SQL Gateway', [
      h('div', { class: 'grid' }, [
        field('API-Version', h('select', { onchange: (e) => setPath('gateway.apiVersion', e.target.value) },
          ['auto', 'v1', 'v2', 'v3', 'v4'].map((v) => h('option', { value: v, selected: (draft.gateway.apiVersion || 'auto') === v ? true : undefined, text: v === 'auto' ? 'automatisch erkennen' : v }))),
          'v1: Flink 1.16 · v2: 1.17–1.19 · v3: 1.20 · v4: 2.0+'),
        field('Heartbeat (ms)', text('gateway.heartbeatIntervalMs', { type: 'number', placeholder: '60000' }), '0 = aus'),
        field('Session-Name', text('gateway.sessionName', { placeholder: 'optional' })),
        field('Flink REST API (optional)', text('restApiUrl', { placeholder: 'http://<jobmanager>:8081' }), 'Für „Laufende Jobs“'),
      ]),
      field('Session-Properties', mapArea('gateway.sessionProperties', 'Session-Properties', 'table.local-time-zone=UTC'), 'Eine Zeile pro Eintrag: schluessel=wert'),
    ]);
  }

  function authSection() {
    const t = draft.authenticationType || 'none';
    const body = [];
    if (t === 'basic') {
      body.push(h('div', { class: 'grid' }, [
        field('Benutzername', text('username'), undefined, true),
        field('Passwort', secretInput('password'), undefined, !stored.password),
      ]));
    } else if (t === 'bearerToken') {
      body.push(field('Bearer Token', secretInput('bearerToken'), undefined, !stored.bearerToken));
    }
    if (t === 'customHeaders' || (draft.customHeaders && draft.customHeaders.length)) {
      const headers = (draft.customHeaders = draft.customHeaders || []);
      body.push(h('div', { class: 'headers' }, [
        h('div', { class: 'label', text: t === 'customHeaders' ? 'Header' : 'Zusätzliche Header' }),
        ...headers.map((hd, i) =>
          h('div', { class: 'header-row' }, [
            h('input', { type: 'text', value: hd.name || '', placeholder: 'X-API-Key', 'aria-label': 'Header-Name', spellcheck: 'false',
              oninput: (e) => {
                const old = hd.name;
                hd.name = e.target.value.trim();
                if (old && secrets.headers[old] !== undefined) { secrets.headers[hd.name] = secrets.headers[old]; delete secrets.headers[old]; }
              } }),
            h('label', { class: 'check small' }, [
              h('input', { type: 'checkbox', checked: hd.secret !== false, onchange: (e) => { hd.secret = e.target.checked; if (hd.secret) delete hd.value; render(); } }),
              'geheim',
            ]),
            hd.secret !== false
              ? secretInput('header', hd)
              : h('input', { type: 'text', value: hd.value || '', placeholder: 'Wert', 'aria-label': 'Header-Wert', oninput: (e) => (hd.value = e.target.value) }),
            h('button', { type: 'button', class: 'icon', title: 'Header entfernen', 'aria-label': 'Header entfernen',
              onclick: () => { headers.splice(i, 1); delete secrets.headers[hd.name]; render(); }, text: '✕' }),
          ])),
        h('button', { type: 'button', class: 'link', onclick: () => { headers.push({ name: '', secret: true }); render(); }, text: '+ Header hinzufügen' }),
      ]));
    }
    return section('Authentifizierung', [
      segmented('authenticationType', [
        { value: 'none', label: 'Keine' },
        { value: 'basic', label: 'Basic' },
        { value: 'bearerToken', label: 'Bearer Token' },
        { value: 'customHeaders', label: 'Eigene Header' },
      ]),
      ...body,
    ], 'Passwörter, Tokens und geheime Header werden ausschließlich im sicheren Speicher von VS Code abgelegt – nie in den Einstellungen.');
  }

  function fileField(label, key) {
    return field(label, h('div', { class: 'file' }, [
      text(`tls.${key}`, { placeholder: 'Pfad zur PEM-Datei' }),
      h('button', { type: 'button', class: 'btn', onclick: () => send({ type: 'pickFile', field: key }), text: 'Auswählen …' }),
    ]));
  }

  function tlsSection() {
    const tls = sub('tls');
    const https = /^https:/i.test(draft.baseUrl || '');
    return section('TLS', [
      h('label', { class: 'check' }, [
        h('input', { type: 'checkbox', checked: tls.rejectUnauthorized !== false, onchange: (e) => { tls.rejectUnauthorized = e.target.checked ? undefined : false; render(); } }),
        'Server-Zertifikat prüfen (empfohlen)',
      ]),
      tls.rejectUnauthorized === false ? h('p', { class: 'warn', text: 'Zertifikatsprüfung deaktiviert – nur für lokale Testcluster.' }) : undefined,
      fileField('Eigene CA (optional)', 'caFile'),
      h('div', { class: 'grid' }, [fileField('Client-Zertifikat (mTLS)', 'clientCertFile'), fileField('Client-Schlüssel (mTLS)', 'clientKeyFile')]),
    ], https ? undefined : 'Gilt nur für https://-URLs.');
  }

  // ---- collect & validate ----
  function collect() {
    const errors = [];
    const d = JSON.parse(JSON.stringify(draft));
    for (const path of Object.keys(mapText)) {
      const [root] = path.split('.');
      if ((root === 'cmf' && d.backendType !== 'cmf-rest-sql') || (root === 'gateway' && d.backendType !== 'flink-sql-gateway')) continue;
      const r = parseMap(mapText[path], path);
      if (r.error) errors.push(r.error);
      else {
        const parts = path.split('.');
        d[parts[0]] = d[parts[0]] || {};
        if (Object.keys(r.map).length) d[parts[0]][parts[1]] = r.map;
        else delete d[parts[0]][parts[1]];
      }
    }
    if (d.backendType === 'cmf-rest-sql') delete d.gateway;
    else delete d.cmf;
    if (d.tls) {
      for (const k of Object.keys(d.tls)) if (d.tls[k] === undefined || d.tls[k] === '') delete d.tls[k];
      if (!Object.keys(d.tls).length) delete d.tls;
    }
    const t = d.authenticationType || 'none';
    if (t !== 'basic') delete d.username;
    d.customHeaders = (d.customHeaders || []).filter((x) => x.name);
    if (!d.customHeaders.length) delete d.customHeaders;
    if (!d.name) errors.push('Name fehlt.');
    else if (existingNames.includes(d.name)) errors.push(`Eine Verbindung „${d.name}“ existiert bereits.`);
    if (!d.baseUrl) errors.push('Basis-URL fehlt.');
    if (d.backendType === 'cmf-rest-sql' && (!d.cmf || !d.cmf.environment || !d.cmf.computePool)) errors.push('CMF Environment und Compute Pool sind Pflichtfelder.');
    const s = {};
    if (t === 'basic' && secrets.password) s.password = secrets.password;
    if (t === 'bearerToken' && secrets.bearerToken) s.bearerToken = secrets.bearerToken;
    const hs = {};
    for (const hd of d.customHeaders || []) if (hd.secret !== false && secrets.headers[hd.name]) hs[hd.name] = secrets.headers[hd.name];
    if (Object.keys(hs).length) s.headers = hs;
    return { draft: d, secrets: s, errors };
  }

  function act(type) {
    const c = collect();
    if (c.errors.length) {
      result = { ok: false, message: c.errors.join(' ') };
      render();
      return;
    }
    send({ type, draft: c.draft, secrets: c.secrets });
  }

  function footer() {
    return h('footer', {}, [
      result ? h('div', { class: `result ${result.ok ? 'ok' : 'err'}`, role: result.ok ? 'status' : 'alert' }, [
        h('span', { class: 'dot' }), h('span', { class: 'msg', text: result.message }),
        ...(result.warnings || []).map((w) => h('div', { class: 'warn small', text: `⚠ ${w}` })),
      ]) : undefined,
      h('div', { class: 'actions' }, [
        h('button', { type: 'button', class: 'btn', disabled: !!busy, onclick: () => act('test') }, [busy === 'test' ? h('span', { class: 'spinner' }) : undefined, 'Verbindung testen']),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn', onclick: () => send({ type: 'cancel' }), text: 'Abbrechen' }),
        h('button', { type: 'button', class: 'btn primary', disabled: !!busy, onclick: () => act('save') }, [busy === 'save' ? h('span', { class: 'spinner' }) : undefined, 'Speichern']),
      ]),
    ]);
  }

  function render() {
    if (!draft) {
      app.replaceChildren(h('p', { class: 'note', text: 'Lade …' }));
      return;
    }
    const scroll = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
    app.replaceChildren(
      h('header', {}, [
        h('div', { class: 'logo', text: '◆' }),
        h('div', {}, [
          h('h1', { text: mode === 'edit' ? `Verbindung bearbeiten` : 'Neue Verbindung' }),
          h('p', { class: 'sub', text: mode === 'edit' ? draft.name : 'CMF REST SQL oder Apache Flink SQL Gateway' }),
        ]),
      ]),
      h('form', { onsubmit: (e) => { e.preventDefault(); act('save'); } }, [generalSection(), backendSection(), authSection(), tlsSection()]),
      footer(),
    );
    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
  }

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'init') {
      draft = m.draft;
      stored = m.storedSecrets;
      mode = m.mode;
      existingNames = m.existingNames;
      result = undefined;
    } else if (m.type === 'busy') {
      busy = m.action;
      result = undefined;
    } else if (m.type === 'result') {
      busy = undefined;
      result = { ok: !!m.ok, message: String(m.message), warnings: Array.isArray(m.warnings) ? m.warnings.map(String) : [] };
    } else if (m.type === 'file' && draft) {
      setPath(`tls.${m.field}`, String(m.path));
    } else {
      return;
    }
    render();
  });

  render();
  send({ type: 'ready' });
})();
