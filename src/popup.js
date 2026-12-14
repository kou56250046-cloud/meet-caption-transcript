// 拡張のポップアップ。録音の種類を選んで録音の画面を開く。録音中は経過時間と停止。以前の字幕記録の保存・削除。
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const MODE_LABEL = { tab: 'このタブ', pc: 'PC の音', mic: 'マイクだけ' };

  let tick = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const pad = (n) => String(n).padStart(2, '0');
  function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
  }

  function note(text) {
    $('note').textContent = text || '';
    $('note').hidden = !text;
  }

  // ---- 録音 ----

  async function renderRec() {
    clearInterval(tick);
    // 録音の画面が閉じられていたら、残った印を先に片付けてもらう
    await chrome.runtime.sendMessage({ type: 'rec-cleanup' }).catch(() => {});
    const { recState: rs } = await chrome.storage.local.get('recState');
    const hero = $('hero');
    $('modes').hidden = !!rs;
    $('recActs').hidden = !rs;
    if (!rs) {
      hero.dataset.state = 'idle';
      $('status').textContent = '録音していません';
      return;
    }
    if (rs.phase === 'finishing') {
      hero.dataset.state = 'idle';
      $('status').textContent = '文字起こしを仕上げています';
      $('stopRec').hidden = true;
      return;
    }
    hero.dataset.state = 'rec';
    $('stopRec').hidden = false;
    const show = () => { $('status').textContent = `録音中 ${elapsed(Date.now() - rs.startedAt)}・${MODE_LABEL[rs.mode] || ''}`; };
    show();
    tick = setInterval(show, 1000);
  }

  for (const b of document.querySelectorAll('.mode')) {
    b.onclick = async () => {
      note('');
      const mode = b.dataset.mode;
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (mode === 'tab' && !tab) {
        note('録音するタブが見つかりません');
        return;
      }
      // tabCapture の許可は「ポップアップを開いたタブ」に付く。ID は録音の画面から background が取る
      const r = await chrome.runtime.sendMessage({ type: 'rec-open', mode, tabId: tab && tab.id, title: tab && tab.title });
      if (!r || !r.ok) note('録音の画面を開けませんでした: ' + (r && r.error || '不明'));
      else window.close();
    };
  }

  $('openRec').onclick = async () => {
    const { recState: rs } = await chrome.storage.local.get('recState');
    if (rs) await chrome.windows.update(rs.windowId, { focused: true }).catch(() => {});
    window.close();
  };

  $('stopRec').onclick = async () => {
    $('stopRec').disabled = true;
    await chrome.runtime.sendMessage({ type: 'rec-stop' }).catch(() => {});
    setTimeout(() => { $('stopRec').disabled = false; renderRec(); }, 800);
  };

  $('openTranscribe').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('src/transcribe.html') });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.recState) renderRec();
  });

  // ---- 以前の字幕記録（保存と削除だけ） ----

  async function save(key, btn) {
    btn.disabled = true;
    const r = await chrome.runtime.sendMessage({ type: 'save', key });
    btn.disabled = false;
    btn.textContent = r && r.ok ? '保存しました' : '失敗: ' + (r && r.error || '不明');
    if (r && r.ok) btn.classList.add('done');
    setTimeout(() => {
      btn.classList.remove('done');
      btn.textContent = '保存';
    }, 2000);
    await renderList();
  }

  function item(key, s) {
    const li = el('li');
    const d = new Date(s.startedAt);
    const date = el('div', 'date');
    date.append(el('b', null, `${d.getMonth() + 1}/${d.getDate()}`), el('span', null, `${pad(d.getHours())}:${pad(d.getMinutes())}`));

    const body = el('div', 'body');
    const title = el('div', 'title', s.title || s.code || 'Google Meet');
    title.title = title.textContent;
    const meta = el('div', 'meta');
    meta.append(el('span', null, `${s.entries.length} 件`));
    if (s.saved) meta.append(el('span', 'pill saved', '保存済み'));
    else meta.append(el('span', 'pill unsaved', '未保存'));

    const acts = el('div', 'acts');
    const sv = el('button', 'save', '保存');
    sv.type = 'button';
    sv.onclick = () => save(key, sv);
    const del = el('button', 'danger', '削除');
    del.type = 'button';
    del.onclick = async () => {
      if (!del.classList.contains('armed')) {
        del.classList.add('armed');
        del.textContent = 'もう一度で削除';
        setTimeout(() => {
          del.classList.remove('armed');
          del.textContent = '削除';
        }, 3000);
        return;
      }
      await chrome.storage.local.remove(key);
      await renderList();
    };
    acts.append(sv, del);
    body.append(title, meta, acts);
    li.append(date, body);
    return li;
  }

  async function renderList() {
    const all = await chrome.storage.local.get(null);
    const sessions = Object.keys(all)
      .filter((k) => k.startsWith('s:'))
      .map((k) => ({ key: k, s: all[k] }))
      .sort((a, b) => b.s.startedAt - a.s.startedAt);
    $('list').replaceChildren(...sessions.map(({ key, s }) => item(key, s)));
    $('records').hidden = sessions.length === 0;
    $('total').textContent = sessions.length ? String(sessions.length) : '';
  }

  renderRec();
  renderList();
})();
