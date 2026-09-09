// ===== トークン管理 =====
// GAS側の共有トークン（合言葉）。このファイルには値を直接書かず、
// 初回訪問時にユーザーが入力してブラウザのlocalStorageにのみ保存する。
const TOKEN_STORAGE_KEY = 'attendance_app_token';

function getStoredToken() {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

function ensureToken() {
  let token = getStoredToken();
  while (!token) {
    token = window.prompt('アクセスコードを入力してください（初回のみ）');
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
      token = token.trim();
    }
  }
  return token;
}

function resetToken() {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  location.reload();
}

// ===== API呼び出し =====
// Content-Typeをtext/plainにすることで、CORSプリフライト(OPTIONS)を回避する
// （application/jsonにするとGASのWebアプリでは正しく処理できない）。
async function callApi(action, payload) {
  const token = ensureToken();
  const response = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ token: token, action: action }, payload)),
  });
  const json = await response.json();
  if (json.error) {
    if (json._httpStatus === 401) {
      // トークンが間違っている場合は再入力させる
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
    throw new Error(json.error);
  }
  // 直近の呼び出しに付随した情報（使用モデル等）。result の形は変えずに別途保持する
  lastMeta = json.meta || null;
  return json.result;
}

// 直近の callApi が返した meta（extractForPreview では使用モデルが入る）
var lastMeta = null;

/**
 * 使用したモデルを人が読める短い名前にする。
 * どのモデルが答えたかで結果の信頼度が変わるため、画面に必ず出す。
 */
function describeModel(meta) {
  if (!meta) return '';
  if (meta.backend === 'dummy') return 'ダミーデータ';
  if (meta.backend === 'claude') return 'Claude';
  var m = meta.model_used;
  if (!m) return '不明';
  // "gemini:gemini-3.5-flash" のようなプロバイダー接頭辞を落とす
  var name = m.indexOf(':') >= 0 ? m.slice(m.indexOf(':') + 1) : m;
  return name;
}

/** そのモデルの結果をそのまま信用してよいか。信用度の低い経路では注意を促す */
function isPrimaryModel(meta) {
  return !!(meta && meta.model_used && meta.model_used.indexOf('gemini-3.5-flash') >= 0
    && meta.model_used.indexOf('flash-lite') < 0);
}

// ===== UI ロジック =====
var extractedRows = [];
var currentTargetMonth = '';

var fileInput, dropzone, dropzoneLabel, filenameDisplay;
var locationFileInput, locationDropzone, locationDropzoneLabel, locationFilenameDisplay;

// ===== Googleタイムライン（位置情報）による移動距離推定 =====
// パース済みの「移動」セグメントのみを保持する（滞在セグメントは距離計算に不要）。
// 要素: { start: Date, end: Date, distanceMeters: number }
var locationActivities = null;

/**
 * Googleタイムラインのエクスポート（Timeline.json）から「移動」セグメントだけを
 * 取り出す。フォーマットは semanticSegments 配列で、各要素が visit（滞在）/
 * activity（移動）/ timelinePath のいずれか一つを持つ。activity には
 * distanceMeters （Google側で推定済みの移動距離）が入っている。
 *
 * このフォーマットはGoogle側の仕様変更で過去に一度変わった実績があるため、
 * 想定と異なる構造でも例外を投げずスキップする（壊れたファイルで全体が
 * 止まらないようにするため）。
 */
function extractLocationActivities(data) {
  var segs = (data && data.semanticSegments) || [];
  var result = [];
  for (var i = 0; i < segs.length; i++) {
    var seg = segs[i];
    if (!seg || !seg.activity || typeof seg.activity.distanceMeters !== 'number') continue;
    var start = new Date(seg.startTime);
    var end = new Date(seg.endTime);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) continue;
    result.push({ start: start, end: end, distanceMeters: seg.activity.distanceMeters });
  }
  return result;
}

/**
 * 抽出結果の1行（date: "YYYY-MM-DD", start/end: "HH:MM"、日本時間前提）に対し、
 * その勤務時間帯と重なる「移動」セグメントの距離を合算してkm単位で返す。
 * 位置情報データが未アップロード、または時刻が不正な行は null を返す
 * （0kmとの区別のため。0kmは「データはあるが移動が無かった」ことを表す）。
 */
