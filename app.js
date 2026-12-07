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

/**
 * そのモデルの結果をそのまま信用してよいか。信用度の低い経路では注意を促す。
 * 一次候補は gemini-4-hydrogen（2026-12-03 切り替え）。二次候補の
 * gemini-3.5-flash も実績のあるモデルのため一次扱いに含める。
 * flash-lite は追従性が浅いことが実測されているため、落ちた場合は警告する。
 */
function isPrimaryModel(meta) {
  if (!meta || !meta.model_used) return false;
  if (meta.model_used.indexOf('flash-lite') >= 0) return false;
  return meta.model_used.indexOf('gemini-4-hydrogen') >= 0
    || meta.model_used.indexOf('gemini-3.5-flash') >= 0;
}

// ===== UI ロジック =====
var extractedRows = [];
var currentTargetMonth = '';

var fileInput, dropzone, dropzoneLabel, filenameDisplay;
var locationFileInput, locationDropzone, locationDropzoneLabel, locationFilenameDisplay;

// ===== Googleタイムライン（位置情報）による移動距離推定 =====
// パース済みの「移動」セグメントを保持する。
// 要素: { start: Date, end: Date, distanceMeters: number }
var locationActivities = null;
// パース済みの「滞在」セグメント。自宅の出発・帰宅を特定するために保持する。
// 要素: { start: Date, end: Date, placeId: string|null, semanticType: string|null }
var locationVisits = null;
// 自宅と判定した場所の placeId（滞在の semanticType が INFERRED_HOME / HOME の
// もののうち最も頻出の placeId）。判定できなければ null で、その場合は
// 従来どおり勤務時間帯だけで計算する。
var homePlaceId = null;
// 自宅の固定設定（この端末の localStorage にのみ保存する。自宅の座標を
// コードやサーバーには置かない）。{ lat, lng, radiusM } / 未固定なら null。
// 固定がある場合は placeId ではなく「中心から radiusM 以内」で自宅滞在を判定する
// （自宅の placeId が複数に割れている実データが確認されたため）。
var HOME_FIX_STORAGE_KEY = 'shukinbo_home_fix_v1';
var HOME_FIX_RADIUS_M = 200;
var homeFix = loadHomeFix();
// 直近に読み込んだタイムラインから自動判定した自宅の中心座標。
// 「自宅を固定する」ボタンはこの値を固定する。
var detectedHomeCenter = null;

function loadHomeFix() {
  try {
    var raw = localStorage.getItem(HOME_FIX_STORAGE_KEY);
    if (!raw) return null;
    var o = JSON.parse(raw);
    if (!o || typeof o.lat !== 'number' || typeof o.lng !== 'number') return null;
    return {
      lat: o.lat,
      lng: o.lng,
      radiusM: typeof o.radiusM === 'number' ? o.radiusM : HOME_FIX_RADIUS_M
    };
  } catch (e) {
    return null;
  }
}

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
 * Timeline.json から「滞在」セグメントを取り出す。自宅の滞在を特定し、
 * 「家を出てから家に帰るまで」の集計区間を決めるために使う。
 * 想定と異なる構造の要素は例外を投げずスキップする（移動側と同じ方針）。
 */
function extractLocationVisits(data) {
  var segs = (data && data.semanticSegments) || [];
  var result = [];
  for (var i = 0; i < segs.length; i++) {
    var seg = segs[i];
    if (!seg || !seg.visit) continue;
    var start = new Date(seg.startTime);
    var end = new Date(seg.endTime);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) continue;
    var tc = seg.visit.topCandidate || {};
    var latLng = parsePlaceLatLng(tc.placeLocation);
    result.push({
      start: start,
      end: end,
      placeId: tc.placeId || null,
      semanticType: tc.semanticType || null,
      lat: latLng ? latLng.lat : null,
      lng: latLng ? latLng.lng : null
    });
  }
  return result;
}

/**
 * 自宅の placeId を判定する。semanticType が INFERRED_HOME / HOME の滞在の
 * placeId のうち最も頻出のものを自宅とする。semanticType が付いていない
 * 日でも、同じ placeId の滞在であれば自宅滞在として扱えるようにするため、
 * 判定は semanticType ではなく placeId で行う。
 */
