const $ = (selector) => document.querySelector(selector);
const { numbers: policyNumbers, booleans: policyBooleans, groups: policyGroups, help: policyHelp } = JSON.parse($('#policy-schema').textContent);
const loginMethods = JSON.parse($('#login-method-schema').textContent);
const loginMethodLabel = (method) => loginMethods.find(([value]) => value === method)?.[1] || '未记录';
let adminToken = sessionStorage.getItem('pool-admin') || '';
let snapshot, polling = false, settingsLoaded = false, loginId = '', loginTimer;
let settingsDirty = false;
let cachePeriod = '24h';
const cachePercent = (rate) => rate == null ? '—' : rate > 0 && rate < 0.001 ? '<0.1%' : (rate * 100).toFixed(1) + '%';
const quotaCache = new Map();
const checkinCache = new Map();
const checkinBusy = new Set();
let checkingAll = false;
const verificationBusy = new Set();
let verifyingAll = false;
let detailsId = '';
const labels = { ready: '可用', paused: '已暂停', not_logged_in: '未登录', other_region: '其他区域', cooldown: '冷却中', attention: '需要处理', logging_in: '登录中', unavailable: '目录未就绪', unchecked: '待检查' };
function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function notice(text, error = false) { const target = $('#notice'); target.hidden = false; target.className = error ? 'error' : ''; target.textContent = text; }
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' }, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || '请求失败');
  return data;
}
function signedIn(yes) { $('#login-view').hidden = yes; $('#dashboard').hidden = !yes; $('#logout').hidden = !yes; }
function count(value) { return Number(value || 0).toLocaleString('zh-CN'); }
function button(text, action, id) { const b = el('button', 'secondary', text); b.dataset.action = action; b.dataset.id = id; return b; }
function canVerify(account) { return account.uid && account.status !== 'logging_in' && !['duplicate', 'credential_storage'].includes(account.attention); }
function verificationText(value) {
  if (!value) return '尚未验证';
  const details = [value.model, value.upstreamCode ? '业务码 ' + value.upstreamCode : '', new Date(value.at).toLocaleString('zh-CN')].filter(Boolean);
  return value.message + (details.length ? ' · ' + details.join(' · ') : '');
}
function checkinText(value) {
  if (!value) return '待查询';
  if (value.state === 'no_activity') return '没有签到活动';
  if (value.state === 'checked_in') return '今日已签到' + (value.credit > 0 ? ` · 领取 ${count(value.credit)} 积分` : '') + (value.streakDays > 0 ? ` · 连续 ${value.streakDays} 天` : '');
  if (value.state === 'available') return '今日可签到';
  if (value.state === 'error') return '查询或签到失败：' + value.message;
  return '暂未取得签到状态';
}
function updateCheckinNodes(id, value, pending = false) {
  for (const node of document.querySelectorAll('.checkin-value')) if (node.dataset.id === id) node.textContent = pending ? '签到处理中…' : checkinText(value);
  for (const b of document.querySelectorAll('button[data-action="checkin"]')) if (b.dataset.id === id) {
    b.textContent = pending ? '签到中…' : value?.state === 'checked_in' ? '今日已签' : '签到';
    b.disabled = checkingAll || pending || ['checked_in', 'no_activity'].includes(value?.state);
  }
}
function refreshCheckins(accounts, force = false) {
  const ids = new Set(accounts.map((a) => a.id));
  for (const id of checkinCache.keys()) if (!ids.has(id)) checkinCache.delete(id);
  for (const account of accounts) {
    if (!account.uid || account.status === 'logging_in' || ['duplicate', 'credential_storage'].includes(account.attention) || checkinBusy.has(account.id) || checkingAll) continue;
    const cached = checkinCache.get(account.id);
    if (cached?.pending || (!force && cached && Date.now() - cached.at < 60000)) continue;
    const entry = { at: Date.now(), pending: true, value: account.checkin || cached?.value };
    checkinCache.set(account.id, entry);
    const token = adminToken;
    void api(`/api/accounts/${account.id}/checkin`).then((result) => { entry.value = result.checkin; })
      .catch((error) => { entry.value = { state: 'error', message: error.message }; })
      .finally(() => {
        entry.pending = false; entry.at = Date.now();
        if (adminToken === token && checkinCache.get(account.id) === entry && !checkinBusy.has(account.id)) updateCheckinNodes(account.id, entry.value);
      });
  }
}
function refreshQuotas(accounts, force = false) {
  const ids = new Set(accounts.map((a) => a.id));
  for (const id of quotaCache.keys()) if (!ids.has(id)) quotaCache.delete(id);
  for (const account of accounts) {
    if (!account.uid || account.status === 'logging_in') continue;
    const cached = quotaCache.get(account.id);
    if (cached?.pending || (!force && cached && Date.now() - cached.at < 60000)) continue;
    const entry = { at: Date.now(), pending: true, text: cached?.text || '读取中…' };
    quotaCache.set(account.id, entry);
    const token = adminToken;
    void api(`/api/accounts/${account.id}/quota`).then((result) => {
      const total = result.quota?.total;
      entry.text = typeof total === 'number' && Number.isFinite(total) ? count(total) : '—';
    }).catch(() => { entry.text = '获取失败'; }).finally(() => {
      entry.pending = false; entry.at = Date.now();
      if (adminToken !== token || quotaCache.get(account.id) !== entry) return;
      for (const node of document.querySelectorAll('.quota-value')) {
        if (node.dataset.id === account.id) node.textContent = entry.text;
      }
    });
  }
}
function render(data) {
  snapshot = data;
  const accounts = data.accounts;
  const active = accounts.reduce((n, a) => n + a.inFlight, 0);
  const stats = accounts.reduce((total, a) => ({ assigned: total.assigned + (a.stats?.assigned || 0), succeeded: total.succeeded + (a.stats?.succeeded || 0), failed: total.failed + (a.stats?.failed || 0) }), { assigned: 0, succeeded: 0, failed: 0 });
  $('#metric-accounts').replaceChildren(document.createTextNode(String(accounts.filter((a) => a.status === 'ready').length) + ' '), el('em', '', '/ ' + accounts.length));
  $('#region-label').textContent = '国内 + 国际账号池';
  $('#metric-active').textContent = active;
  $('#metric-queue').textContent = data.queued + ' 个请求等待中';
  $('#metric-requests').textContent = count(stats.assigned + active);
  $('#metric-success').textContent = stats.succeeded + stats.failed ? (100 * stats.succeeded / (stats.succeeded + stats.failed)).toFixed(1) + '%' : '—';
  $('#base-url').textContent = data.apiBaseUrl || location.origin + '/v1';
  $('#connection-status').textContent = '已连接 · 每 5 秒更新';
  if (data.ledgerError) notice('请求记录写入失败，请检查磁盘和数据目录权限。', true);
  if (data.saveError) notice(`账号状态写入 pool.json 失败（${data.saveError}），重启后可能丢失；请检查数据目录权限或占用该文件的程序。`, true);
  if (data.protection?.error) notice('调用保护记录保存失败，已停止接收新调用，请检查数据目录。', true);
  if (!data.protection) notice('当前进程尚未加载调用保护，请重启账号池后再接入多人项目。', true);
  $('#settings-form button[type="submit"]').disabled = !data.protection;
  const protection = $('#protection-summary');
  protection.textContent = data.protection ? `预算日期 ${data.protection.day} · 已受理 ${count(data.protection.total.requests)} 次 · tokens ${count(data.protection.total.tokens)} · 积分 ${Number(data.protection.total.credits).toFixed(3)}（包含尚未结算及用量未知的预留）` : '当前服务尚未加载调用保护，请重启账号池。';
  const circuits = $('#circuit-list'); circuits.replaceChildren();
  for (const [key, value] of Object.entries(data.protection?.circuits || {})) {
    if (!value.blocked) continue;
    const row = el('div', 'circuit-row'); row.append(el('span', '', `${key}：多账号异常，已暂停分配。`));
    const b = button('核查后恢复分配', 'resume-circuit', key); row.append(b); circuits.append(row);
  }
  const list = $('#account-list'); list.replaceChildren();
  if (!accounts.length) {
    const empty = el('div', 'empty'); empty.append(el('span', 'empty-symbol', '＋'), el('h3', '', '从第一个账号开始'), el('p', '', '添加并登录两个或更多账号，即可轮流分配请求。')); list.append(empty);
  }
  for (const account of accounts) {
    const card = el('article', 'account-card'); const main = el('div', 'account-main');
    const name = el('div', 'account-identity');
    const alias = el('div', 'account-name', account.name); alias.title = '备注名称';
    const method = el('div', 'account-detail', '登录方式：' + loginMethodLabel(account.loginMethod)); method.title = '添加或编辑账号时记录的登录方式';
    name.append(alias, el('div', 'account-detail', '账号名称：' + (account.nickname || (account.uid ? '尚未获取' : '授权后显示'))), method);
    if (account.loginAccount) name.append(el('div', 'account-detail', '登录账号：' + account.loginAccount));
    name.append(el('div', 'account-id', (account.region === 'cn' ? '国内' : '国际') + ' · ' + (account.uid ? account.uid.slice(0, 6) + '…' : '尚未完成授权')));
    const actions = el('div', 'account-actions');
    actions.append(button(account.uid ? '重新登录' : '登录', 'login', account.id));
    const edit = button('编辑资料', 'edit', account.id); edit.disabled = !data.accountDetailsLoaded; edit.title = data.accountDetailsLoaded ? '修改备注名称、登录方式和登录账号' : '请重启账号池加载账号资料编辑功能'; actions.append(edit);
    if (account.uid) actions.append(button(account.enabled && !account.attention ? '暂停' : '启用', 'toggle', account.id), button('刷新模型', 'refresh', account.id));
    const verifying = verificationBusy.has(account.id) || account.verificationBusy;
    if (canVerify(account)) {
      const b = button(verifying ? '验证中…' : '验证', 'verify', account.id);
      b.disabled = !data.verificationLoaded || verifyingAll || data.verifyingAll || verifying || account.inFlight > 0;
      b.title = data.verificationLoaded ? '发送短请求检查当前调用状态，会消耗少量额度' : '请重启账号池加载验证功能';
      actions.append(b);
    }
    const checkin = checkinCache.get(account.id)?.value || account.checkin;
    if (account.uid && account.status !== 'logging_in' && !['duplicate', 'credential_storage'].includes(account.attention)) {
      const b = button('签到', 'checkin', account.id);
      const pending = checkinBusy.has(account.id) || account.checkinBusy;
      b.textContent = pending ? '签到中…' : checkin?.state === 'checked_in' ? '今日已签' : '签到';
      b.disabled = checkingAll || pending || ['checked_in', 'no_activity'].includes(checkin?.state);
      actions.append(b);
    }
    actions.append(button('删除', 'delete', account.id));
    if (verifying) for (const b of actions.querySelectorAll('button')) if (['login', 'toggle', 'delete'].includes(b.dataset.action)) b.disabled = true;
    main.append(el('div', 'avatar', account.name.slice(0, 1).toUpperCase()), name, el('span', 'status ' + account.status, labels[account.status]), actions);
    const stat = el('div', 'account-stats'); const s = account.stats;
    for (const [label, value] of [['已分配', count((s?.assigned || 0) + account.inFlight)], ['处理中', account.inFlight], ['成功 / 失败 / 取消', `${s?.succeeded || 0} / ${s?.failed || 0} / ${s?.cancelled || 0}`], ['已知输入 tokens', s?.inputTokens != null ? count(s.inputTokens) : '—'], ['已知输出 tokens', s?.outputTokens != null ? count(s.outputTokens) : '—'], ['已知积分消耗', typeof s?.credit === 'number' ? s.credit.toFixed(3) : '—']]) { const cell = el('div'); cell.append(el('small', '', label), el('strong', '', String(value))); stat.append(cell); }
    const quota = el('div'); const total = el('strong', 'quota-value', account.uid ? (quotaCache.get(account.id)?.text || '读取中…') : '—');
    total.dataset.id = account.id; quota.append(el('small', '', '总积分'), total); stat.prepend(quota);
    card.append(main, stat);
    if (account.uid) {
      const line = el('p', 'account-checkin'); const value = el('span', 'checkin-value', checkinBusy.has(account.id) || account.checkinBusy ? '签到处理中…' : checkinText(checkin));
      value.dataset.id = account.id; line.append(document.createTextNode('签到：'), value); card.append(line);
      const verification = account.verification;
      const line2 = el('p', 'account-verification');
      line2.append(document.createTextNode('调用验证：'), el('span', verification?.state === 'callable' ? 'good' : verification?.state === 'account' ? 'bad' : '', verifying ? '验证中…' : verificationText(verification)));
      card.append(line2);
    }
    const warnings = { auth: '登录失效，请重新登录。', quota: '额度不足，补充额度后可重新启用。', account: '上游拒绝了此账号（可能被禁用或受限），确认账号状态后可重新启用。', duplicate: '此账号已有其他条目，重复条目不参与分配。', credential_storage: '登录凭据未保存，请检查存储后重新登录。' };
    const warning = account.catalogError || warnings[account.attention] || (account.status === 'cooldown' ? '冷却剩余约 ' + Math.ceil((account.cooldownUntil - Date.now()) / 1000) + ' 秒。' : '');
    if (warning) card.append(el('p', 'account-warning', warning));
    if (account.deniedModels?.length) card.append(el('p', 'account-warning', '上游拒绝了以下模型，已停止向此账号分配：' + account.deniedModels.join('、') + '。点击「刷新模型」可重试。'));
    list.append(card);
  }
  $('#checkin-all').disabled = checkingAll || !accounts.some((a) => a.uid && a.status !== 'logging_in' && !['duplicate', 'credential_storage'].includes(a.attention));
  $('#verify-all').disabled = !data.verificationLoaded || verifyingAll || data.verifyingAll || verificationBusy.size > 0 || !accounts.some(canVerify);
  $('#verify-all').textContent = verifyingAll || data.verifyingAll ? '逐个验证中…' : '一键验证';
  $('#verify-all').title = data.verificationLoaded ? '逐个账号发送短请求，会消耗少量额度' : '请重启账号池加载验证功能';
  const requests = $('#request-list'); requests.replaceChildren();
  renderCacheStats(data);
  if (!data.requests.length) { const tr = el('tr'); const td = el('td', 'muted', '还没有请求。接入客户端后，这里会显示每次分配结果。'); td.colSpan = 9; tr.append(td); requests.append(tr); }
  for (const r of data.requests) {
    const tr = el('tr');
    const name = accounts.find((a) => a.id === r.accountId)?.name || '未分配';
    const outcome = r.cancelled ? '已取消' : r.ok ? r.incomplete ? '达到输出限制' : '成功' : ({ auth: '登录失效', rate_limit: '限流', channel: '通道拒绝', quota: '额度不足', timeout: '超时', stream: '回复中断', transport: '连接异常', model: '模型不可用', request: '请求错误', account: '账号被拒绝', forbidden: '拒绝访问', upstream: '上游错误', budget: '预算已用完', task_limit: '任务次数已达上限', user_limit: '用户限额', circuit: '异常暂停', quarantine: '内容已被拒绝', duplicate: '重复提交', queue_full: '队列已满', queue_timeout: '等待超时', no_account: '无可用账号', model_not_found: '模型不存在' }[r.failureKind] || '失败');
    const cache = r.cache || { state: 'unknown', rate: null };
    const cacheText = cache.state === 'known' ? count(cache.cachedTokens) : cache.state === 'excluded' ? '—' : cache.state === 'invalid' ? '用量异常' : cache.state === 'zero_input' ? '0（无输入）' : '未知';
    for (const value of [new Date(r.time).toLocaleTimeString('zh-CN'), name, r.model, r.purpose === 'account_verification' ? '验证 · ' + outcome : outcome, (r.ms / 1000).toFixed(1) + 's', r.usageMissing ? '—' : `${r.inputTokens ?? '—'} / ${r.outputTokens ?? '—'}`, cacheText, cachePercent(cache.rate), String(r.upstreamAttempts ?? '—')]) tr.append(el('td', '', value));
    if (cache.state !== 'known') { tr.children[6].className = 'cache-unknown'; tr.children[7].className = 'cache-unknown'; }
    tr.children[6].title = cache.state === 'excluded' ? '未发给模型或属于搜索，不计入缓存命中率' : cache.state === 'unknown' ? '上游未回报完整缓存用量，或旧协议的零值未经确认' : cache.state === 'invalid' ? '缓存用量无效或超过输入量，不纳入平均值' : '上游回报的缓存命中 tokens';
    tr.children[3].className = r.ok ? 'good' : r.cancelled ? 'muted' : 'bad'; requests.append(tr);
    const affinity = { new: '新会话', bound: '沿用原账号', lent: '原账号忙，临时借用', moved: '改绑到此账号' }[r.affinity];
    const session = r.sessionKey ? `会话：${r.sessionKey.slice(0, 8)} · ${affinity || '—'}${r.sessionSource === 'content' ? ' · 按首轮内容识别' : ''}` : '';
    const detail = [r.upstreamCode ? '上游业务码：' + r.upstreamCode : '', r.localCode ? '本地原因：' + r.localCode : '', r.retryable === false ? '不应自动重试' : '', session, r.callerId ? '用户标识：' + r.callerId.slice(0, 12) : ''].filter(Boolean).join('；');
    if (detail) tr.children[3].append(el('small', 'request-detail', detail));
  }
  if (!settingsLoaded || !settingsDirty) { loadSettings(data.settings); settingsLoaded = true; }
  $('#settings-backend-warning').hidden = Boolean(data.limitsSettingsLoaded);
  $('#save-settings').disabled = !data.limitsSettingsLoaded;
  $('#settings-load-status').textContent = data.limitsSettingsLoaded ? '服务已加载 · 保存即生效' : '需重启服务加载新增项';
  $('#limits-live').textContent = `已保存：输入 ${count(data.settings.maxInputTokens)} / 最大输出 ${count(data.settings.maxOutputTokens)} tokens；今日全池已占用 ${count(data.protection?.total?.tokens ?? 0)} tokens、${Number(data.protection?.total?.credits || 0).toFixed(3)} 积分（含未结算预留）。`;
  renderSettingsWarnings();
}
function renderCacheStats(data) {
  for (const button of document.querySelectorAll('[data-cache-period]')) button.setAttribute('aria-pressed', String(button.dataset.cachePeriod === cachePeriod));
  const stats = data?.cacheStats, value = stats?.windows?.[cachePeriod];
  const warning = $('#cache-stats-warning');
  warning.hidden = Boolean(value) && !stats?.error;
  warning.textContent = !stats ? '当前服务尚未加载缓存统计，请手动重启账号池后刷新页面。' : stats.error === 'CACHE_STATS_INVALID' ? '缓存统计文件无法读取，累计统计已暂停。请检查 .data/cache-stats.json；原文件未覆盖，模型调用不受影响。' : stats.error ? '缓存累计统计保存失败，当前数字可能尚未持久保存，请检查磁盘和目录权限。' : '';
  $('#cache-hit-rate').textContent = cachePercent(value?.rate);
  $('#cache-hit-tokens').textContent = value ? count(value.cachedTokens) : '—';
  $('#cache-input-tokens').textContent = value ? count(value.inputTokens) : '—';
  $('#cache-sample-count').textContent = value ? `有效 ${count(value.knownCalls)} 次 · 未回报 ${count(value.unknownCalls)} 次` : '等待服务加载统计';
  const coverage = stats?.since ? new Date(stats.since).toLocaleString('zh-CN') : '尚无记录';
  $('#cache-stats-description').textContent = value ? `本时段共 ${count(value.requests)} 条记录；用量异常 ${count(value.invalidCalls)} 次，无输入 ${count(value.zeroInputCalls)} 次，未发给模型或搜索 ${count(value.excludedCalls)} 次，均不参与平均。全部统计起点：${coverage}；从首次加载时仍保留的历史累计，之前已清理的记录无法补回。` : '未知数据不会当成零命中。';
}
$('#cache-periods').addEventListener('click', (event) => { const button = event.target.closest('[data-cache-period]'); if (button) { cachePeriod = button.dataset.cachePeriod; renderCacheStats(snapshot); } });
async function refresh(forceQuota = false) {
  if (!adminToken || polling) return;
  polling = true;
  try { const data = await api('/api/status'); render(data); signedIn(true); refreshQuotas(data.accounts, forceQuota); refreshCheckins(data.accounts, forceQuota); }
  catch (e) { $('#connection-status').textContent = '连接中断'; notice(e.message, true); throw e; }
  finally { polling = false; }
}
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault(); adminToken = $('#admin-token').value.trim(); $('#login-error').textContent = '';
  try { await refresh(); sessionStorage.setItem('pool-admin', adminToken); $('#admin-token').value = ''; }
  catch (e) { $('#login-error').textContent = e.message; signedIn(false); }
});
$('#logout').addEventListener('click', () => { clearAuth(); $('#account-details-dialog').close(); detailsId = ''; adminToken = ''; quotaCache.clear(); checkinCache.clear(); sessionStorage.removeItem('pool-admin'); signedIn(false); settingsLoaded = false; settingsDirty = false; });
$('#refresh').addEventListener('click', () => refresh(true).catch(() => {}));
for (const tab of document.querySelectorAll('[data-tab]')) tab.addEventListener('click', () => { for (const t of document.querySelectorAll('[data-tab]')) t.setAttribute('aria-selected', String(t === tab)); for (const panel of document.querySelectorAll('.tab-content')) panel.hidden = panel.id !== 'tab-' + tab.dataset.tab; });
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => document.getElementById(b.dataset.close).close());
$('#add-account').addEventListener('click', () => {
  $('#account-name').value = ''; $('#account-region').value = snapshot.settings.region;
  $('#account-login-method').value = 'unknown'; $('#account-login-account').value = '';
  for (const id of ['account-login-method', 'account-login-account']) $('#' + id).disabled = !snapshot.accountDetailsLoaded;
  $('#account-details-hint').textContent = snapshot.accountDetailsLoaded ? '登录方式和登录账号供你记录；授权后自动显示账号昵称。' : '重启账号池后可记录登录方式和登录账号；授权后显示账号昵称。';
  $('#account-dialog').showModal();
});
async function beginLogin(id) {
  const data = await api(`/api/accounts/${id}/login`, { method: 'POST', body: {} });
  const url = new URL(data.url); if (url.protocol !== 'https:') throw new Error('授权链接无效');
  loginId = id; $('#auth-link').href = url.href; $('#auth-url').value = url.href; $('#auth-copy-status').textContent = ''; $('#auth-status').textContent = '等待完成授权…'; $('#auth-dialog').showModal();
  clearTimeout(loginTimer); loginTimer = setTimeout(pollLogin, 3500);
  await refresh();
}
function clearAuth() { clearTimeout(loginTimer); loginId = ''; $('#auth-url').value = ''; $('#auth-link').removeAttribute('href'); $('#auth-copy-status').textContent = ''; $('#auth-dialog').close(); }
$('#auth-url').addEventListener('click', (event) => event.target.select());
$('#copy-auth').addEventListener('click', async () => {
  const field = $('#auth-url'); const url = field.value; if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    if (field.value === url) $('#auth-copy-status').textContent = '已复制，可粘贴到无痕浏览器地址栏。';
  } catch {
    if (field.value !== url) return;
    field.focus(); field.select(); field.setSelectionRange(0, field.value.length);
    let copied = false; try { copied = document.execCommand('copy'); } catch {}
    $('#auth-copy-status').textContent = copied ? '已复制，可粘贴到无痕浏览器地址栏。' : '链接已选中，请按 Ctrl+C 复制到无痕浏览器。';
  }
});
async function pollLogin() {
  if (!loginId || !adminToken) return;
  const id = loginId;
  try {
    const data = await api(`/api/accounts/${id}/login`);
    if (loginId !== id) return;
    if (data.status === 'ready') { clearAuth(); notice(data.warning || '登录成功，账号已加入分配。', Boolean(data.warning)); await refresh(); return; }
    $('#auth-status').textContent = '等待授权完成，页面会自动更新…';
  } catch (e) { $('#auth-status').textContent = e.message; return; } // keep loginId: 取消登录 must still cancel it on the server
  loginTimer = setTimeout(pollLogin, 3500);
}
async function cancelAuth() {
  const id = loginId; clearTimeout(loginTimer);
  try { if (id) await api(`/api/accounts/${id}/login`, { method: 'DELETE' }); clearAuth(); await refresh(); }
  catch (e) { $('#auth-status').textContent = e.message; loginTimer = setTimeout(pollLogin, 3500); }
}
$('#cancel-auth').addEventListener('click', cancelAuth);
$('#auth-dialog').addEventListener('cancel', (event) => { event.preventDefault(); cancelAuth(); });
$('#account-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const submit = event.submitter; submit.disabled = true;
  try { const result = await api('/api/accounts', { method: 'POST', body: { name: $('#account-name').value, region: $('#account-region').value, ...(snapshot.accountDetailsLoaded ? { loginMethod: $('#account-login-method').value, loginAccount: $('#account-login-account').value } : {}) } }); $('#account-dialog').close(); await beginLogin(result.account.id); }
  catch (e) { notice(e.message, true); await refresh().catch(() => {}); }
  finally { submit.disabled = false; }
});
$('#account-details-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (!detailsId) return;
  const submit = event.submitter; const id = detailsId; const token = adminToken; submit.disabled = true; $('#account-details-error').textContent = '';
  try {
    await api(`/api/accounts/${id}`, { method: 'PATCH', body: { name: $('#details-name').value, loginMethod: $('#details-login-method').value, loginAccount: $('#details-login-account').value } });
    if (adminToken !== token || detailsId !== id) return;
    $('#account-details-dialog').close(); detailsId = ''; notice('账号资料已保存。'); await refresh();
  } catch (e) { if (adminToken === token && detailsId === id) $('#account-details-error').textContent = e.message; }
  finally { submit.disabled = false; }
});
$('#account-list').addEventListener('click', async (event) => {
  const b = event.target.closest('button[data-action]'); if (!b) return;
  const { action, id } = b.dataset; b.disabled = true;
  try {
    const account = snapshot.accounts.find((a) => a.id === id);
    if (action === 'login') await beginLogin(id);
    if (action === 'edit') {
      detailsId = id; $('#details-name').value = account.name; $('#details-nickname').value = account.nickname || (account.uid ? '尚未获取' : '授权后显示');
      $('#details-login-method').value = account.loginMethod || 'unknown'; $('#details-login-account').value = account.loginAccount || ''; $('#account-details-error').textContent = ''; $('#account-details-dialog').showModal();
    }
    if (action === 'toggle') await api(`/api/accounts/${id}`, { method: 'PATCH', body: { enabled: !(account.enabled && !account.attention) } });
    if (action === 'refresh') { const result = await api(`/api/accounts/${id}/refresh`, { method: 'POST', body: {} }); notice(result.error || `已读取 ${result.models.length} 个可用模型。`, Boolean(result.error)); }
    if (action === 'verify') {
      if (verifyingAll || verificationBusy.has(id)) return;
      const token = adminToken; verificationBusy.add(id); render(snapshot);
      try {
        const result = await api(`/api/accounts/${id}/verify`, { method: 'POST', body: {} });
        if (adminToken !== token) return;
        quotaCache.delete(id); notice(`${account.name}：${result.verification.message}`, !result.ok);
      } finally { verificationBusy.delete(id); }
    }
    if (action === 'checkin') {
      if (checkingAll || checkinBusy.has(id)) return;
      const token = adminToken;
      checkinBusy.add(id); updateCheckinNodes(id, null, true);
      try {
        const result = await api(`/api/accounts/${id}/checkin`, { method: 'POST', body: {} });
        if (adminToken !== token) return;
        checkinCache.set(id, { at: Date.now(), value: result.checkin }); quotaCache.delete(id);
        notice(`${account.name}：${checkinText(result.checkin)}`);
      } finally { checkinBusy.delete(id); }
    }
    if (action === 'delete') {
      if (!confirm(`删除账号「${account.name}」？\n此条目在本机保存的登录凭据会一并删除，无法恢复。`)) return;
      const result = await api(`/api/accounts/${id}`, { method: 'DELETE' });
      notice(result.warning || '账号已删除。', Boolean(result.warning));
    }
    await refresh();
  } catch (e) { notice(e.message, true); } finally {
    b.disabled = false;
    if (action === 'checkin') checkinCache.delete(id);
    if (['checkin', 'verify'].includes(action)) await refresh().catch(() => {});
  }
});
$('#verify-all').addEventListener('click', async () => {
  if (verifyingAll || verificationBusy.size > 0) return;
  verifyingAll = true; const token = adminToken; if (snapshot) render(snapshot);
  try {
    const result = await api('/api/verify/all', { method: 'POST', body: {} });
    if (adminToken !== token) return;
    for (const row of result.results) {
      quotaCache.delete(row.accountId);
      const account = snapshot.accounts.find((a) => a.id === row.accountId);
      if (account) account.verification = row.verification;
    }
    const s = result.summary;
    notice(`验证完成：共 ${s.total} 个，可调用 ${s.callable} 个，账号受限 ${s.restricted} 个，其他异常或未完成 ${s.other} 个。详情见各账号下方。`, s.restricted + s.other > 0);
  } catch (e) { if (adminToken === token) notice(e.message, true); }
  finally { verifyingAll = false; if (snapshot && adminToken === token) render(snapshot); await refresh().catch(() => {}); }
});
$('#checkin-all').addEventListener('click', async () => {
  if (checkingAll) return;
  checkingAll = true; const token = adminToken;
  $('#checkin-all').disabled = true; $('#checkin-all').textContent = '签到处理中…';
  if (snapshot) render(snapshot);
  try {
    const result = await api('/api/checkin/all', { method: 'POST', body: {} });
    if (adminToken !== token) return;
    for (const row of result.results) {
      checkinCache.set(row.accountId, { at: Date.now(), value: row.ok ? row.checkin : { state: 'error', message: row.error } });
      quotaCache.delete(row.accountId);
    }
    const s = result.summary;
    notice(`签到完成：新领取 ${s.checkedIn} 个，今日已签 ${s.already} 个，无活动 ${s.noActivity} 个，失败 ${s.failed} 个。`, s.failed > 0);
  } catch (e) { if (adminToken === token) notice(e.message, true); }
  finally { checkingAll = false; $('#checkin-all').textContent = '一键签到'; await refresh().catch(() => {}); }
});
$('#settings-form').addEventListener('submit', async (event) => {
  if (!snapshot?.limitsSettingsLoaded) { event.preventDefault(); return; }
  event.preventDefault(); const settings = Object.fromEntries(new FormData(event.target));
  for (const [key] of policyNumbers) settings[key] = Number(settings[key]);
  for (const [key] of policyBooleans) settings[key] = event.target.elements[key].checked;
  $('#save-settings').disabled = true;
  try { const saved = await api('/api/settings', { method: 'PUT', body: settings }); loadSettings(saved.settings); settingsDirty = false; $('#settings-result').textContent = '全部设置已保存，对后续请求生效'; await refresh(); }
  catch (e) { $('#settings-result').textContent = e.message; }
  finally { $('#save-settings').disabled = !snapshot?.limitsSettingsLoaded; }
});
function loadSettings(settings) {
  for (const [key, value] of Object.entries(settings)) { const field = $('#settings-form').elements[key]; if (field) { if (field.type === 'checkbox') field.checked = value; else field.value = value; } }
}
function renderSettingsWarnings() {
  const form = $('#settings-form');
  const value = (key) => Number(form.elements[key]?.value || 0);
  const tokens = value('maxInputTokens') + value('maxOutputTokens');
  const credits = tokens / 1000 * value('creditPer1kTokens');
  const warnings = [];
  for (const [prefix, label] of [['user', '每用户'], ['account', '每账号'], ['total', '全池']]) {
    if (value(prefix + 'DailyTokens') > 0 && value(prefix + 'DailyTokens') < tokens) warnings.push(`${label}每日 tokens 预算 ${count(value(prefix + 'DailyTokens'))}，不足以接收一次按最大输入/输出申请的 ${count(tokens)} tokens 请求。`);
    if (value(prefix + 'DailyCredits') > 0 && value(prefix + 'DailyCredits') < credits) warnings.push(`${label}每日积分预算 ${value(prefix + 'DailyCredits')}，低于一次满额请求的预留 ${credits.toFixed(3)} 积分。`);
  }
  if (!form.elements.requireUserId.checked) warnings.push('未传用户标识的请求共用一个用户：用户并发、频率、每日预算会一起累计。');
  if (value('defaultOutputTokens') > value('maxOutputTokens')) warnings.push('未指定时的输出不能超过最大输出，否则无法保存。');
  if (value('cooldownMaxMs') < value('cooldownMs')) warnings.push('最长冷却不能小于默认冷却，否则无法保存。');
  for (const key of ['queueTimeoutMs', 'firstByteTimeoutMs', 'workerQueueTimeoutMs', 'searchTimeoutMs']) if (value(key) > value('requestTimeoutMs')) warnings.push(`${form.elements[key].closest('label').firstChild.textContent}超过整次请求期限，实际会先被整次请求期限终止。`);
  const box = $('#settings-warnings'); box.replaceChildren();
  box.append(el('strong', '', '预算与配置提醒' + (settingsDirty ? '（当前为未保存值）' : '')));
  if (warnings.length) { const list = el('ul'); for (const message of warnings) list.append(el('li', '', message)); box.append(list); }
  else box.append(el('p', '', '各项每日预算可容纳一次满额请求；仍需扣除当天已占用额度。'));
}
$('#settings-form').addEventListener('input', () => { settingsDirty = true; $('#settings-result').textContent = '有未保存的修改'; renderSettingsWarnings(); });
$('#reload-settings').addEventListener('click', async () => {
  if (settingsDirty && !confirm('重新读取会放弃本页未保存的修改，继续吗？')) return;
  try { const data = await api('/api/status'); settingsDirty = false; settingsLoaded = false; render(data); $('#settings-result').textContent = '已读取服务当前保存值'; }
  catch (error) { $('#settings-result').textContent = error.message; }
});
const fieldGroups = new Map();
const fieldNodes = new Map();
for (const [id, title, description, keys] of policyGroups) {
  const section = el('section', 'settings-section'); section.id = 'settings-' + id;
  section.append(el('h3', '', title), el('p', 'muted', description));
  const grid = el('div', 'settings-grid'); section.append(grid); $('#policy-fields').append(section);
  for (const key of keys) fieldGroups.set(key, grid);
}
for (const [key, label, value, min, max] of policyNumbers) {
  const field = el('label', '', label), input = el('input'); input.type = 'number'; input.name = key; input.value = value; input.min = min; input.max = max; input.step = key === 'creditPer1kTokens' || key.endsWith('Credits') ? 'any' : '1'; input.required = true; field.append(input);
  field.append(el('small', '', (policyHelp[key] ? policyHelp[key] + ' ' : '') + `可填 ${min.toLocaleString()}～${max.toLocaleString()}。`));
  fieldGroups.get(key).append(field); fieldNodes.set(key, field);
}
for (const [key, label] of policyBooleans) {
  const wrap = el('div'), field = el('label', 'checkbox-label'), input = el('input'); input.type = 'checkbox'; input.name = key; field.append(input, document.createTextNode(label)); wrap.append(field, el('small', '', policyHelp[key])); fieldGroups.get(key).append(wrap); fieldNodes.set(key, wrap);
}
for (const [, , , keys] of policyGroups) for (const key of keys) fieldGroups.get(key).append(fieldNodes.get(key));
$('#circuit-list').addEventListener('click', async (event) => {
  const b = event.target.closest('[data-action="resume-circuit"]'); if (!b) return; b.disabled = true;
  try { await api('/api/protection/resume', { method: 'POST', body: { key: b.dataset.id } }); notice('已恢复该区域模型；被单独暂停的账号仍需确认后启用。'); await refresh(); }
  catch (e) { notice(e.message, true); } finally { b.disabled = false; }
});
$('#copy-url').addEventListener('click', async () => { try { await navigator.clipboard.writeText(snapshot?.apiBaseUrl || location.origin + '/v1'); notice('已复制 Base URL。'); } catch { notice('复制失败，请手动复制页面上的地址。', true); } });
$('#copy-key').addEventListener('click', async () => { try { const data = await api('/api/connection'); await navigator.clipboard.writeText(data.apiKey); notice('已复制 API Key，可粘贴到客户端。'); } catch { notice('复制失败，请从新项目的 .data/access.json 读取 apiToken。', true); } });
for (const id of ['account-login-method', 'details-login-method']) for (const [value, label] of loginMethods) { const option = el('option', '', label); option.value = value; $('#' + id).append(option); }
setInterval(() => refresh().catch(() => {}), 5000);
if (adminToken) refresh().catch(() => { signedIn(false); $('#login-error').textContent = '管理令牌失效或服务未启动，请重新连接。'; });