function computeTravelKmForRow(row) {
  if (!locationActivities || !row.date || !row.start || !row.end) return null;
  var workStart = new Date(row.date + 'T' + row.start + ':00+09:00');
  var workEnd = new Date(row.date + 'T' + row.end + ':00+09:00');
  if (isNaN(workStart.getTime()) || isNaN(workEnd.getTime())) return null;

  var totalMeters = 0;
  for (var i = 0; i < locationActivities.length; i++) {
    var act = locationActivities[i];
    // 区間が少しでも重なっていれば対象にする
    if (act.start < workEnd && act.end > workStart) {
      totalMeters += act.distanceMeters;
    }
  }
  return Math.round(totalMeters / 100) / 10; // km, 小数点1桁
}

/** 位置情報データがあれば、全抽出行に travelKm を計算して付与する */
function applyTravelDistances() {
  if (!locationActivities) return;
  extractedRows.forEach(function (row) {
    row.travelKm = computeTravelKmForRow(row);
  });
}

function updateLocationFilenameDisplay() {
  if (locationFileInput.files.length) {
    locationFilenameDisplay.textContent = '選択中: ' + locationFileInput.files[0].name;
    locationDropzoneLabel.style.display = 'none';
  }
}

function handleLocationFileSelected() {
  if (!locationFileInput.files.length) return;
  updateLocationFilenameDisplay();

  var file = locationFileInput.files[0];
  setStatus('位置情報ファイルを解析しています（ファイルが大きい場合、数秒かかることがあります）...', 'loading');

  var reader = new FileReader();
  reader.onload = function (e) {
    try {
      var data = JSON.parse(e.target.result);
      locationActivities = extractLocationActivities(data);
      if (!locationActivities.length) {
        setStatus('位置情報ファイルを読み込みましたが、移動区間のデータが見つかりませんでした。ファイル形式が想定と異なる可能性があります。', 'warning');
        return;
      }
      setStatus('位置情報ファイルを解析しました（移動区間: ' + locationActivities.length + '件）。', 'success');
      if (extractedRows.length) {
        applyTravelDistances();
        renderPreview(extractedRows);
      }
    } catch (err) {
      locationActivities = null;
      setStatus('位置情報ファイルの解析に失敗しました: ' + err.message, 'error');
    }
  };
  reader.onerror = function () {
    setStatus('位置情報ファイルの読み込みに失敗しました。', 'error');
  };
  reader.readAsText(file, 'utf-8');
}

function setStatus(message, kind) {
  var el = document.getElementById('status');
  el.className = kind || '';
  el.innerHTML = '';
  if (kind === 'loading') {
    var spinner = document.createElement('span');
    spinner.className = 'spinner';
    el.appendChild(spinner);
  }
  el.appendChild(document.createTextNode(message));
}

function updateFilenameDisplay() {
  if (fileInput.files.length) {
    filenameDisplay.textContent = '選択中: ' + fileInput.files[0].name;
    dropzoneLabel.style.display = 'none';
  }
}

function handleUpload() {
  var monthInput = document.getElementById('target-month');

  if (!fileInput.files.length) {
    alert('LINEエクスポートテキストファイルを選択してください。');
    return;
  }
  if (!monthInput.value) {
    alert('対象月を選択してください。');
    return;
  }
  currentTargetMonth = monthInput.value; // "YYYY-MM"

  var reader = new FileReader();
  reader.onload = function (e) {
    var text = e.target.result;
    setStatus('抽出中です（AIが解析しています。数十秒かかることがあります）...', 'loading');
    document.getElementById('extract-button').disabled = true;

    callApi('extractForPreview', { lineExportText: text, targetMonth: currentTargetMonth })
      .then(function (rows) {
        document.getElementById('extract-button').disabled = false;
        extractedRows = rows;
        applyTravelDistances();
        renderPreview(rows);
        var modelName = describeModel(lastMeta);
        var msg = '抽出が完了しました（' + rows.length + '件・使用モデル: ' + modelName + '）。';
        if (lastMeta && lastMeta.backend === 'gateway' && !isPrimaryModel(lastMeta)) {
          // 一次モデルが使えず精度の低い経路に落ちた場合は、その旨をはっきり出す
          msg += '\n※通常より精度の低いモデルで抽出されています。全件を必ず確認してください。';
          setStatus(msg, 'warning');
        } else {
          setStatus(msg + '内容を確認してください。', 'success');
        }
      })
      .catch(function (error) {
        document.getElementById('extract-button').disabled = false;
        setStatus('エラー: ' + error.message, 'error');
      });
  };
  reader.readAsText(fileInput.files[0], 'utf-8');
}