function detectHomePlaceId(visits) {
  var counts = {};
  var best = null;
  var bestCount = 0;
  for (var i = 0; i < visits.length; i++) {
    var v = visits[i];
    if (!v.placeId) continue;
    if (v.semanticType !== 'INFERRED_HOME' && v.semanticType !== 'HOME') continue;
    counts[v.placeId] = (counts[v.placeId] || 0) + 1;
    if (counts[v.placeId] > bestCount) {
      bestCount = counts[v.placeId];
      best = v.placeId;
    }
  }
  return best;
}

/**
 * visit.topCandidate.placeLocation から緯度経度を取り出す。
 * 形式は { latLng: "34.30°, 133.84°" } のような文字列（度記号つき）。
 * "geo:34.30,133.84" 形式の文字列が来ても拾えるよう、数値の組を正規表現で抜く。
 */
function parsePlaceLatLng(placeLocation) {
  if (!placeLocation) return null;
  var text = '';
  if (typeof placeLocation === 'string') {
    text = placeLocation;
  } else if (typeof placeLocation.latLng === 'string') {
    text = placeLocation.latLng;
  }
  var m = text.match(/-?\d+\.\d+/g);
  if (!m || m.length < 2) return null;
  var lat = parseFloat(m[0]);
  var lng = parseFloat(m[1]);
  if (isNaN(lat) || isNaN(lng)) return null;
  return { lat: lat, lng: lng };
}

/** 2点間の距離（メートル、ハバーサイン） */
function distanceMetersBetween(lat1, lng1, lat2, lng2) {
  var R = 6371000;
  var dLat = (lat2 - lat1) * Math.PI / 180;
  var dLng = (lng2 - lng1) * Math.PI / 180;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180)
    * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * その滞在が自宅滞在かどうか。
 * 固定設定がある場合: 固定した中心から radiusM 以内（placeId・semanticType不問）。
 * 固定が無い場合: 自動判定した自宅 placeId と一致する滞在。
 */
function isHomeVisit(v) {
  if (homeFix) {
    if (v.lat === null || v.lng === null) return false;
    return distanceMetersBetween(v.lat, v.lng, homeFix.lat, homeFix.lng) <= homeFix.radiusM;
  }
  return !!homePlaceId && v.placeId === homePlaceId;
}

/**
 * 自動判定した自宅の中心座標。最も頻出の自宅 placeId の滞在の座標の平均。
 * 固定する際の値として使う。判定できなければ null。
 */
function detectHomeCenter(visits) {
  var pid = detectHomePlaceId(visits);
  if (!pid) return null;
  var sumLat = 0;
  var sumLng = 0;
  var n = 0;
  for (var i = 0; i < visits.length; i++) {
    var v = visits[i];
    if (v.placeId === pid && v.lat !== null && v.lng !== null) {
      sumLat += v.lat;
      sumLng += v.lng;
      n++;
    }
  }
  if (!n) return null;
  return { lat: sumLat / n, lng: sumLng / n };
}

/**
 * その日の「家を出た時刻」と「家に帰った時刻」を返す。
 * 出発 = 始業時刻の前後4時間以内にある自宅滞在の終了のうち、始業に最も近いもの。
 * 帰宅 = 終業時刻の前後4時間以内にある自宅滞在の開始のうち、終業に最も近いもの。
 * 勤務時刻は15分単位に丸められており、実際の出発・帰宅が始業・終業の前後に
 * 数分ずれることがあるため、単純な前後比較ではなく「最も近いもの」を採る。
 * 昼休みに自宅へ寄るような日でも、出発は朝の終了、帰宅は夕方の開始が
 * それぞれ最も近くなるため、この選び方で朝と夕方に寄る。
 * どちらか欠ける場合は null（呼び出し側で勤務時間帯の計算へフォールバック）。
 */
