/* ═══════════════════════════════════════════════════════════════
   教会管理系统扩展（church-admin.js）
   —— 加载在 app.js 之后，不改动 app.js 本身
   1. 账号角色：admin 管理员 / attendance 点名账号 / worship 排班账号 / 游客
   2. 点名模块：签到、会众名单、分组、报表（数据与排班共用同一个 Supabase）
   3. 账号管理（管理员）与旧点名系统数据导入（管理员，一次性）
   ═══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  // ── 旧点名系统（仅导入时用，anon key 本来就是公开的前端密钥）──
  const OLD_SB_URL = 'https://wvkijssxafojelbgjocb.supabase.co';
  const OLD_SB_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind2a2lqc3N4YWZvamVsYmdqb2NiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE5NjUwODksImV4cCI6MjA5NzU0MTA4OX0.6et5UayBT7LXUAR2w73SaWR1s7j0UajC_QnbkmHRCPQ';

  const ROLE_LABEL = { admin: '管理员', attendance: '点名账号', worship: '排班账号', none: '未授权账号' };
  const GENDER_NOTE_RE = /^\[\[gender:(男|女)\]\]\n?/;

  const S = {
    session: null, email: '', role: null, roleLoaded: false, legacy: false,
    open: false, tab: 'checkin', autoOpened: false,
    members: [], groups: [], present: new Set(), date: localDate(),
    filter: 'all', groupFilter: 'all', search: '', memberSearch: '',
    reportMode: 'month', reportMonth: localDate().slice(0, 7), reportYear: String(new Date().getFullYear()),
    reportData: null, loaded: false, busy: false,
  };

  // ── 小工具 ────────────────────────────────────────────────
  function localDate(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg) { if (typeof showToast === 'function') showToast(msg); else alert(msg); }
  function client() {
    try { if (typeof initSupabaseClient === 'function' && initSupabaseClient()) return supabaseClient; } catch (e) {}
    return null;
  }
  const canRota = () => S.session && (S.role === 'admin' || S.role === 'worship');
  const canAttend = () => S.session && (S.role === 'admin' || S.role === 'attendance');
  const isAdminRole = () => S.session && S.role === 'admin';
  const $ = id => document.getElementById(id);

  async function fetchAll(build) {          // Supabase 默认单次最多 1000 行，这里自动翻页
    const out = []; const size = 1000;
    for (let from = 0; ; from += size) {
      const { data, error } = await build().range(from, from + size - 1);
      if (error) throw error;
      out.push(...data);
      if (data.length < size) break;
    }
    return out;
  }

  // ── 角色解析 ──────────────────────────────────────────────
  async function resolveRole() {
    const c = client();
    if (!c) { S.session = null; S.role = null; S.roleLoaded = true; return; }
    try {
      const { data } = await c.auth.getSession();
      S.session = data?.session || null;
      S.email = (S.session?.user?.email || '').toLowerCase();
      if (!S.session) { S.role = null; S.roleLoaded = true; return; }
      const { data: row, error } = await c.from('user_roles').select('role,label').eq('email', S.email).maybeSingle();
      if (error) {
        // user_roles 表还没建（没运行 merge_schema.sql）：沿用旧行为——登录即管理员
        console.warn('user_roles 读取失败，按旧规则当作管理员', error);
        S.role = 'admin'; S.legacy = true;
      } else {
        S.role = row ? row.role : 'none';
        S.legacy = false;
      }
    } catch (e) {
      console.error(e);
      S.role = S.session ? 'admin' : null;
    }
    S.roleLoaded = true;
  }

  function applyRole() {
    if (typeof isAdmin !== 'undefined') isAdmin = !!canRota();   // 只有管理员/排班账号能改排班
    if (typeof updateAdminUI === 'function') updateAdminUI();
    if (typeof render === 'function') { try { render(); } catch (e) {} }
    syncEntry();
    if (S.session && S.role === 'attendance' && !S.autoOpened) { S.autoOpened = true; openPage(); }  // 点名账号：直接进点名页
    if (S.open && !canAttend()) closePage();
  }

  async function refreshRole() { await resolveRole(); applyRole(); }

  // ── 顶栏入口 / 身份徽章 ───────────────────────────────────
  function ensureEntryButton() {
    if ($('caEntryBtn')) return;
    const host = document.querySelector('.app-topbar-icons');
    if (!host) return;
    const btn = document.createElement('button');
    btn.id = 'caEntryBtn';
    btn.className = 'songlib-entry-btn';
    btn.style.display = 'none';
    btn.title = '点名与会众管理';
    btn.innerHTML = '<i class="ti ti-clipboard-check"></i><span class="tb-btn-label">点名</span>';
    btn.onclick = openPage;
    host.insertBefore(btn, host.children[2] || null);
  }

  function syncEntry() {
    ensureEntryButton();
    const entry = $('caEntryBtn');
    if (entry) entry.style.display = canAttend() ? 'flex' : 'none';

    const adminBadge = $('topbarAdminBadge'), guestBadge = $('topbarGuestBadge');
    if (!adminBadge || !guestBadge) return;
    if (S.session) {
      guestBadge.style.display = 'none';
      adminBadge.style.display = 'flex';
      adminBadge.innerHTML = `<i class="ti ti-shield-check"></i>${esc(ROLE_LABEL[S.role] || '已登录')}`;
      // 非管理员（没有顶栏“管理”菜单）也要能退出
      adminBadge.style.cursor = canRota() ? '' : 'pointer';
      adminBadge.onclick = canRota() ? null : () => { if (confirm('退出登录？')) logoutAll(); };
    } else {
      adminBadge.style.display = 'none';
      guestBadge.style.display = 'flex';
    }
  }

  async function logoutAll() {
    const c = client();
    if (c) await c.auth.signOut();
    S.session = null; S.role = null; S.autoOpened = false;
    closePage();
    applyRole();
  }

  // ── 包装 app.js 里的登录 / 退出 / 刷新状态函数 ────────────
  function wrapAppFunctions() {
    if (typeof updateAdminUI === 'function') {
      const orig = updateAdminUI;
      updateAdminUI = function () {
        if (S.roleLoaded && typeof isAdmin !== 'undefined') isAdmin = !!canRota();
        const r = orig.apply(this, arguments);
        syncEntry();
        return r;
      };
    }
    if (typeof syncAuthState === 'function') {
      const orig = syncAuthState;
      syncAuthState = async function () { await orig.apply(this, arguments); await refreshRole(); };
    }
    if (typeof doLogin === 'function') {
      const orig = doLogin;
      doLogin = async function () { await orig.apply(this, arguments); await refreshRole(); };
    }
    if (typeof logout === 'function') {
      const orig = logout;
      logout = async function () { await orig.apply(this, arguments); S.session = null; S.role = null; S.autoOpened = false; syncEntry(); };
    }
  }

  // ═══════════════════ 点名页面 ═══════════════════════════════
  function root() {
    let el = $('churchAdminRoot');
    if (!el) { el = document.createElement('div'); el.id = 'churchAdminRoot'; document.body.appendChild(el); }
    return el;
  }

  function openPage() {
    if (!canAttend()) { toast('没有点名权限'); return; }
    S.open = true;
    document.body.classList.add('ca-open');
    renderShell();
    loadData();
  }
  function closePage() {
    S.open = false;
    document.body.classList.remove('ca-open');
    const el = $('churchAdminRoot'); if (el) el.innerHTML = '';
  }

  function renderShell() {
    const tabs = [['checkin', '签到'], ['members', '会众'], ['report', '报表']];
    if (isAdminRole()) tabs.push(['accounts', '账号']);
    root().innerHTML = `
      <div class="ca-page">
        <div class="ca-header">
          <button class="ca-icon-btn" onclick="ChurchAdmin.close()" title="返回排班表"><i class="ti ti-arrow-left"></i></button>
          <div class="ca-title">点名与会众<span class="ca-role">${esc(ROLE_LABEL[S.role] || '')}</span></div>
          <button class="ca-icon-btn" onclick="ChurchAdmin.logout()" title="退出登录"><i class="ti ti-logout"></i></button>
        </div>
        <div class="ca-tabs">${tabs.map(([k, t]) => `<button class="ca-tab ${S.tab === k ? 'active' : ''}" onclick="ChurchAdmin.tab('${k}')">${t}</button>`).join('')}</div>
        <div class="ca-body" id="caBody"></div>
        <div id="caSheetHost"></div>
      </div>`;
    renderTab();
  }

  async function loadData() {
    const c = client(); if (!c) return;
    $('caBody') && ($('caBody').innerHTML = '<div class="ca-empty">正在加载…</div>');
    try {
      const [members, groups] = await Promise.all([
        fetchAll(() => c.from('members').select('*').order('sort_order').order('id')),
        fetchAll(() => c.from('groups').select('*').order('type').order('name')),
      ]);
      S.members = members; S.groups = groups;
      await loadPresent();
      S.loaded = true;
    } catch (e) {
      console.error(e);
      $('caBody').innerHTML = `<div class="ca-empty">加载失败：${esc(e.message || e)}<br><small>请确认已运行 merge_schema.sql</small></div>`;
      return;
    }
    renderTab();
  }

  async function loadPresent() {
    const c = client();
    const rows = await fetchAll(() => c.from('attendance').select('member_id').eq('date', S.date));
    S.present = new Set(rows.map(r => r.member_id));
  }

  function renderTab() {
    if (!$('caBody')) return;
    document.querySelectorAll('.ca-tab').forEach((b, i) => {
      const keys = ['checkin', 'members', 'report', 'accounts']; b.classList.toggle('active', keys[i] === S.tab);
    });
    if (!S.loaded && S.tab !== 'accounts') return;
    ({ checkin: renderCheckin, members: renderMembers, report: renderReport, accounts: renderAccounts }[S.tab] || renderCheckin)();
  }

  // ── 签到 ─────────────────────────────────────────────────
  const groupName = id => (S.groups.find(g => g.id === id) || {}).name || '';
  const memberSub = m => [groupName(m.family_group_id), groupName(m.ministry_group_id)].filter(Boolean).join(' · ') || '未分组';

  function renderCheckin() {
    const total = S.members.length, present = S.members.filter(m => S.present.has(m.id)).length;
    const rate = total ? Math.round(present / total * 100) : 0;
    const fam = S.groups.filter(g => g.type === 'family'), min = S.groups.filter(g => g.type === 'ministry');
    $('caBody').innerHTML = `
      <div class="ca-card">
        <div class="ca-row">
          <input type="date" class="ca-input" id="caDate" value="${S.date}" onchange="ChurchAdmin.setDate(this.value)">
          <button class="ca-btn ghost" onclick="ChurchAdmin.setDate('${localDate()}')">今天</button>
        </div>
        <div class="ca-stats">
          <div><b>${total}</b><span>总人数</span></div>
          <div class="ok"><b>${present}</b><span>已到</span></div>
          <div class="no"><b>${total - present}</b><span>未到</span></div>
          <div><b>${rate}%</b><span>出席率</span></div>
        </div>
        <div class="ca-row">
          <input class="ca-input" id="caSearch" placeholder="搜索姓名…" value="${esc(S.search)}" oninput="ChurchAdmin.setSearch(this.value)">
          <select class="ca-input" style="max-width:130px" onchange="ChurchAdmin.setGroupFilter(this.value)">
            <option value="all">全部分组</option>
            ${fam.length ? `<optgroup label="小组">${fam.map(g => `<option value="${g.id}" ${String(S.groupFilter) === String(g.id) ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</optgroup>` : ''}
            ${min.length ? `<optgroup label="事工组">${min.map(g => `<option value="${g.id}" ${String(S.groupFilter) === String(g.id) ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</optgroup>` : ''}
          </select>
        </div>
        <div class="ca-chips">
          ${[['all', '全部'], ['present', '已到'], ['absent', '未到']].map(([k, t]) => `<button class="ca-chip ${S.filter === k ? 'active' : ''}" onclick="ChurchAdmin.setFilter('${k}')">${t}</button>`).join('')}
        </div>
        <div class="ca-row">
          <button class="ca-btn ghost" onclick="ChurchAdmin.markAll(true)">全员出席</button>
          <button class="ca-btn ghost" onclick="ChurchAdmin.markAll(false)">清空</button>
          <button class="ca-btn" onclick="ChurchAdmin.finalize()">完成点名</button>
        </div>
      </div>
      <div class="ca-list" id="caList"></div>`;
    renderCheckinList();
  }

  function renderCheckinList() {
    const el = $('caList'); if (!el) return;
    const q = S.search.trim().toLowerCase();
    const list = S.members.map((m, i) => ({ m, i })).filter(({ m }) => {
      if (q && !m.name.toLowerCase().includes(q)) return false;
      if (S.groupFilter !== 'all' && String(m.family_group_id) !== String(S.groupFilter) && String(m.ministry_group_id) !== String(S.groupFilter)) return false;
      const p = S.present.has(m.id);
      if (S.filter === 'present' && !p) return false;
      if (S.filter === 'absent' && p) return false;
      return true;
    });
    el.innerHTML = list.length ? list.map(({ m, i }) => {
      const p = S.present.has(m.id);
      return `<div class="ca-member ${p ? 'present' : ''}" onclick="ChurchAdmin.toggle(${m.id})">
        <div class="ca-num">${i + 1}</div>
        <div class="ca-mname">${esc(m.name)}<small>${esc(memberSub(m))}</small></div>
        <div class="ca-check">${p ? '✓' : ''}</div></div>`;
    }).join('') : '<div class="ca-empty">没有找到会众</div>';
  }

  async function toggle(id) {
    const c = client(), was = S.present.has(id);
    was ? S.present.delete(id) : S.present.add(id);
    renderCheckin();
    try {
      const { error } = was
        ? await c.from('attendance').delete().eq('member_id', id).eq('date', S.date)
        : await c.from('attendance').upsert({ member_id: id, date: S.date }, { onConflict: 'member_id,date', ignoreDuplicates: true });
      if (error) throw error;
    } catch (e) {
      was ? S.present.add(id) : S.present.delete(id);
      renderCheckin(); toast('❌ 保存失败：' + (e.message || e));
    }
  }

  async function markAll(on) {
    const c = client(), prev = new Set(S.present);
    on ? S.members.forEach(m => S.present.add(m.id)) : S.present.clear();
    renderCheckin();
    try {
      if (on) {
        const rows = S.members.map(m => ({ member_id: m.id, date: S.date }));
        for (let i = 0; i < rows.length; i += 200) {
          const { error } = await c.from('attendance').upsert(rows.slice(i, i + 200), { onConflict: 'member_id,date', ignoreDuplicates: true });
          if (error) throw error;
        }
      } else {
        const { error } = await c.from('attendance').delete().eq('date', S.date);
        if (error) throw error;
      }
      toast(on ? '✅ 全员出席' : '已清空');
    } catch (e) { S.present = prev; renderCheckin(); toast('❌ 失败：' + (e.message || e)); }
  }

  function finalize() {
    const c = client();
    const present = S.members.filter(m => S.present.has(m.id)).map(m => ({ id: m.id, name: m.name }));
    const absent = S.members.filter(m => !S.present.has(m.id)).map(m => ({ id: m.id, name: m.name }));
    const total = S.members.length;
    sheet(`<div class="ca-sheet-title">完成 ${esc(S.date)} 点名</div>
      <p class="ca-hint">到 ${present.length} 人，未到 ${absent.length} 人。保存后月报/年报读取这份记录；已有记录会被覆盖。</p>
      <div class="ca-row"><button class="ca-btn ghost" onclick="ChurchAdmin.sheetClose()">取消</button>
      <button class="ca-btn" id="caFinalizeGo">确定保存</button></div>`);
    $('caFinalizeGo').onclick = async () => {
      try {
        const { error } = await c.from('service_records').upsert({
          service_date: S.date, total_count: total, present_count: present.length, absent_count: absent.length,
          attendance_rate: total ? Math.round(present.length / total * 100) : 0,
          present_members_json: present, absent_members_json: absent, updated_at: new Date().toISOString(),
        }, { onConflict: 'service_date' });
        if (error) throw error;
        const text = `${S.date} 未到名单（${absent.length}人）\n` + absent.map(a => a.name).join('、');
        sheet(`<div class="ca-sheet-title">✅ 已保存</div>
          <p class="ca-hint">${esc(text).replace(/\n/g, '<br>')}</p>
          <div class="ca-row"><button class="ca-btn ghost" onclick="ChurchAdmin.copy(${esc(JSON.stringify(JSON.stringify(text)))})">复制名单</button>
          <button class="ca-btn" onclick="ChurchAdmin.sheetClose()">完成</button></div>`);
      } catch (e) { toast('❌ 保存失败：' + (e.message || e)); }
    };
  }

  // ── 会众名单 / 分组 ───────────────────────────────────────
  function renderMembers() {
    $('caBody').innerHTML = `
      <div class="ca-card">
        <div class="ca-row">
          <input class="ca-input" placeholder="搜索姓名…" value="${esc(S.memberSearch)}" oninput="ChurchAdmin.setMemberSearch(this.value)">
          <button class="ca-btn" onclick="ChurchAdmin.editMember()">＋ 新人</button>
        </div>
        <div class="ca-row"><button class="ca-btn ghost" onclick="ChurchAdmin.groupMgr()">👥 管理分组</button>
        <span class="ca-hint" style="margin:0">共 ${S.members.length} 人</span></div>
      </div>
      <div class="ca-list" id="caMemberList"></div>`;
    renderMemberList();
  }
  function renderMemberList() {
    const el = $('caMemberList'); if (!el) return;
    const q = S.memberSearch.trim().toLowerCase();
    const list = S.members.filter(m => !q || m.name.toLowerCase().includes(q));
    el.innerHTML = list.length ? list.map(m => `
      <div class="ca-member" onclick="ChurchAdmin.editMember(${m.id})">
        <div class="ca-num">${S.members.indexOf(m) + 1}</div>
        <div class="ca-mname">${esc(m.name)}<small>${esc(memberSub(m))}${m.phone ? ' · ' + esc(m.phone) : ''}</small></div>
        <i class="ti ti-chevron-right" style="color:#b6b6ac"></i></div>`).join('') : '<div class="ca-empty">没有找到会众</div>';
  }

  function memberGender(m) { return m.gender || ((m.note || '').match(GENDER_NOTE_RE)?.[1] || ''); }

  function editMember(id) {
    const m = id ? S.members.find(x => x.id === id) : null;
    const opt = (type, sel) => `<option value="">未分组</option>` + S.groups.filter(g => g.type === type)
      .map(g => `<option value="${g.id}" ${g.id === sel ? 'selected' : ''}>${esc(g.name)}</option>`).join('');
    sheet(`<div class="ca-sheet-title">${m ? '编辑会众' : '新人登记'}</div>
      <label class="ca-label">姓名</label><input class="ca-input" id="cmName" value="${esc(m?.name || '')}">
      <label class="ca-label">性别</label>
      <select class="ca-input" id="cmGender"><option value="">未填</option><option ${memberGender(m || {}) === '男' ? 'selected' : ''}>男</option><option ${memberGender(m || {}) === '女' ? 'selected' : ''}>女</option></select>
      <label class="ca-label">电话</label><input class="ca-input" id="cmPhone" value="${esc(m?.phone || '')}">
      <label class="ca-label">邮箱</label><input class="ca-input" id="cmEmail" value="${esc(m?.email || '')}">
      <label class="ca-label">小组</label><select class="ca-input" id="cmFam">${opt('family', m?.family_group_id)}</select>
      <label class="ca-label">事工组</label><select class="ca-input" id="cmMin">${opt('ministry', m?.ministry_group_id)}</select>
      <label class="ca-label">备注</label><textarea class="ca-input" id="cmNote" rows="2">${esc(m ? (m.note || '').replace(GENDER_NOTE_RE, '') : '')}</textarea>
      <div class="ca-row" style="margin-top:12px">
        ${m ? '<button class="ca-btn danger" id="cmDel">删除</button>' : ''}
        <button class="ca-btn ghost" onclick="ChurchAdmin.sheetClose()">取消</button>
        <button class="ca-btn" id="cmSave">保存</button></div>`);
    $('cmSave').onclick = () => saveMember(m);
    if (m) $('cmDel').onclick = () => deleteMember(m);
  }

  async function saveMember(m) {
    const c = client(), name = $('cmName').value.trim();
    if (!name) { toast('请输入姓名'); return; }
    const payload = {
      name, gender: $('cmGender').value || null, phone: $('cmPhone').value.trim() || null,
      email: $('cmEmail').value.trim() || null, note: $('cmNote').value.trim() || null,
      family_group_id: parseInt($('cmFam').value) || null, ministry_group_id: parseInt($('cmMin').value) || null,
    };
    try {
      if (m) {
        const { error } = await c.from('members').update(payload).eq('id', m.id); if (error) throw error;
      } else {
        payload.sort_order = (S.members.reduce((a, x) => Math.max(a, x.sort_order || 0), 0)) + 1;
        const { error } = await c.from('members').insert(payload); if (error) throw error;
      }
      sheetClose(); toast('✅ 已保存');
      await loadData();
    } catch (e) { toast('❌ 保存失败：' + (e.message || e)); }
  }

  async function deleteMember(m) {
    if (!confirm(`确定删除「${m.name}」？其签到记录也会一并删除，无法恢复。`)) return;
    const { error } = await client().from('members').delete().eq('id', m.id);
    if (error) { toast('❌ 删除失败：' + error.message); return; }
    sheetClose(); toast('已删除'); await loadData();
  }

  function groupMgr() {
    const block = (type, title) => `<div class="ca-label">${title}</div>` + (S.groups.filter(g => g.type === type).map(g => `
      <div class="ca-member" style="cursor:default"><div class="ca-mname" style="font-size:14px">${esc(g.name)}</div>
      <button class="ca-btn ghost sm" onclick="ChurchAdmin.renameGroup(${g.id})">改名</button>
      <button class="ca-btn danger sm" onclick="ChurchAdmin.deleteGroup(${g.id})">删除</button></div>`).join('') || '<div class="ca-hint">暂无</div>')
      + `<button class="ca-btn ghost sm" style="margin:6px 0 10px" onclick="ChurchAdmin.addGroup('${type}')">＋ 添加</button>`;
    sheet(`<div class="ca-sheet-title">管理分组</div>${block('family', '小组')}${block('ministry', '事工组')}
      <div class="ca-row"><button class="ca-btn" onclick="ChurchAdmin.sheetClose()">完成</button></div>`);
  }
  async function addGroup(type) {
    const name = (prompt(type === 'family' ? '新小组名称：' : '新事工组名称：') || '').trim(); if (!name) return;
    const { error } = await client().from('groups').insert({ name, type });
    if (error) return toast('❌ ' + error.message);
    await loadData(); groupMgr();
  }
  async function renameGroup(id) {
    const g = S.groups.find(x => x.id === id), name = (prompt('修改组名：', g?.name || '') || '').trim(); if (!name) return;
    const { error } = await client().from('groups').update({ name }).eq('id', id);
    if (error) return toast('❌ ' + error.message);
    await loadData(); groupMgr();
  }
  async function deleteGroup(id) {
    if (!confirm('删除此分组？会众不会被删除，只是取消分组。')) return;
    const { error } = await client().from('groups').delete().eq('id', id);
    if (error) return toast('❌ ' + error.message);
    await loadData(); groupMgr();
  }

  // ── 报表 ─────────────────────────────────────────────────
  function sundaysOfMonth(ym) {
    const [y, m] = ym.split('-').map(Number), out = [];
    for (let d = new Date(y, m - 1, 1); d.getMonth() === m - 1; d.setDate(d.getDate() + 1)) if (d.getDay() === 0) out.push(localDate(d));
    return out;
  }
  const sundaysOfYear = y => Array.from({ length: 12 }, (_, i) => sundaysOfMonth(`${y}-${String(i + 1).padStart(2, '0')}`)).flat();

  function renderReport() {
    const years = []; for (let y = new Date().getFullYear(); y >= new Date().getFullYear() - 5; y--) years.push(y);
    $('caBody').innerHTML = `
      <div class="ca-card">
        <div class="ca-chips">
          <button class="ca-chip ${S.reportMode === 'month' ? 'active' : ''}" onclick="ChurchAdmin.reportMode('month')">月度</button>
          <button class="ca-chip ${S.reportMode === 'year' ? 'active' : ''}" onclick="ChurchAdmin.reportMode('year')">年度</button>
        </div>
        <div class="ca-row">
          ${S.reportMode === 'month'
        ? `<input type="month" class="ca-input" value="${S.reportMonth}" onchange="ChurchAdmin.reportPick(this.value)">`
        : `<select class="ca-input" onchange="ChurchAdmin.reportPick(this.value)">${years.map(y => `<option ${String(y) === S.reportYear ? 'selected' : ''}>${y}</option>`).join('')}</select>`}
          <button class="ca-btn ghost" onclick="ChurchAdmin.copyReport()">复制文字</button>
        </div>
      </div>
      <div id="caReport"><div class="ca-empty">正在统计…</div></div>`;
    buildReport();
  }

  async function buildReport() {
    const c = client(), month = S.reportMode === 'month';
    const dates = month ? sundaysOfMonth(S.reportMonth) : sundaysOfYear(S.reportYear);
    const from = dates[0] || (month ? S.reportMonth + '-01' : S.reportYear + '-01-01');
    const to = month ? S.reportMonth + '-31' : S.reportYear + '-12-31';
    const [recs, att] = await Promise.all([
      fetchAll(() => c.from('service_records').select('*').gte('service_date', from).lte('service_date', to)),
      fetchAll(() => c.from('attendance').select('member_id,date').gte('date', from).lte('date', to)),
    ]);
    const recMap = Object.fromEntries(recs.map(r => [r.service_date, r]));
    const presentBy = {};
    att.forEach(a => (presentBy[a.date] = presentBy[a.date] || new Set()).add(a.member_id));
    recs.forEach(r => { presentBy[r.service_date] = new Set((r.present_members_json || []).map(x => x.id)); });
    const held = dates.filter(d => recMap[d] || presentBy[d]);           // 有记录的聚会
    const total = S.members.length;
    const weeks = held.map(d => {
      const rec = recMap[d], p = rec ? rec.present_count : (presentBy[d]?.size || 0), t = rec ? rec.total_count : total;
      return { date: d, present: p, total: t, rate: t ? Math.round(p / t * 100) : 0, done: !!rec };
    });
    const stats = S.members.map(m => {
      const n = held.filter(d => presentBy[d]?.has(m.id)).length;
      return { name: m.name, n, total: held.length, rate: held.length ? Math.round(n / held.length * 100) : 0 };
    }).sort((a, b) => a.rate - b.rate);
    const avg = weeks.length ? Math.round(weeks.reduce((s, w) => s + w.rate, 0) / weeks.length) : 0;
    const alerts = stats.filter(s => s.rate < 60 && held.length >= 2);
    S.reportData = { weeks, stats, avg, alerts };

    let html = `<div class="ca-stats"><div><b>${held.length}</b><span>有记录聚会</span></div><div><b>${avg}%</b><span>平均出席率</span></div><div class="no"><b>${alerts.length}</b><span>需关注</span></div></div>
      <div class="ca-card"><div class="ca-sheet-title">每次聚会</div>${weeks.map(w => `<div class="ca-line"><span>${w.date}${w.done ? '' : ' <small>（未点“完成”）</small>'}</span><span>${w.present}/${w.total} · ${w.rate}%</span></div>`).join('') || '<div class="ca-hint">这段时间还没有点名记录</div>'}</div>`;
    if (alerts.length) html += `<div class="ca-card"><div class="ca-sheet-title" style="color:#d6453d">⚠ 需关注（出席率低于60%）</div>${alerts.map(a => `<div class="ca-line"><span>${esc(a.name)}</span><span>${a.n}/${a.total} · ${a.rate}%</span></div>`).join('')}</div>`;
    html += `<div class="ca-card"><div class="ca-sheet-title">全体出席详情</div>${stats.map(a => `<div class="ca-line"><span>${esc(a.name)}</span><span class="${a.rate >= 80 ? 'hi' : a.rate >= 60 ? 'mid' : 'lo'}">${a.n}/${a.total} · ${a.rate}%</span></div>`).join('')}</div>`;
    const el = $('caReport'); if (el) el.innerHTML = html;
  }

  function reportText() {
    const d = S.reportData; if (!d) return '';
    const title = S.reportMode === 'month' ? S.reportMonth + ' 月报' : S.reportYear + ' 年报';
    return `${title}\n平均出席率 ${d.avg}%\n` + d.weeks.map(w => `${w.date}  ${w.present}/${w.total}  ${w.rate}%`).join('\n')
      + (d.alerts.length ? `\n需关注：${d.alerts.map(a => a.name).join('、')}` : '');
  }

  // ── 账号管理（管理员）+ 旧数据导入 ────────────────────────
  async function renderAccounts() {
    if (!isAdminRole()) return;
    $('caBody').innerHTML = '<div class="ca-empty">正在加载…</div>';
    const { data, error } = await client().from('user_roles').select('*').order('role').order('email');
    if (error) { $('caBody').innerHTML = `<div class="ca-empty">读取失败：${esc(error.message)}<br><small>请先运行 merge_schema.sql</small></div>`; return; }
    $('caBody').innerHTML = `
      <div class="ca-card">
        <div class="ca-sheet-title">账号与权限</div>
        <p class="ca-hint">管理员：全部功能 ／ 点名账号：只进点名页 ／ 排班账号：只能改排班。<br>
        新账号需先在 Supabase 后台 Authentication → Users 里创建（邮箱+密码），再在这里登记角色。游客无需账号。</p>
        ${data.map(r => `<div class="ca-member" style="cursor:default"><div class="ca-mname">${esc(r.email)}<small>${esc(ROLE_LABEL[r.role] || r.role)}${r.label ? ' · ' + esc(r.label) : ''}</small></div>
          <button class="ca-btn danger sm" onclick="ChurchAdmin.delRole('${esc(r.email)}')">移除</button></div>`).join('') || '<div class="ca-hint">暂无</div>'}
        <button class="ca-btn" style="margin-top:10px" onclick="ChurchAdmin.addRole()">＋ 登记账号角色</button>
      </div>
      <div class="ca-card">
        <div class="ca-sheet-title">从旧点名系统导入数据</div>
        <p class="ca-hint">把旧系统的会众名单、分组、历史签到、点名汇总一次性复制进当前数据库。新库已有会众时会先让你确认。</p>
        <button class="ca-btn ghost" onclick="ChurchAdmin.importOld()">开始导入…</button>
      </div>`;
  }

  function addRole() {
    sheet(`<div class="ca-sheet-title">登记账号角色</div>
      <label class="ca-label">登录邮箱（需已在 Supabase Auth 创建）</label><input class="ca-input" id="crEmail" type="email">
      <label class="ca-label">角色</label><select class="ca-input" id="crRole"><option value="attendance">点名账号</option><option value="worship">排班账号</option><option value="admin">管理员</option></select>
      <label class="ca-label">备注名</label><input class="ca-input" id="crLabel" placeholder="如：签到组长">
      <div class="ca-row" style="margin-top:12px"><button class="ca-btn ghost" onclick="ChurchAdmin.sheetClose()">取消</button><button class="ca-btn" id="crSave">保存</button></div>`);
    $('crSave').onclick = async () => {
      const email = $('crEmail').value.trim().toLowerCase(); if (!email) return toast('请输入邮箱');
      const { error } = await client().from('user_roles').upsert({ email, role: $('crRole').value, label: $('crLabel').value.trim() || null }, { onConflict: 'email' });
      if (error) return toast('❌ ' + error.message);
      sheetClose(); renderAccounts();
    };
  }
  async function delRole(email) {
    if (email.toLowerCase() === S.email) return toast('不能移除自己的角色');
    if (!confirm(`移除 ${email} 的角色？该账号将变成无权限账号。`)) return;
    const { error } = await client().from('user_roles').delete().eq('email', email);
    if (error) return toast('❌ ' + error.message);
    renderAccounts();
  }

  function importOld() {
    sheet(`<div class="ca-sheet-title">导入旧点名系统数据</div>
      <label class="ca-label">旧系统 Supabase 地址</label><input class="ca-input" id="ioUrl" value="${esc(OLD_SB_URL)}">
      <label class="ca-label">旧系统 anon key</label><textarea class="ca-input" id="ioKey" rows="3">${esc(OLD_SB_KEY)}</textarea>
      <pre class="ca-log" id="ioLog">导入内容：分组 → 会众 → 历史签到 → 点名汇总。\n旧系统的账号密码是明文存放的，不会复制；请用上面的“登记账号角色”重新建账号。</pre>
      <div class="ca-row"><button class="ca-btn ghost" onclick="ChurchAdmin.sheetClose()">关闭</button><button class="ca-btn" id="ioGo">开始导入</button></div>`);
    $('ioGo').onclick = runImport;
  }

  async function runImport() {
    const log = m => { const el = $('ioLog'); if (el) { el.textContent += '\n' + m; el.scrollTop = el.scrollHeight; } };
    const url = $('ioUrl').value.trim().replace(/\/+$/, ''), key = $('ioKey').value.trim();
    const c = client(); $('ioGo').disabled = true;
    const old = async (table, query = '') => {
      const out = [];
      for (let off = 0; ; off += 1000) {
        const r = await fetch(`${url}/rest/v1/${table}?${query}${query ? '&' : ''}limit=1000&offset=${off}`, { headers: { apikey: key, Authorization: 'Bearer ' + key } });
        if (!r.ok) throw new Error(`读取旧库 ${table} 失败：${r.status} ${await r.text()}`);
        const rows = await r.json(); out.push(...rows); if (rows.length < 1000) break;
      }
      return out;
    };
    try {
      const { count } = await c.from('members').select('id', { count: 'exact', head: true });
      if (count > 0 && !confirm(`当前库里已有 ${count} 名会众，继续导入会产生重复。确定继续？`)) { log('已取消'); $('ioGo').disabled = false; return; }

      log('读取旧库…');
      const [oGroups, oMembers, oAtt, oRecs] = await Promise.all([
        old('groups', 'order=id.asc'), old('members', 'order=sort_order.asc,id.asc'),
        old('attendance', 'order=id.asc'), old('service_records', 'order=service_date.asc'),
      ]);
      log(`分组 ${oGroups.length}，会众 ${oMembers.length}，签到 ${oAtt.length}，汇总 ${oRecs.length}`);

      const gMap = {};
      for (const g of oGroups) {
        const { data, error } = await c.from('groups').insert({ name: g.name, type: g.type }).select('id').single();
        if (error) throw error; gMap[g.id] = data.id;
      }
      log('✓ 分组完成');

      const mMap = {};
      for (let i = 0; i < oMembers.length; i += 50) {
        const chunk = oMembers.slice(i, i + 50);
        const rows = chunk.map((m, k) => ({
          name: m.name, phone: m.phone || null, email: m.email || null,
          gender: m.gender || (m.note || '').match(GENDER_NOTE_RE)?.[1] || null,
          note: (m.note || '').replace(GENDER_NOTE_RE, '').trim() || null,
          family_group_id: gMap[m.family_group_id] || null, ministry_group_id: gMap[m.ministry_group_id] || null,
          sort_order: i + k + 1,
        }));
        const { data, error } = await c.from('members').insert(rows).select('id,sort_order');
        if (error) throw error;
        data.sort((a, b) => a.sort_order - b.sort_order).forEach((d, k) => { mMap[chunk[k].id] = d.id; });
      }
      log('✓ 会众完成');

      const attRows = oAtt.filter(a => mMap[a.member_id]).map(a => ({ member_id: mMap[a.member_id], date: a.date }));
      for (let i = 0; i < attRows.length; i += 500) {
        const { error } = await c.from('attendance').upsert(attRows.slice(i, i + 500), { onConflict: 'member_id,date', ignoreDuplicates: true });
        if (error) throw error;
        if (i % 2000 === 0) log(`  签到 ${Math.min(i + 500, attRows.length)}/${attRows.length}`);
      }
      log('✓ 历史签到完成');

      const remap = arr => (Array.isArray(arr) ? arr : []).map(x => ({ ...x, id: mMap[x.id] || x.id }));
      if (oRecs.length) {
        const recRows = oRecs.map(r => ({
          service_date: r.service_date, total_count: r.total_count, present_count: r.present_count, absent_count: r.absent_count,
          attendance_rate: r.attendance_rate, present_members_json: remap(r.present_members_json), absent_members_json: remap(r.absent_members_json),
          created_at: r.created_at, updated_at: r.updated_at,
        }));
        const { error } = await c.from('service_records').upsert(recRows, { onConflict: 'service_date' });
        if (error) throw error;
      }
      log('✓ 点名汇总完成\n\n全部导入成功。');
      await loadData();
    } catch (e) { console.error(e); log('❌ ' + (e.message || e)); }
    $('ioGo').disabled = false;
  }

  // ── 弹层 ─────────────────────────────────────────────────
  function sheet(html) {
    const host = $('caSheetHost'); if (!host) return;
    host.innerHTML = `<div class="ca-sheet-mask" onclick="if(event.target===this)ChurchAdmin.sheetClose()"><div class="ca-sheet">${html}</div></div>`;
  }
  function sheetClose() { const h = $('caSheetHost'); if (h) h.innerHTML = ''; }

  // ── 对外接口（供 onclick 使用）────────────────────────────
  window.ChurchAdmin = {
    open: openPage, close: closePage, logout: logoutAll, refreshRole,
    tab(k) { S.tab = k; renderShell(); },
    setDate(v) { if (!v) return; S.date = v; loadPresent().then(renderCheckin); },
    setSearch(v) { S.search = v; renderCheckinList(); },
    setFilter(v) { S.filter = v; renderCheckin(); },
    setGroupFilter(v) { S.groupFilter = v; renderCheckin(); },
    setMemberSearch(v) { S.memberSearch = v; renderMemberList(); },
    toggle, markAll, finalize, editMember, groupMgr, addGroup, renameGroup, deleteGroup,
    reportMode(m) { S.reportMode = m; renderReport(); },
    reportPick(v) { if (S.reportMode === 'month') S.reportMonth = v; else S.reportYear = v; buildReport(); },
    copyReport() { copy(JSON.stringify(reportText())); },
    copy(j) { copy(j); },
    addRole, delRole, importOld, sheetClose,
  };
  function copy(json) {
    const t = JSON.parse(json);
    (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast('已复制'), () => prompt('复制下面的内容：', t));
  }

  // ── 启动 ─────────────────────────────────────────────────
  function boot() {
    wrapAppFunctions();
    ensureEntryButton();
    syncEntry();
    // app.js 的启动是异步的：这里自己也解析一次角色，并监听登录状态变化，避免时序问题
    let tries = 0;
    (function waitClient() {
      const c = client();
      if (!c) { if (++tries < 40) setTimeout(waitClient, 250); return; }
      refreshRole();
      c.auth.onAuthStateChange((evt) => { if (evt === 'SIGNED_IN' || evt === 'SIGNED_OUT') setTimeout(refreshRole, 0); });
    })();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