function makeEditableSpan(value, rowIndex, field, className) {
  var span = document.createElement('span');
  span.className = className;
  span.contentEditable = 'true';
  span.textContent = value || '';
  span.addEventListener('blur', function () {
    extractedRows[rowIndex][field] = span.textContent.trim();
  });
  return span;
}

/**
 * 移動距離（travelKm）用の編集可能スパン。数値以外・空欄の入力を許容し、
 * 空欄なら travelKm を null（＝未計算/データなし）に戻す。
 */
function makeEditableTravelSpan(row) {
  var span = document.createElement('span');
  span.className = 'entry-travel-value';
  span.contentEditable = 'true';
  span.textContent = (row.travelKm === undefined || row.travelKm === null) ? '' : String(row.travelKm);
  span.addEventListener('blur', function () {
    var text = span.textContent.trim();
    if (text === '') {
      row.travelKm = null;
    } else {
      var num = Number(text);
      row.travelKm = isNaN(num) ? row.travelKm : num;
    }
    span.textContent = (row.travelKm === undefined || row.travelKm === null) ? '' : String(row.travelKm);
  });
  return span;
}

function renderPreview(rows) {
  var list = document.getElementById('preview-list');
  list.innerHTML = '';

  rows.forEach(function (row, index) {
    var card = document.createElement('div');
    card.className = 'entry-card';

    // 1行目: 日付 + 現場（編集可）
    var row1 = document.createElement('div');
    row1.className = 'entry-row1';

    var dateSpan = document.createElement('span');
    dateSpan.className = 'entry-date';
    dateSpan.textContent = row.date || '';
    row1.appendChild(dateSpan);

    row1.appendChild(makeEditableSpan(row.site, index, 'site', 'entry-site'));

    card.appendChild(row1);

    // 2行目: 始業〜終業（編集可） + 元メッセージを見るボタン（右側）
    var row2 = document.createElement('div');
    row2.className = 'entry-row2';

    var timeSpan = document.createElement('span');
    timeSpan.className = 'entry-time';
    timeSpan.appendChild(makeEditableSpan(row.start, index, 'start', 'entry-start'));
    timeSpan.appendChild(document.createTextNode(' 〜 '));
    timeSpan.appendChild(makeEditableSpan(row.end, index, 'end', 'entry-end'));
    row2.appendChild(timeSpan);

    var detailBox = null;
    if (row.source) {
      var sourceBtn = document.createElement('button');
      sourceBtn.className = 'icon-btn';
      sourceBtn.title = '判断根拠の元メッセージを見る';
      sourceBtn.textContent = '🔍';
      sourceBtn.addEventListener('click', function () {
        detailBox.classList.toggle('visible');
      });
      row2.appendChild(sourceBtn);
    }
    card.appendChild(row2);

    // 3行目: confidenceバッジ + 移動距離（編集可） + 会社ボタン + 戻すボタン
    var row3 = document.createElement('div');
    row3.className = 'entry-row3';

    var badge = document.createElement('span');
    badge.className = 'badge ' + (row.confidence || 'high');
    badge.textContent = row.confidence || '';
    row3.appendChild(badge);

    var travelWrap = document.createElement('span');
    travelWrap.className = 'entry-travel';
    travelWrap.title = '位置情報タイムラインから推定した当日の移動距離（クリックして編集できます）';
    travelWrap.appendChild(document.createTextNode('🚗 '));
    travelWrap.appendChild(makeEditableTravelSpan(row));
    travelWrap.appendChild(document.createTextNode('km'));
    row3.appendChild(travelWrap);

    var iconGroup = document.createElement('span');
    iconGroup.className = 'entry-icons';

    var companyBtn = document.createElement('button');
    companyBtn.type = 'button';
    companyBtn.className = 'icon-btn';
    companyBtn.title = '事業用車で会社のみ往復した場合に、現場名を「会社」・移動距離を10kmに設定します';
    companyBtn.textContent = '🏢会社';
    companyBtn.addEventListener('click', function () {
      if (row._preCompany === undefined) {
        row._preCompany = { site: row.site, travelKm: row.travelKm };
      }
      row.site = '会社';
      row.travelKm = 10;
      renderPreview(extractedRows);
    });
    iconGroup.appendChild(companyBtn);

    var restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'icon-btn';
    restoreBtn.title = '「会社」ボタンを押す前の現場名・移動距離（抽出結果）に戻します';
    restoreBtn.textContent = '↩️戻す';
    restoreBtn.disabled = (row._preCompany === undefined);
    restoreBtn.addEventListener('click', function () {
      if (row._preCompany === undefined) return;
      row.site = row._preCompany.site;
      row.travelKm = row._preCompany.travelKm;
      row._preCompany = undefined;
      renderPreview(extractedRows);
    });
    iconGroup.appendChild(restoreBtn);

    row3.appendChild(iconGroup);
    card.appendChild(row3);

    // notesは短い文言なので常時表示（あれば）
    if (row.notes) {
      var notesEl = document.createElement('div');
      notesEl.className = 'entry-notes';
      notesEl.textContent = row.notes;
      card.appendChild(notesEl);
    }

    // 元メッセージは長くなりうるので折りたたみ表示
    if (row.source) {
      detailBox = document.createElement('div');
      detailBox.className = 'entry-source';
      var label = document.createElement('span');
      label.className = 'source-label';
      label.textContent = '判断根拠となった元のLINE本文';
      var pre = document.createElement('pre');
      pre.textContent = row.source;
      detailBox.appendChild(label);
      detailBox.appendChild(pre);
      card.appendChild(detailBox);
    }

    list.appendChild(card);
  });

  document.getElementById('preview-section').style.display = 'block';
  document.getElementById('preview-section').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function handleCommit() {
  if (!extractedRows.length) {
    alert('抽出結果がありません。');
    return;
  }

  callApi('checkSheetExists', { targetMonth: currentTargetMonth })
    .then(function (result) {
      var message = result.exists
        ? currentTargetMonth + ' のシートは既に存在します。上書きされます。よろしいですか？'
        : '出勤簿シートに書き込みます。よろしいですか？';
      return showConfirmModal(message, result.exists);
    })
    .then(function (confirmed) {
      if (!confirmed) return;
      doCommit();
    })
    .catch(function (error) {
      setStatus('エラー: ' + error.message, 'error');
    });
}

function doCommit() {
  document.getElementById('commit-button').disabled = true;
  showLoadingOverlay('出勤簿に書き込んでいます...');

  callApi('commitToSheet', { confirmedRows: extractedRows, targetMonth: currentTargetMonth })
    .then(function (result) {
      document.getElementById('commit-button').disabled = false;
      showOverlaySuccess(result.message);
      setStatus(result.message, 'success');
    })
    .catch(function (error) {
      document.getElementById('commit-button').disabled = false;
      hideLoadingOverlay();
      setStatus('エラー: ' + error.message, 'error');
    });
}

// ===== 確認モーダル（confirm()の代わり） =====
function showConfirmModal(message, isWarning) {
  return new Promise(function (resolve) {
    var modal = document.getElementById('confirm-modal');
    var box = modal.querySelector('.modal-box');
    box.classList.toggle('warning', !!isWarning);
    document.getElementById('confirm-modal-message').textContent = message;
    modal.classList.add('visible');

    var okBtn = document.getElementById('confirm-modal-ok');
    var cancelBtn = document.getElementById('confirm-modal-cancel');

    function cleanup(value) {
      modal.classList.remove('visible');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      resolve(value);
    }
    function onOk() { cleanup(true); }
    function onCancel() { cleanup(false); }

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
  });
}

function showLoadingOverlay(message) {
  var overlay = document.getElementById('loading-overlay');
  overlay.classList.remove('success');
  document.getElementById('loading-overlay-icon').innerHTML = '<div class="spinner-large"></div>';
  document.getElementById('loading-overlay-text').textContent = message;
  overlay.classList.add('visible');
}

function showOverlaySuccess(message) {
  var overlay = document.getElementById('loading-overlay');
  overlay.classList.add('success');
  document.getElementById('loading-overlay-icon').innerHTML = '<div class="overlay-checkmark">✓</div>';
  document.getElementById('loading-overlay-text').textContent = message;
  setTimeout(hideLoadingOverlay, 1600);
}

function hideLoadingOverlay() {
  document.getElementById('loading-overlay').classList.remove('visible');
}

// ===== PWAインストール =====
function setupPwaInstall() {
  var installBanner = document.getElementById('install-banner');
  var installBannerText = document.getElementById('install-banner-text');
  var installButton = document.getElementById('install-button');
  var deferredInstallPrompt = null;

  var isStandalone = window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;

  if (isStandalone) return;

  var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

  if (isIOS) {
    installBannerText.textContent = 'アプリとして使うには: 共有ボタン（□に↑）→「ホーム画面に追加」';
    installButton.style.display = 'none';
    installBanner.classList.add('visible');
  } else {
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredInstallPrompt = e;
      installBanner.classList.add('visible');
    });

    installButton.addEventListener('click', function () {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.finally(function () {
        deferredInstallPrompt = null;
        installBanner.classList.remove('visible');
      });
    });

    window.addEventListener('appinstalled', function () {
      installBanner.classList.remove('visible');
    });
  }
}