function findHomeWindow(workStart, workEnd) {
  if (!locationVisits || (!homeFix && !homePlaceId)) return null;
  var RANGE_MS = 4 * 60 * 60 * 1000;
  var dep = null;
  var depDiff = Infinity;
  var ret = null;
  var retDiff = Infinity;
  for (var i = 0; i < locationVisits.length; i++) {
    var v = locationVisits[i];
    if (!isHomeVisit(v)) continue;
    var endDiff = Math.abs(v.end.getTime() - workStart.getTime());
    if (endDiff <= RANGE_MS && endDiff < depDiff) {
      depDiff = endDiff;
      dep = v.end;
    }
    var startDiff = Math.abs(v.start.getTime() - workEnd.getTime());
    if (startDiff <= RANGE_MS && startDiff < retDiff) {
      retDiff = startDiff;
      ret = v.start;
    }
  }
  if (dep && ret && ret.getTime() > dep.getTime()) {
    return { start: dep, end: ret };
  }
  return null;
}

/**
 * 抽出結果の1行（date: "YYYY-MM-DD", start/end: "HH:MM"、日本時間前提）に対し、
 * 「家を出てから家に帰るまで」と重なる「移動」セグメントの距離を合算して
 * km単位で返す（2026-12-03 本人の決定で、勤務時間帯だけの集計から変更。
 * 家→最初の勤務地、最後の勤務地→家 の移動も含めるため）。
 * 自宅区間を特定できない行は、従来どおり勤務時間帯と重なる移動で計算する。
 * 端数は1日の合計に対してコンマ以下切り上げ（整数km）。
 * 位置情報データが未アップロード、または時刻が不正な行は null を返す
 * （0kmとの区別のため。0kmは「データはあるが移動が無かった」ことを表す）。
 */
function computeTravelKmForRow(row) {
  if (!locationActivities || !row.date || !row.start || !row.end) return null;
  var workStart = new Date(row.date + 'T' + row.start + ':00+09:00');
  var workEnd = new Date(row.date + 'T' + row.end + ':00+09:00');
  if (isNaN(workStart.getTime()) || isNaN(workEnd.getTime())) return null;

  var windowStart = workStart;
  var windowEnd = workEnd;
  var homeWindow = findHomeWindow(workStart, workEnd);
  if (homeWindow) {
    windowStart = homeWindow.start;
    windowEnd = homeWindow.end;
  }

  var totalMeters = 0;
  for (var i = 0; i < locationActivities.length; i++) {
    var act = locationActivities[i];
    // 区間が少しでも重なっていれば対象にする
    if (act.start < windowEnd && act.end > windowStart) {
      totalMeters += act.distanceMeters;
    }
  }
  // コンマ以下切り上げ。浮動小数点の誤差で整数ちょうどが繰り上がらないよう
  // ごく小さい値を引いてから切り上げる
  return Math.ceil(totalMeters / 1000 - 1e-9);
}

/** 位置情報データがあれば、全抽出行に travelKm を計算して付与する */
function applyTravelDistances() {
  if (!locationActivities) return;
  extractedRows.forEach(function (row) {
    row.travelKm = computeTravelKmForRow(row);
  });
}

// ===== 作業区間の空き時間（時間外）の計算 =====

