'use strict';

// ===== MIDI コントローラー対応（Web MIDI API）=====
// ブラウザ（Chrome / Edge）から USB MIDI コントローラーを直接読み取り、画面のフェーダー・ボタンを動かす。
// 設定（デバイス・割り当て）はこのブラウザに保存される。
//
// 割り当て（map）: { key, type:'cc'|'note'|'pb', ch, num, target:{ kind:'in'|'out'|'bank', slot, action } }
//   action: level | mute | solo | bankPrev | bankNext
//   kind 'in' の slot はバンク内の位置（8ch バンク時は 0–7、16ch 時は 0–15）

const Midi = (() => {
  const STORE_KEY = 'v160hd-mixer.midi.v1';
  const PICKUP_EPS = 0.025;
  const FEEDBACK_HOLD_MS = 250;

  const PRESETS = {
    nanokontrol2: {
      label: 'KORG nanoKONTROL2（8ch × 2バンク）',
      bankSize: 8,
      pickup: true,
      feedback: false,
      maps: [
        ...range(8).map((i) => m('cc', 0, i, 'in', i, 'level')),
        ...range(8).map((i) => m('cc', 0, 32 + i, 'in', i, 'solo')),
        ...range(8).map((i) => m('cc', 0, 48 + i, 'in', i, 'mute')),
        m('cc', 0, 58, 'bank', 0, 'bankPrev'),
        m('cc', 0, 59, 'bank', 0, 'bankNext'),
      ],
    },
    mcu: {
      label: 'Mackie Control 互換（X-Touch / iCON など・モーターフェーダー対応）',
      bankSize: 8,
      pickup: false,
      feedback: true,
      maps: [
        ...range(8).map((i) => m('pb', i, 0, 'in', i, 'level')),
        m('pb', 8, 0, 'out', 0, 'level'),
        ...range(8).map((i) => m('note', 0, 8 + i, 'in', i, 'solo')),
        ...range(8).map((i) => m('note', 0, 16 + i, 'in', i, 'mute')),
        m('note', 0, 46, 'bank', 0, 'bankPrev'),
        m('note', 0, 47, 'bank', 0, 'bankNext'),
      ],
    },
    cc16: {
      label: '汎用 16ch（CC 1–16 = CH 1–16 フェーダー）',
      bankSize: 16,
      pickup: true,
      feedback: false,
      maps: range(16).map((i) => m('cc', 0, 1 + i, 'in', i, 'level')),
    },
  };

  function range(n) {
    return Array.from({ length: n }, (_, i) => i);
  }
  function m(type, ch, num, kind, slot, action) {
    return { key: keyOf(type, ch, num), type, ch, num, target: { kind, slot, action } };
  }
  function keyOf(type, ch, num) {
    return type === 'pb' ? `pb:${ch}` : `${type}:${ch}:${num}`;
  }

  // ---------- 設定 ----------
  let cfg = load();
  function load() {
    const def = { inputName: '', outputName: '', bankSize: 8, pickup: true, feedback: true, maps: [] };
    try {
      return Object.assign(def, JSON.parse(localStorage.getItem(STORE_KEY) || '{}'));
    } catch (_) {
      return def;
    }
  }
  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(cfg));
    } catch (_) {
      /* 保存できない環境でも動作は続ける */
    }
  }

  // ---------- 実行時の状態 ----------
  let access = null;
  let input = null;
  let output = null;
  let bankOffset = 0;
  let learnTarget = null; // { kind, index, action } 画面上でクリックされた対象
  let learning = false;
  const pickup = new Map(); // map.key -> { picked, last }
  const lastRx = new Map(); // map.key -> 受信時刻
  let applying = false; // MIDI 由来の変更を反映中
  let lastMsgText = '';

  const $ = (s) => document.querySelector(s);

  // ---------- デバイス ----------
  async function init() {
    if (!navigator.requestMIDIAccess) {
      renderDialog();
      return;
    }
    try {
      access = await navigator.requestMIDIAccess({ sysex: false });
      access.onstatechange = () => {
        bindPorts();
        renderDialog();
      };
      bindPorts();
    } catch (e) {
      access = null;
      lastMsgText = `MIDI を使えません: ${e.message}`;
    }
    renderDialog();
    renderBank();
  }

  function findPort(map, name) {
    if (!name) return null;
    for (const p of map.values()) if (p.name === name && p.state !== 'disconnected') return p;
    return null;
  }

  function bindPorts() {
    if (!access) return;
    const newIn = findPort(access.inputs, cfg.inputName);
    if (newIn !== input) {
      if (input) input.onmidimessage = null;
      input = newIn;
      if (input) input.onmidimessage = onMidiMessage;
    }
    output = findPort(access.outputs, cfg.outputName);
    renderBank();
    if (output) sendAllFeedback();
  }

  // ---------- 受信 ----------
  function onMidiMessage(ev) {
    const d = ev.data;
    if (!d || d.length < 2) return;
    const status = d[0] & 0xf0;
    const ch = d[0] & 0x0f;
    let type, num, pos, press;
    if (status === 0xb0) {
      type = 'cc';
      num = d[1];
      pos = (d[2] ?? 0) / 127;
      press = (d[2] ?? 0) > 0;
    } else if (status === 0x90 || status === 0x80) {
      type = 'note';
      num = d[1];
      press = status === 0x90 && (d[2] ?? 0) > 0;
      pos = press ? 1 : 0;
    } else if (status === 0xe0) {
      type = 'pb';
      num = 0;
      pos = ((d[1] & 0x7f) | ((d[2] & 0x7f) << 7)) / 16383;
      press = true;
    } else {
      return;
    }
    const key = keyOf(type, ch, num);
    lastMsgText = `${describeKey(key)}  値 ${type === 'pb' ? Math.round(pos * 16383) : d[2] ?? ''}`;
    flashActivity();
    const mon = $('#midiMonitor');
    if (mon) mon.textContent = lastMsgText;

    if (learning) {
      if (learnTarget && (type !== 'note' || press)) learn(type, ch, num);
      return;
    }

    const map = cfg.maps.find((x) => x.key === key);
    if (!map) return;
    const t = map.target;

    if (t.kind === 'bank') {
      if (press) changeBank(t.action === 'bankNext' ? 1 : -1);
      return;
    }
    const v = viewFor(t);
    if (!v) return;
    const chState = channelOf(v);
    if (!chState) return;

    if (t.action === 'level') {
      if (type === 'note') return;
      lastRx.set(map.key, performance.now());
      const cur = dbToPos(levelToDb(chState.level));
      if (cfg.pickup) {
        const st = pickup.get(map.key) || { picked: false, last: null };
        pickup.set(map.key, st);
        if (!st.picked) {
          const crossed = st.last != null && (st.last - cur) * (pos - cur) <= 0;
          if (Math.abs(pos - cur) <= PICKUP_EPS || crossed) {
            st.picked = true;
          } else {
            st.last = pos;
            markWaiting(v, pos > cur ? 'down' : 'up');
            return;
          }
        }
        markWaiting(v, null);
      }
      applying = true;
      try {
        setLevel(v, dbToLevel(posToDb(pos)));
      } finally {
        applying = false;
      }
    } else if (press && (t.action === 'mute' || t.action === 'solo')) {
      if (t.action === 'solo' && v.kind === 'out') return;
      (t.action === 'mute' ? v.mute : v.solo).click();
    }
  }

  function viewFor(t) {
    if (t.kind === 'in') {
      const idx = t.slot + (cfg.bankSize === 8 ? bankOffset : 0);
      return stripViews.find((v) => v.kind === 'in' && v.index === idx) || null;
    }
    if (t.kind === 'out') return stripViews.filter((v) => v.kind === 'out')[t.slot] || null;
    return null;
  }

  // ---------- ピックアップ（ソフトテイクオーバー）----------
  function resetPickupFor(v) {
    for (const map of cfg.maps) {
      if (map.target.action === 'level' && viewFor(map.target) === v) {
        pickup.delete(map.key);
      }
    }
  }
  function markWaiting(v, dir) {
    v.el.classList.toggle('midi-wait', !!dir);
    v.el.dataset.midiWait = dir === 'up' ? '▲ MIDIフェーダーを上げて合わせる' : dir === 'down' ? '▼ MIDIフェーダーを下げて合わせる' : '';
    v.fader.title = v.el.dataset.midiWait;
  }

  // ---------- 画面側の変化 → ピックアップ解除・フィードバック ----------
  const dirty = new Set();
  let flushScheduled = false;
  function changed(v) {
    if (!applying) {
      // 画面や本体側で値が変わったので、物理フェーダーは合わせ直しが必要
      if (cfg.pickup) {
        resetPickupFor(v);
      }
    }
    if (!output || !cfg.feedback) return;
    dirty.add(v);
    if (!flushScheduled) {
      flushScheduled = true;
      requestAnimationFrame(() => {
        flushScheduled = false;
        for (const x of dirty) sendFeedback(x);
        dirty.clear();
      });
    }
  }

  function sendFeedback(v) {
    if (!output || !cfg.feedback) return;
    const chState = channelOf(v);
    if (!chState) return;
    const now = performance.now();
    for (const map of cfg.maps) {
      const t = map.target;
      if (t.kind === 'bank' || viewFor(t) !== v) continue;
      try {
        if (t.action === 'level') {
          // 自分が動かしている最中のモーターフェーダーには送らない（引っ張り合い防止）
          if (now - (lastRx.get(map.key) || 0) < FEEDBACK_HOLD_MS) continue;
          const pos = dbToPos(levelToDb(chState.level));
          if (map.type === 'pb') {
            const val = Math.round(pos * 16383);
            output.send([0xe0 | map.ch, val & 0x7f, (val >> 7) & 0x7f]);
          } else if (map.type === 'cc') {
            output.send([0xb0 | map.ch, map.num, Math.round(pos * 127)]);
          }
        } else if (t.action === 'mute' || t.action === 'solo') {
          const on = !!chState[t.action];
          if (map.type === 'note') output.send([0x90 | map.ch, map.num, on ? 127 : 0]);
          else if (map.type === 'cc') output.send([0xb0 | map.ch, map.num, on ? 127 : 0]);
        }
      } catch (_) {
        /* 出力デバイスが外れた等 */
      }
    }
  }

  function sendAllFeedback() {
    for (const v of stripViews) sendFeedback(v);
  }

  // ---------- バンク ----------
  function changeBank(dir) {
    if (cfg.bankSize !== 8) return;
    const next = Math.max(0, Math.min(8, bankOffset + dir * 8));
    if (next === bankOffset) return;
    bankOffset = next;
    pickup.clear();
    stripViews.forEach((v) => markWaiting(v, null));
    renderBank();
    sendAllFeedback();
    // 画面が狭いときは操作対象のバンクが見えるようにスクロール
    const first = stripViews.find((v) => v.kind === 'in' && v.index === (dir > 0 ? bankOffset + 7 : bankOffset));
    if (first) first.el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }

  function renderBank() {
    const box = $('#midiBank');
    if (!box) return;
    const active = !!input;
    box.hidden = !active;
    $('#midiBtn').classList.toggle('on', active);
    const label = cfg.bankSize === 8 ? `CH ${bankOffset + 1}–${bankOffset + 8}` : 'CH 1–16';
    $('#bankLabel').textContent = label;
    $('#bankPrev').disabled = cfg.bankSize !== 8 || bankOffset === 0;
    $('#bankNext').disabled = cfg.bankSize !== 8 || bankOffset === 8;
    for (const v of stripViews) {
      if (v.kind !== 'in') continue;
      const inBank = active && (cfg.bankSize === 16 || (v.index >= bankOffset && v.index < bankOffset + 8));
      v.el.classList.toggle('in-bank', inBank);
    }
  }

  // ---------- MIDI ラーン ----------
  function startLearn() {
    learning = true;
    learnTarget = null;
    document.body.classList.add('midi-learn');
    showLearnBanner();
  }
  function stopLearn() {
    learning = false;
    learnTarget = null;
    document.body.classList.remove('midi-learn');
    document.querySelectorAll('.learn-target').forEach((e) => e.classList.remove('learn-target'));
    hideBanner();
    renderDialog();
  }
  function showLearnBanner(extra = '') {
    const b = $('#banner');
    b.hidden = false;
    b.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = `MIDIラーン中: ①画面のフェーダー / M / S / バンク◀▶をクリック → ②コントローラーを動かす　${extra}`;
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = 'ラーン終了';
    btn.style.marginLeft = '12px';
    btn.onclick = stopLearn;
    b.append(span, btn);
  }

  // 画面クリックを横取りしてラーン対象にする
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!learning) return;
      const el = e.target;
      if (el.closest('#banner') || el.closest('dialog')) return;
      let target = null;
      let node = null;
      if ((node = el.closest('#bankPrev'))) target = { kind: 'bank', action: 'bankPrev' };
      else if ((node = el.closest('#bankNext'))) target = { kind: 'bank', action: 'bankNext' };
      else {
        const stripEl = el.closest('.strip');
        const v = stripEl && stripViews.find((x) => x.el === stripEl);
        if (v) {
          if ((node = el.closest('.mute'))) target = { view: v, action: 'mute' };
          else if ((node = el.closest('.solo'))) target = { view: v, action: 'solo' };
          else if ((node = el.closest('.fader-area'))) target = { view: v, action: 'level' };
        }
      }
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      document.querySelectorAll('.learn-target').forEach((x) => x.classList.remove('learn-target'));
      node.classList.add('learn-target');
      learnTarget = target;
      showLearnBanner(`→ 「${describeTarget(toMapTarget(target))}」を選択中。コントローラーを動かしてください`);
    },
    true,
  );
  document.addEventListener(
    'click',
    (e) => {
      if (learning && !e.target.closest('#banner') && !e.target.closest('dialog')) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  document.addEventListener('keydown', (e) => {
    if (learning && e.key === 'Escape') stopLearn();
  });

  function toMapTarget(lt) {
    if (lt.kind === 'bank') return { kind: 'bank', slot: 0, action: lt.action };
    const v = lt.view;
    if (v.kind === 'out') {
      const outs = stripViews.filter((x) => x.kind === 'out');
      return { kind: 'out', slot: outs.indexOf(v), action: lt.action };
    }
    if (cfg.bankSize === 8) {
      // クリックした CH のバンクに切り替え、バンク内の位置として登録
      const wantOffset = v.index >= 8 ? 8 : 0;
      if (wantOffset !== bankOffset) {
        bankOffset = wantOffset;
        renderBank();
      }
      return { kind: 'in', slot: v.index % 8, action: lt.action };
    }
    return { kind: 'in', slot: v.index, action: lt.action };
  }

  function learn(type, ch, num) {
    if (learnTarget.action === 'level' && type === 'note') return; // ノートではフェーダーは動かせない
    const target = toMapTarget(learnTarget);
    const key = keyOf(type, ch, num);
    cfg.maps = cfg.maps.filter(
      (x) => x.key !== key && !(x.target.kind === target.kind && x.target.slot === target.slot && x.target.action === target.action),
    );
    cfg.maps.push({ key, type, ch, num, target });
    save();
    pickup.delete(key);
    document.querySelectorAll('.learn-target').forEach((x) => x.classList.remove('learn-target'));
    learnTarget = null;
    showLearnBanner(`✔ ${describeKey(key)} →「${describeTarget(target)}」を登録しました。続けて次の対象をクリックできます`);
  }

  // ---------- 表示用 ----------
  function describeKey(key) {
    const [type, ch, num] = key.split(':');
    const c = Number(ch) + 1;
    if (type === 'pb') return `ピッチベンド ch${c}`;
    if (type === 'cc') return `CC ${num} ch${c}`;
    return `ノート ${num} ch${c}`;
  }
  function describeTarget(t) {
    if (t.kind === 'bank') return t.action === 'bankNext' ? 'バンク ▶' : 'バンク ◀';
    const act = { level: 'フェーダー', mute: 'MUTE', solo: 'SOLO' }[t.action];
    if (t.kind === 'out') {
      const outs = stripViews.filter((x) => x.kind === 'out');
      const v = outs[t.slot];
      return `${v ? $('.name-view', v.el)?.textContent || 'OUT' : 'OUT ' + (t.slot + 1)} ${act}`;
    }
    if (cfg.bankSize === 8) return `バンク内 ${t.slot + 1} 番 (CH ${t.slot + 1} / ${t.slot + 9}) ${act}`;
    return `CH ${t.slot + 1} ${act}`;
  }

  let actTimer = null;
  function flashActivity() {
    const dot = $('#midiDot');
    if (!dot) return;
    dot.classList.add('rx');
    clearTimeout(actTimer);
    actTimer = setTimeout(() => dot.classList.remove('rx'), 120);
  }

  // ---------- 設定ダイアログ ----------
  function renderDialog() {
    const dlg = $('#midiDialog');
    if (!dlg) return;
    const supported = !!navigator.requestMIDIAccess;
    $('#midiUnsupported').hidden = supported && !!access;
    if (!supported) $('#midiUnsupported').textContent = 'このブラウザは MIDI に対応していません。Google Chrome か Microsoft Edge で開いてください。';
    else if (!access) $('#midiUnsupported').textContent = lastMsgText || 'MIDI の使用が許可されていません。アドレスバーのサイト設定で MIDI を許可してください。';

    fillPorts($('#midiIn'), access ? access.inputs : null, cfg.inputName);
    fillPorts($('#midiOut'), access ? access.outputs : null, cfg.outputName);
    $('#midiBankSize').value = String(cfg.bankSize);
    $('#midiPickup').checked = !!cfg.pickup;
    $('#midiFeedback').checked = !!cfg.feedback;
    $('#midiMonitor').textContent = lastMsgText || '（まだ受信していません）';

    const list = $('#midiMaps');
    list.innerHTML = '';
    if (!cfg.maps.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '割り当てなし（プリセットを適用するか、MIDIラーンで登録してください）';
      list.appendChild(li);
    }
    const order = { level: 0, mute: 1, solo: 2, bankPrev: 3, bankNext: 4 };
    const sorted = cfg.maps.slice().sort((a, b) => {
      const ka = a.target.kind === 'bank' ? 2 : a.target.kind === 'out' ? 1 : 0;
      const kb = b.target.kind === 'bank' ? 2 : b.target.kind === 'out' ? 1 : 0;
      return ka - kb || order[a.target.action] - order[b.target.action] || a.target.slot - b.target.slot;
    });
    for (const map of sorted) {
      const li = document.createElement('li');
      const a = document.createElement('span');
      a.textContent = describeKey(map.key);
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      arrow.textContent = '→';
      const b = document.createElement('span');
      b.textContent = describeTarget(map.target);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.textContent = '✕';
      del.title = '削除';
      del.onclick = () => {
        cfg.maps = cfg.maps.filter((x) => x !== map);
        save();
        renderDialog();
      };
      li.append(a, arrow, b, del);
      list.appendChild(li);
    }
  }

  function fillPorts(sel, ports, current) {
    sel.innerHTML = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '（使わない）';
    sel.appendChild(none);
    const names = new Set();
    if (ports) for (const p of ports.values()) names.add(p.name);
    if (current && !names.has(current)) names.add(current);
    for (const n of names) {
      const o = document.createElement('option');
      o.value = n;
      o.textContent = ports && [...ports.values()].some((p) => p.name === n) ? n : `${n}（未接続）`;
      sel.appendChild(o);
    }
    sel.value = current || '';
  }

  function bindDialog() {
    const dlg = $('#midiDialog');
    $('#midiBtn').onclick = () => {
      renderDialog();
      dlg.showModal();
    };
    $('#midiIn').onchange = (e) => {
      cfg.inputName = e.target.value;
      // 同名の出力があれば自動で選ぶ（モーターフェーダー / LED 用）
      if (access && !cfg.outputName) {
        const base = cfg.inputName.replace(/\s*(in|input|入力)\b.*$/i, '');
        for (const p of access.outputs.values()) {
          if (base && p.name.startsWith(base)) {
            cfg.outputName = p.name;
            break;
          }
        }
      }
      save();
      bindPorts();
      renderDialog();
    };
    $('#midiOut').onchange = (e) => {
      cfg.outputName = e.target.value;
      save();
      bindPorts();
    };
    $('#midiBankSize').onchange = (e) => {
      cfg.bankSize = Number(e.target.value) === 16 ? 16 : 8;
      bankOffset = 0;
      pickup.clear();
      save();
      renderBank();
      renderDialog();
    };
    $('#midiPickup').onchange = (e) => {
      cfg.pickup = e.target.checked;
      pickup.clear();
      stripViews.forEach((v) => markWaiting(v, null));
      save();
    };
    $('#midiFeedback').onchange = (e) => {
      cfg.feedback = e.target.checked;
      save();
      if (cfg.feedback) sendAllFeedback();
    };
    $('#midiApplyPreset').onclick = () => {
      const p = PRESETS[$('#midiPreset').value];
      if (!p) return;
      if (cfg.maps.length && !confirm('今の割り当てを消して、プリセットに置き換えますか？')) return;
      cfg.bankSize = p.bankSize;
      cfg.pickup = p.pickup;
      cfg.feedback = p.feedback;
      cfg.maps = JSON.parse(JSON.stringify(p.maps));
      bankOffset = 0;
      pickup.clear();
      save();
      renderBank();
      renderDialog();
      sendAllFeedback();
    };
    $('#midiClear').onclick = () => {
      if (!cfg.maps.length || !confirm('割り当てをすべて削除しますか？')) return;
      cfg.maps = [];
      save();
      renderDialog();
    };
    $('#midiLearn').onclick = () => {
      dlg.close();
      startLearn();
    };
    $('#bankPrev').onclick = () => !learning && changeBank(-1);
    $('#bankNext').onclick = () => !learning && changeBank(1);

    const presetSel = $('#midiPreset');
    for (const [id, p] of Object.entries(PRESETS)) {
      const o = document.createElement('option');
      o.value = id;
      o.textContent = p.label;
      presetSel.appendChild(o);
    }
  }

  bindDialog();
  init();

  return {
    changed,
    afterBuild() {
      renderBank();
      sendAllFeedback();
    },
  };
})();