/**
 * Androidの場合のみ、端末の位置情報設定画面への直接リンクを表示する。
 * intentスキームでは「位置情報」トップ設定までしか開けない（Googleの
 * タイムライン設定は非公開のActivityのため直接ジャンプできない）ので、
 * その先（位置情報サービス→タイムライン→エクスポート）はhint-textの
 * 文言で案内する。
 */
function setupAndroidLocationSettingsShortcut() {
  var isAndroid = /Android/.test(navigator.userAgent);
  if (!isAndroid) return;
  var link = document.getElementById('android-location-settings-link');
  if (link) link.classList.add('visible');
}

// ===== 初期化 =====
document.addEventListener('DOMContentLoaded', function () {
  fileInput = document.getElementById('file-input');
  dropzone = document.getElementById('dropzone');
  dropzoneLabel = document.getElementById('dropzone-label');
  filenameDisplay = document.getElementById('filename-display');

  fileInput.addEventListener('change', updateFilenameDisplay);
  dropzone.addEventListener('dragover', function (e) {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', function () {
    dropzone.classList.remove('dragover');
  });
  dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files.length) {
      fileInput.files = e.dataTransfer.files;
      updateFilenameDisplay();
    }
  });

  locationFileInput = document.getElementById('location-file-input');
  locationDropzone = document.getElementById('location-dropzone');
  locationDropzoneLabel = document.getElementById('location-dropzone-label');
  locationFilenameDisplay = document.getElementById('location-filename-display');

  locationFileInput.addEventListener('change', handleLocationFileSelected);
  locationDropzone.addEventListener('dragover', function (e) {
    e.preventDefault();
    locationDropzone.classList.add('dragover');
  });
  locationDropzone.addEventListener('dragleave', function () {
    locationDropzone.classList.remove('dragover');
  });
  locationDropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    locationDropzone.classList.remove('dragover');
    if (e.dataTransfer.files.length) {
      locationFileInput.files = e.dataTransfer.files;
      handleLocationFileSelected();
    }
  });

  document.getElementById('extract-button').addEventListener('click', handleUpload);
  document.getElementById('commit-button').addEventListener('click', handleCommit);
  document.getElementById('restart-button').addEventListener('click', function () {
    location.reload();
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function (err) {
      console.warn('Service Worker registration failed:', err);
    });
  }

  setupPwaInstall();
  setupAndroidLocationSettingsShortcut();
});