/** "HH:MM" を0時からの分に変換する。不正・空文字列は null */
function timeToMinutes(str) {
  if (typeof str !== 'string') return null;
  var m = str.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * その日の作業区間（row.segments）の間にある「空き時間」を求め、
 * タイムラインで測れた移動時間を差し引いた残りを「時間外」の候補にする。
 *
 * 空き時間は全部が余白ではなく、移動と昼休憩が混ざっている（本人の指摘）。
 * そのため内訳を分けて計算する:
 *   空き時間 − 移動（タイムラインの activity と重なる分） ＝ 滞在
 *   滞在のうち昼休憩帯（12:00〜13:00）にかかる分は、シート側の休憩（G列）が
 *   一律1時間を引くため、最大60分までを昼休憩分として差し引く。
 *   残りが時間外（シートのF列）の候補になる。
 *
 * 戻り値:
 *   hasSegments     segments 自体があるか（旧経路・旧モデルでは無い）
 *   unknownBoundary 境目の時刻が本文に無い区間があり、自動計算できない
 *   gapMinutes      空き時間の合計（移動・休憩込み）
 *   travelMinutes   空き時間中の移動時間（タイムライン未読込なら null）
 *   lunchMinutes    昼休憩として差し引いた分
 *   rawOutsideMinutes 丸める前の時間外（自動計算できない場合は null）
 *   outsideMinutes  時間外の候補（自動計算できない場合は null）
 *
 * 計上の粒度は本人の決定（2026-12-07）: 1時間未満は計上せず0、
 * 1時間以上は1時間単位に四捨五入する。
 */
function quantizeOutsideMinutes(minutes) {
  if (minutes === null || minutes === undefined) return minutes;
  if (minutes < 60) return 0;
  return Math.round(minutes / 60) * 60;
}
function computeGapInfo(row) {
  var info = {
    hasSegments: false,
    unknownBoundary: false,
    gapMinutes: 0,
    travelMinutes: null,
    lunchMinutes: 0,
    rawOutsideMinutes: null,
    outsideMinutes: null
  };
  var segments = row.segments;
  if (!Array.isArray(segments) || !segments.length) return info;
  info.hasSegments = true;

  // 時刻がそろっている区間だけを集める。片側でも欠ける区間がある日は、
  // 空き時間の境目が確定できないため自動計算しない（手入力に倒す）
  var blocks = [];
  for (var i = 0; i < segments.length; i++) {
    var sMin = timeToMinutes(segments[i].start);
    var eMin = timeToMinutes(segments[i].end);
    if (sMin === null || eMin === null || eMin <= sMin) {
      if (segments.length > 1) info.unknownBoundary = true;
      continue;
    }
    blocks.push({ start: sMin, end: eMin });
  }
  if (info.unknownBoundary) return info;
  if (blocks.length < 2) {
    info.rawOutsideMinutes = 0;
    info.outsideMinutes = 0;
    if (locationActivities) info.travelMinutes = 0;
    return info;
  }

  // 重なる・接する区間を結合してから、区間の間を空き時間とする
  blocks.sort(function (a, b) { return a.start - b.start; });
  var merged = [blocks[0]];
  for (var j = 1; j < blocks.length; j++) {
    var cur = merged[merged.length - 1];
    if (blocks[j].start <= cur.end) {
      if (blocks[j].end > cur.end) cur.end = blocks[j].end;
    } else {
      merged.push(blocks[j]);
    }
  }

  var gaps = [];
  for (var k = 0; k + 1 < merged.length; k++) {
    if (merged[k + 1].start > merged[k].end) {
      gaps.push({ start: merged[k].end, end: merged[k + 1].start });
    }
  }
  if (!gaps.length) {
    info.rawOutsideMinutes = 0;
    info.outsideMinutes = 0;
    if (locationActivities) info.travelMinutes = 0;
    return info;
  }
  info.gapMinutes = gaps.reduce(function (sum, g) { return sum + (g.end - g.start); }, 0);

  // タイムラインが無いと移動と滞在を分けられないため、候補は出さない
  if (!locationActivities) return info;

  function dateAt(minutes) {
    var hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    var mm = String(minutes % 60).padStart(2, '0');
    return new Date(row.date + 'T' + hh + ':' + mm + ':00+09:00');
  }

  var totalTravel = 0;
  var totalStay = 0;
  var lunchStay = 0;
  var LUNCH_START = 12 * 60;
  var LUNCH_END = 13 * 60;
  gaps.forEach(function (g) {
    var wStart = dateAt(g.start);
    var wEnd = dateAt(g.end);
    var travelMs = 0;
    locationActivities.forEach(function (act) {
      if (act.start < wEnd && act.end > wStart) {
        var s = act.start > wStart ? act.start : wStart;
        var e = act.end < wEnd ? act.end : wEnd;
        travelMs += e.getTime() - s.getTime();
      }
    });
    var travel = Math.round(travelMs / 60000);
    var stay = Math.max(0, (g.end - g.start) - travel);
    totalTravel += travel;
    totalStay += stay;
    if (g.start < LUNCH_END && g.end > LUNCH_START) lunchStay += stay;
  });
  info.travelMinutes = totalTravel;

  // 休憩（G列）は「始業<12:00 かつ 終業>=12:00」の日に一律1時間を引く数式。
  // その条件に当たる日だけ、昼休憩帯にかかる滞在を最大60分まで昼休憩分とする
  var rowStart = timeToMinutes(row.start);
  var rowEnd = timeToMinutes(row.end);
  if (rowStart !== null && rowEnd !== null && rowStart < LUNCH_START && rowEnd >= LUNCH_START) {
    info.lunchMinutes = Math.min(60, lunchStay);
  }
  info.rawOutsideMinutes = Math.max(0, totalStay - info.lunchMinutes);
  info.outsideMinutes = quantizeOutsideMinutes(info.rawOutsideMinutes);
  return info;
}

/**
 * 全抽出行に時間外の候補（outsideMinutes）と内訳（gapInfo）を付与する。
 * 本人がプレビューで手直しした行（outsideEdited）は上書きしない。
 */
function applyOutsideMinutes() {
  extractedRows.forEach(function (row) {
    var info = computeGapInfo(row);
    row.gapInfo = info;
    if (!row.outsideEdited) {
      row.outsideMinutes = info.outsideMinutes;
    }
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
      locationVisits = extractLocationVisits(data);
      homePlaceId = detectHomePlaceId(locationVisits);
      detectedHomeCenter = detectHomeCenter(locationVisits);
      renderHomeFixStatus();
      if (!locationActivities.length) {
        setStatus('位置情報ファイルを読み込みましたが、移動区間のデータが見つかりませんでした。ファイル形式が想定と異なる可能性があります。', 'warning');
        return;
      }
      setStatus('位置情報ファイルを解析しました（移動区間: ' + locationActivities.length + '件）。' +
        (homeFix
          ? '自宅は固定設定で判定します。移動距離は家を出てから帰るまでで計算します。'
          : homePlaceId
            ? '自宅を自動判定しました。移動距離は家を出てから帰るまでで計算します。'
            : '自宅を判定できなかったため、移動距離は勤務時間帯で計算します。'), 'success');
      if (extractedRows.length) {
        applyTravelDistances();
        applyOutsideMinutes();
        renderPreview(extractedRows);
      }
    } catch (err) {
      locationActivities = null;
      locationVisits = null;
      homePlaceId = null;
      detectedHomeCenter = null;
      renderHomeFixStatus();
      setStatus('位置情報ファイルの解析に失敗しました: ' + err.message, 'error');
    }
  };
  reader.onerror = function () {
    setStatus('位置情報ファイルの読み込みに失敗しました。', 'error');
  };
  reader.readAsText(file, 'utf-8');
}

/** 自宅の固定状態の表示とボタンの出し分けを現在の状態に合わせる */
function renderHomeFixStatus() {
  var statusEl = document.getElementById('home-fix-status');
  var setBtn = document.getElementById('home-fix-set-button');
  var clearBtn = document.getElementById('home-fix-clear-button');
  if (!statusEl || !setBtn || !clearBtn) return;
  if (homeFix) {
    statusEl.textContent = '自宅: 固定済み（半径' + homeFix.radiusM + 'mで判定します）';
    setBtn.style.display = 'none';
    clearBtn.style.display = '';
  } else if (detectedHomeCenter) {
    statusEl.textContent = '自宅: 自動判定中（固定すると判定が安定します）';
    setBtn.style.display = '';
    clearBtn.style.display = 'none';
  } else {
    statusEl.textContent = '自宅: 自動判定（固定されていません。タイムラインを読み込むと固定できます）';
    setBtn.style.display = 'none';
    clearBtn.style.display = 'none';
  }
}

/** 固定の付け外しの後に、表示と計算済みの距離を作り直す */
function refreshAfterHomeFixChange() {
  renderHomeFixStatus();
  if (extractedRows.length) {
    applyTravelDistances();
    applyOutsideMinutes();
    renderPreview(extractedRows);
  }
}

function handleHomeFixSet() {
  if (!detectedHomeCenter) return;
  homeFix = {
    lat: detectedHomeCenter.lat,
    lng: detectedHomeCenter.lng,
    radiusM: HOME_FIX_RADIUS_M
  };
  try {
    localStorage.setItem(HOME_FIX_STORAGE_KEY, JSON.stringify(homeFix));
  } catch (e) {
    // 保存できない環境では今回の表示中だけ有効な固定として扱う
  }
  refreshAfterHomeFixChange();
  setStatus('自宅を固定しました。以後の移動距離は固定した自宅で判定します。', 'success');
}

function handleHomeFixClear() {
  homeFix = null;
  try {
    localStorage.removeItem(HOME_FIX_STORAGE_KEY);
  } catch (e) { /* 削除できない場合も表示上の固定は外す */ }
  refreshAfterHomeFixChange();
  setStatus('自宅の固定を解除しました。自動判定に戻ります。', 'success');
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
        applyOutsideMinutes();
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

/**
 * 時間外（outsideMinutes・分）用の編集可能スパン。空欄なら null
 * （＝シートのF列に書かない）。編集した行は outsideEdited を立て、
 * 再計算で候補に上書きされないようにする。手入力の値も自動計算と
 * 同じ粒度（1時間未満は0、1時間以上は1時間単位に四捨五入）にそろえる。
 */
function makeEditableOutsideSpan(row) {
  var span = document.createElement('span');
  span.className = 'entry-outside-value';
  span.contentEditable = 'true';
  span.textContent = (row.outsideMinutes === undefined || row.outsideMinutes === null) ? '' : String(row.outsideMinutes);
  span.addEventListener('blur', function () {
    var text = span.textContent.trim();
    if (text === '') {
      row.outsideMinutes = null;
    } else {
      var num = Number(text);
      if (!isNaN(num) && num >= 0) {
        row.outsideMinutes = quantizeOutsideMinutes(Math.round(num));
        row.outsideEdited = true;
      }
    }
    span.textContent = (row.outsideMinutes === undefined || row.outsideMinutes === null) ? '' : String(row.outsideMinutes);
  });
  return span;
}

/** 時間外の内訳を短い注記にする（自動計算できない理由もここに出す） */
function gapNoteText(row) {
  var info = row.gapInfo;
  if (!info || !info.hasSegments) {
    return '（区間データがないため自動計算なし・手入力）';
  }
  if (info.unknownBoundary) {
    return '（区間の境目の時刻が本文に無いため自動計算できません）';
  }
  if (!info.gapMinutes) {
    return '（区間の間に空き時間はありません）';
  }
  if (info.travelMinutes === null) {
    return '（空き' + info.gapMinutes + '分。タイムライン未読込のため移動と分けられません）';
  }
  var parts = ['空き' + info.gapMinutes + '分', '移動' + info.travelMinutes + '分'];
  if (info.lunchMinutes) parts.push('昼休憩' + info.lunchMinutes + '分');
  var note = '（' + parts.join(' − ') + '）';
  if (info.rawOutsideMinutes !== null && info.rawOutsideMinutes !== undefined &&
      info.outsideMinutes !== null && info.rawOutsideMinutes !== info.outsideMinutes) {
    note = note.slice(0, -1) + '、計算値' + info.rawOutsideMinutes + '分→' + info.outsideMinutes + '分）';
  }
  return note;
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

    // 4行目: 時間外（編集可・分単位） + 空き時間の内訳
    var row4 = document.createElement('div');
    row4.className = 'entry-row4';
    var outsideWrap = document.createElement('span');
    outsideWrap.className = 'entry-outside';
    outsideWrap.title = '現場間の空き時間のうち、移動と昼休憩を除いた時間外（分）。1時間未満は0、1時間以上は1時間単位に四捨五入されます。シートの「時間外」列に書かれます（クリックして編集できます）';
    outsideWrap.appendChild(document.createTextNode('⏸ 時間外 '));
    outsideWrap.appendChild(makeEditableOutsideSpan(row));
    outsideWrap.appendChild(document.createTextNode('分'));
    row4.appendChild(outsideWrap);
    var gapNote = document.createElement('span');
    gapNote.className = 'entry-gap-note';
    gapNote.textContent = gapNoteText(row);
    row4.appendChild(gapNote);
    card.appendChild(row4);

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

  document.getElementById('home-fix-set-button').addEventListener('click', handleHomeFixSet);
  document.getElementById('home-fix-clear-button').addEventListener('click', handleHomeFixClear);
  renderHomeFixStatus();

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
